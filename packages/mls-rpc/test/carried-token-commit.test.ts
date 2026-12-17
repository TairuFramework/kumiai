import { exportGroupInfo, joinGroupExternal, renewLeaf } from '@kumiai/mls'
import {
  commitTopic,
  createCarriedTokenResolver,
  createCommitEntryResolvers,
  createGroupPeer,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { applyCommit } from '../src/apply-commit.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'

test.each(['valid', 'tampered'] as const)(
  'apply-commit classifies %s carried tokens and keeps refused state',
  async (kind) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(150_000)
    try {
      const f = await createDelegatedGroup()
      vi.setSystemTime(170_000)
      const fresh = await f.replacement()
      const built = await renewLeaf({
        identity: f.identity,
        now: Date.now,
        group: f.member,
        binding: fresh.binding,
        capabilityTokens: fresh.capabilityTokens,
      })
      const before = f.source.epoch
      const result = await applyCommit({
        handle: f.source,
        ownDID: f.creator.id,
        commit: built.commitMessage,
        entrySlot: createLedgerEntrySlot(),
        resolveLedgerEntries: async () => built.newGroup.ledgerTokens,
        resolveCarriedTokens: async () =>
          kind === 'valid' ? built.carriedTokens : built.carriedTokens.map((t) => `${t}x`),
      })
      if (kind === 'valid') expect(result).toMatchObject({ advanced: true })
      else {
        expect(result).toMatchObject({ applied: false, refusal: 'binding' })
        expect(f.source.epoch).toBe(before)
      }
    } finally {
      vi.useRealTimers()
    }
  },
)

test('processCommit opens carried tokens outside the mutation lock', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  try {
    const f = await createDelegatedGroup()
    vi.setSystemTime(170_000)
    const fresh = await f.replacement()
    const built = await renewLeaf({
      identity: f.identity,
      now: Date.now,
      group: f.member,
      binding: fresh.binding,
      capabilityTokens: fresh.capabilityTokens,
    })
    const access = simpleHandleAccess({
      handle: () => f.source,
      adopt: (next) => {
        f.source = next
      },
    })
    const crypto = createGroupCrypto({ access })
    const mls = createGroupMLS({ access, identity: f.creator, entrySlot: createLedgerEntrySlot() })
    const resolved = vi.fn(async () => {
      await crypto.openEntries((await crypto.sealEntries(new Uint8Array())).sealed)
      return built.carriedTokens
    })
    expect(
      await mls.processCommit({
        commit: built.commitMessage,
        context: {
          resolveLedgerEntries: async () => built.newGroup.ledgerTokens,
          resolveCarriedTokens: resolved,
        },
      }),
    ).toMatchObject({ advanced: true })
    expect(resolved).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

test('processCommit classifies an unreadable carried-token companion as a binding refusal', async () => {
  const f = await createDelegatedGroup()
  const built = await renewLeaf({
    identity: f.identity,
    now: Date.now,
    group: f.member,
    binding: f.bound.binding,
    capabilityTokens: f.bound.capabilityTokens,
  })
  const access = simpleHandleAccess({ handle: () => f.source, adopt: () => {} })
  const mls = createGroupMLS({ access, identity: f.creator, entrySlot: createLedgerEntrySlot() })
  const crypto = createGroupCrypto({ access })
  const { sealed } = await crypto.sealEntries(encodeLedgerEntries({ entries: [], tokens: [] }))
  const last = sealed.at(-1)
  if (last == null) throw new Error('Missing companion tag')
  sealed[sealed.length - 1] = last ^ 1
  await expect(
    mls.processCommit({
      commit: built.commitMessage,
      context: {
        resolveCarriedTokens: createCarriedTokenResolver({
          sealedEntries: sealed,
          openEntries: crypto.openEntries,
        }),
      },
    }),
  ).resolves.toEqual({
    advanced: false,
    epochBefore: Number(f.source.epoch),
    epochAfter: Number(f.source.epoch),
    refusal: 'binding',
  })
})

test('an external commit authenticates its envelope without opening the sealed companion', async () => {
  const f = await createDelegatedGroup()
  const { groupInfo } = await exportGroupInfo({ group: f.source })
  const joined = await joinGroupExternal({
    now: Date.now,
    identity: f.identity,
    credential: f.member.credential,
    controller: f.bound.binding,
    groupInfo,
    ledgerEntries: f.source.ledgerTokens,
    resync: true,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      capabilityTokens: f.bound.capabilityTokens,
    },
  })
  const access = simpleHandleAccess({
    handle: () => f.source,
    adopt: (next) => {
      f.source = next
    },
  })
  const mls = createGroupMLS({ access, identity: f.creator, entrySlot: createLedgerEntrySlot() })
  const open = vi.fn(async (): Promise<Array<string>> => {
    throw new Error('The external sender seals at its stale epoch')
  })
  expect(
    await mls.processCommit({
      commit: joined.commitMessage,
      context: {
        resolveCarriedTokens: open,
      },
    }),
  ).toMatchObject({ advanced: true })
  expect(open).not.toHaveBeenCalled()
})

test.each(['unreadable', 'missing'] as const)(
  'an external commit advances with real companion resolvers and a %s companion',
  async (companion) => {
    const f = await createDelegatedGroup()
    const { groupInfo } = await exportGroupInfo({ group: f.source })
    const joined = await joinGroupExternal({
      now: Date.now,
      identity: f.identity,
      credential: f.member.credential,
      controller: f.bound.binding,
      groupInfo,
      ledgerEntries: f.source.ledgerTokens,
      resync: true,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: f.bound.capabilityTokens,
      },
    })
    const access = simpleHandleAccess({ handle: () => f.source, adopt: () => {} })
    const crypto = createGroupCrypto({ access })
    const senderCrypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => joined.group, adopt: () => {} }),
    })
    const { sealed } = await senderCrypto.sealEntries(
      encodeLedgerEntries({ entries: [], tokens: [] }),
    )
    const sealedEntries = companion === 'missing' ? new Uint8Array() : sealed
    await expect(crypto.openEntries(sealedEntries)).rejects.toThrow()
    const openEntries = vi.fn(crypto.openEntries)
    const mls = createGroupMLS({ access, identity: f.creator, entrySlot: createLedgerEntrySlot() })
    const before = Number(f.source.epoch)
    await expect(
      mls.processCommit({
        commit: joined.commitMessage,
        context: createCommitEntryResolvers({ sealedEntries, openEntries }),
      }),
    ).resolves.toMatchObject({ advanced: true, epochBefore: before, epochAfter: before + 1 })
    expect(f.source.epoch).toBe(joined.group.epoch)
    expect(openEntries).not.toHaveBeenCalled()
  },
  3000,
)

test('a valid fresh external replacement has an authenticated committer header', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  try {
    const f = await createDelegatedGroup()
    vi.setSystemTime(170_000)
    const fresh = await f.replacement()
    const { groupInfo } = await exportGroupInfo({ group: f.source })
    const joined = await joinGroupExternal({
      now: Date.now,
      identity: f.identity,
      credential: f.member.credential,
      controller: fresh.binding,
      groupInfo,
      ledgerEntries: f.source.ledgerTokens,
      resync: true,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        capabilityTokens: fresh.capabilityTokens,
      },
    })
    const receiver = f.source.clone()
    await receiver.processMessage({ message: joined.commitMessage })
    expect(receiver.epoch).toBe(joined.group.epoch)
    expect(await f.source.readCommitHeader(joined.commitMessage)).toMatchObject({
      external: true,
      committerDID: f.identity.id,
    })
  } finally {
    vi.useRealTimers()
  }
})

test('a handle read failure opening a valid companion surfaces without advancing epoch', async () => {
  const f = await createDelegatedGroup()
  const built = await renewLeaf({
    identity: f.identity,
    now: Date.now,
    group: f.member,
    binding: f.bound.binding,
    capabilityTokens: f.bound.capabilityTokens,
  })
  let failRead = false
  const fault = new Error('handle store read failed')
  const access = simpleHandleAccess({
    handle: () => {
      if (failRead) throw fault
      return f.source
    },
    adopt: () => {},
  })
  const crypto = createGroupCrypto({ access })
  const { sealed } = await crypto.sealEntries(encodeLedgerEntries({ entries: [], tokens: [] }))
  const mls = createGroupMLS({ access, identity: f.creator, entrySlot: createLedgerEntrySlot() })
  const epoch = f.source.epoch
  await expect(
    mls.processCommit({
      commit: built.commitMessage,
      context: {
        resolveCarriedTokens: async () => {
          failRead = true
          try {
            return await createCarriedTokenResolver({
              sealedEntries: sealed,
              openEntries: crypto.openEntries,
            })()
          } finally {
            failRead = false
          }
        },
      },
    }),
  ).rejects.toBe(fault)
  expect(f.source.epoch).toBe(epoch)
})

test('a valid commit with a companion handle read fault leaves the receive cursor unmoved', async () => {
  const f = await createDelegatedGroup()
  const secret = new Uint8Array(32).fill(0x56)
  const access = simpleHandleAccess({
    handle: () => f.source,
    adopt: (next) => {
      f.source = next
    },
  })
  let failRead = false
  const fault = new Error('companion handle read failed')
  const companionAccess = simpleHandleAccess({
    handle: () => {
      if (failRead) throw fault
      return f.source
    },
    adopt: () => {},
  })
  const crypto = createGroupCrypto({ access })
  const companionCrypto = createGroupCrypto({ access: companionAccess })
  const sealed = await crypto.sealEntries(encodeLedgerEntries({ entries: [], tokens: [] }))
  const built = await renewLeaf({
    identity: f.identity,
    now: Date.now,
    group: f.member,
    binding: f.bound.binding,
    capabilityTokens: f.bound.capabilityTokens,
  })
  const mls = createGroupMLS({
    access,
    identity: f.creator,
    entrySlot: createLedgerEntrySlot(),
    recoverySecret: async () => secret,
  })
  const hub = new FakeHub()
  const appOutbox = createMemoryAppOutbox()
  const processed = Promise.withResolvers<{ error?: unknown }>()
  const peer = createGroupPeer({
    logSource: 'loopback:test',
    hub,
    crypto: { ...crypto, openEntries: companionCrypto.openEntries },
    mls: {
      ...mls,
      processCommit: async (params) => {
        try {
          const result = await mls.processCommit(params)
          processed.resolve({})
          return result
        } catch (error) {
          processed.resolve({ error })
          throw error
        }
      },
    },
    localDID: f.creator.id,
    protocols: {},
    handlers: {},
    recoveryJournal: createMemoryRecoveryJournal(),
    journal: createMemoryCommitJournal(),
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    appOutbox,
    appOutboxLimit: 128,
    adoptJournalled: async () => {},
  })
  try {
    await peer.resync()
    const cursor = await appOutbox.getCommitCursor()
    const epoch = f.source.epoch
    failRead = true
    await hub.publish({
      senderDID: f.identity.id,
      topicID: commitTopic(secret),
      retain: 'log',
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: built.commitMessage, sealedEntries: sealed.sealed }),
      }),
    })
    const outcome = await processed.promise
    await peer.resync()
    expect(outcome.error).toBe(fault)
    expect(await appOutbox.getCommitCursor()).toEqual(cursor)
    expect(f.source.epoch).toBe(epoch)
  } finally {
    await peer.dispose()
  }
})

test('processCommit starts both companion reads and preserves token error precedence', async () => {
  const f = await createDelegatedGroup()
  const built = await renewLeaf({
    identity: f.identity,
    now: Date.now,
    group: f.member,
    binding: f.bound.binding,
    capabilityTokens: f.bound.capabilityTokens,
  })
  const access = simpleHandleAccess({ handle: () => f.source, adopt: () => {} })
  const mls = createGroupMLS({ access, identity: f.creator, entrySlot: createLedgerEntrySlot() })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const tokenError = new Error('tokens')
  const chainError = new Error('chains')
  let chainsStarted = false
  const processing = mls.processCommit({
    commit: built.commitMessage,
    context: {
      resolveCarriedTokens: async () => {
        started.resolve()
        await release.promise
        throw tokenError
      },
      resolveControllerChains: async () => {
        chainsStarted = true
        throw chainError
      },
    },
  })
  const rejected = expect(processing).rejects.toBe(tokenError)
  try {
    await started.promise
    await Promise.resolve()
    expect(chainsStarted).toBe(true)
  } finally {
    release.resolve()
    await rejected
  }
})
