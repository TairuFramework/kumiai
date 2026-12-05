import { exportGroupInfo, joinGroupExternal, renewLeaf } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { applyCommit } from '../src/apply-commit.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'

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
    now: Date.now,
    group: f.member,
    binding: f.bound.binding,
    capabilityTokens: f.bound.capabilityTokens,
  })
  const access = simpleHandleAccess({ handle: () => f.source, adopt: () => {} })
  const mls = createGroupMLS({ access, identity: f.creator, entrySlot: createLedgerEntrySlot() })
  await expect(
    mls.processCommit({
      commit: built.commitMessage,
      context: {
        resolveCarriedTokens: async () => {
          throw new Error('Undecodable sealed blob')
        },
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
    options: { capabilityTokens: f.bound.capabilityTokens },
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
      options: { capabilityTokens: fresh.capabilityTokens },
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
