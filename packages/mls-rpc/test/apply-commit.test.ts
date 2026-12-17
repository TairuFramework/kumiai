import type { OwnIdentity } from '@kokuin/token'
import { createIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitLedgerEntries,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  ledgerEntryDigest,
  MissingLedgerEntriesError,
  processWelcome,
  removeMember,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import {
  buildRealCommit,
  createRealGroupFactory,
  type RealGroup,
  type RealMember,
} from '@kumiai/mls-rpc-testing'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { applyCommit } from '../src/apply-commit.js'
import { createGroupMLS } from '../src/mls.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { timedBinding } from './fixtures/controller.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

function member(group: RealGroup, index = 0): RealMember {
  const found = group.members[index]
  if (found == null) throw new Error(`no member at ${index}`)
  return found
}

async function noteCommit(group: RealGroup, values: Array<string>): Promise<Uint8Array> {
  const tokens: Array<string> = []
  for (const value of values) {
    const token = await signLedgerEntry({
      identity: group.committer.identity,
      entry: {
        type: 'app.note',
        groupID: group.committer.handle.groupID,
        subject: group.committer.identity.id,
        value,
      },
    })
    group.bodies.set(ledgerEntryDigest(token), token)
    tokens.push(token)
  }
  const authored = await commitLedgerEntries({ group: group.committer.handle, tokens })
  group.committer.handle = authored.newGroup
  return authored.commitMessage
}

type ContextParams = {
  group: RealGroup
  self: RealMember
  resolve?: (ids: Array<string>) => Promise<Array<string>>
}

function context({ group, self, resolve = group.resolveLedgerEntries }: ContextParams) {
  return {
    senderDID: group.committer.identity.id,
    resolveLedgerEntries: resolve,
    entrySlot: self.slot,
    ownDID: self.identity.id,
  }
}

test('an accepted commit reports rosters, ledger length, committer and surfaced entries', async () => {
  const group = await createRealGroup(1, 'apply-commit-accepted')
  const self = member(group)
  const commit = await noteCommit(group, ['same', 'same'])
  const before = self.handle.epoch
  const ledgerLength = self.handle.ledger.length
  const persist = vi.fn(async () => {})

  const result = await applyCommit({
    handle: self.handle,
    commit,
    ...context({ group, self }),
    persist,
  })

  expect(result).toMatchObject({
    advanced: true,
    epochBefore: Number(before),
    epochAfter: Number(before) + 1,
    ledgerLengthBefore: ledgerLength,
    committerDID: group.committer.identity.id,
  })
  expect(result.surfacedEntries.map((v) => [v.entry.type, v.entry.value])).toEqual([
    ['app.note', 'same'],
    ['app.note', 'same'],
  ])
  expect(result.rosterAfter).toEqual(result.rosterBefore)
  expect(persist).toHaveBeenCalledOnce()
  expect(self.handle.epoch).toBe(before + 1n)
})

test('an Add reports the new roster and surfaces no control entries', async () => {
  const group = await createRealGroup(1, 'apply-commit-add')
  const self = member(group)
  const commit = await buildRealCommit(group)

  const result = await applyCommit({ handle: self.handle, commit, ...context({ group, self }) })

  expect(result.advanced).toBe(true)
  expect(result.rosterAfter).toHaveLength(result.rosterBefore.length + 1)
  expect(result.surfacedEntries).toEqual([])
})

test('non-Commit and wrong-epoch frames are refused before resolver or mutation', async () => {
  const group = await createRealGroup(2, 'apply-commit-refused')
  const self = member(group)
  const past = await buildRealCommit(group)
  await self.handle.processMessage({ message: past })
  await noteCommit(group, ['current'])
  const future = await noteCommit(group, ['ahead'])
  const application = await group.committer.handle.encrypt({
    plaintext: new TextEncoder().encode('message'),
  })
  for (const bytes of [new Uint8Array([0xff, 0xff]), application, past, future]) {
    const resolve = vi.fn(group.resolveLedgerEntries)
    const persist = vi.fn(async () => {})
    const before = self.handle.epoch
    const result = await applyCommit({
      handle: self.handle,
      commit: bytes,
      ...context({ group, self, resolve }),
      persist,
    })
    expect(result).toMatchObject({
      applied: false,
      advanced: false,
      epochBefore: Number(before),
      epochAfter: Number(before),
      surfacedEntries: [],
    })
    expect(result.rosterAfter).toEqual(result.rosterBefore)
    expect(resolve).not.toHaveBeenCalled()
    expect(persist).not.toHaveBeenCalled()
    expect(self.handle.epoch).toBe(before)
  }
})

test('an own authenticated commit is refused and names its committer', async () => {
  const group = await createRealGroup(1, 'apply-commit-own')
  const self = group.committer
  const token = await signLedgerEntry({
    identity: self.identity,
    entry: {
      type: 'app.note',
      groupID: self.handle.groupID,
      subject: self.identity.id,
      value: 'own',
    },
  })
  group.bodies.set(ledgerEntryDigest(token), token)
  const own = (await commitLedgerEntries({ group: self.handle, tokens: [token] })).commitMessage
  const resolve = vi.fn(group.resolveLedgerEntries)
  const before = self.handle.epoch
  const persist = vi.fn(async () => {})

  const result = await applyCommit({
    handle: self.handle,
    commit: own,
    persist,
    ...context({ group, self, resolve }),
  })

  expect(persist).not.toHaveBeenCalled()
  expect(result).toMatchObject({ advanced: false, committerDID: self.identity.id })
  expect(resolve).not.toHaveBeenCalled()
  expect(self.handle.epoch).toBe(before)
})

test('a commit that removes this member does not advance and reports the tree it left', async () => {
  const group = await createRealGroup(2, 'apply-commit-removed')
  const self = member(group)
  const commit = await buildRealCommit(group, { removes: 0 })
  const before = self.handle.epoch

  const result = await applyCommit({ handle: self.handle, commit, ...context({ group, self }) })

  expect(result).toMatchObject({ applied: true, advanced: false })
  expect(result.epochAfter).toBe(Number(before))
  expect(result.rosterAfter.map((e) => e.did)).not.toContain(self.identity.id)
})

test('a failed persist propagates and leaves the handle at its epoch', async () => {
  const group = await createRealGroup(1, 'apply-commit-persist')
  const self = member(group)
  const commit = await noteCommit(group, ['x'])
  const before = self.handle.epoch
  await expect(
    applyCommit({
      handle: self.handle,
      commit,
      ...context({ group, self }),
      persist: async () => {
        throw new Error('disk failed')
      },
    }),
  ).rejects.toThrow('disk failed')
  expect(self.handle.epoch).toBe(before)
})

test.each(['ledger', 'roster'])(
  'missing %s bodies throw before persistence and leave the epoch and roster unchanged',
  async (kind) => {
    const group = await createRealGroup(1, `apply-commit-missing-${kind}`)
    const self = member(group)
    const commit = kind === 'ledger' ? await noteCommit(group, ['x']) : await buildRealCommit(group)
    const before = self.handle.epoch
    const rosterBefore = self.handle.listMembers()
    const persist = vi.fn(async () => {})
    await expect(
      applyCommit({
        handle: self.handle,
        commit,
        ...context({ group, self, resolve: async () => [] }),
        persist,
      }),
    ).rejects.toBeInstanceOf(MissingLedgerEntriesError)
    expect(persist).not.toHaveBeenCalled()
    expect(self.handle.epoch).toBe(before)
    expect(self.handle.listMembers()).toEqual(rosterBefore)
  },
)

test('a host callback throwing after durable acceptance still reports the advance', async () => {
  const group = await createRealGroup(1, 'apply-commit-callback')
  const self = member(group)
  self.handle = self.handle.clone({
    resolveLedgerEntries: self.slot.resolve,
    onLedgerEntries: () => {
      throw new Error('host callback failed')
    },
  })
  const commit = await noteCommit(group, ['x'])
  const persist = vi.fn(async () => {})
  const result = await applyCommit({
    handle: self.handle,
    commit,
    ...context({ group, self }),
    persist,
  })
  expect(result.advanced).toBe(true)
  expect(persist).toHaveBeenCalledOnce()
})

function throwingAfter(
  handle: GroupHandle,
  apply: (
    target: GroupHandle,
    bytes: Uint8Array,
    options: { persist?: (h: GroupHandle) => Promise<void> | void },
    process: GroupHandle['processMessage'],
  ) => Promise<void>,
): GroupHandle {
  const original = handle.processMessage.bind(handle)
  vi.spyOn(handle, 'processMessage').mockImplementation(async ({ message, ...options }) => {
    await apply(handle, message, options, original)
    throw new Error('host callback failed')
  })
  return handle
}

test('a self-removal a host callback threw after is still applied, with or without persist', async () => {
  for (const withPersist of [true, false]) {
    const group = await createRealGroup(2, `apply-commit-removed-callback-${withPersist}`)
    const self = member(group)
    const commit = await buildRealCommit(group, { removes: 0 })
    const persist = vi.fn(async () => {})
    const handle = throwingAfter(self.handle, async (_target, bytes, options, process) => {
      await process({ message: bytes, ...options })
    })

    const result = await applyCommit({
      handle,
      commit,
      ...context({ group, self }),
      persist: withPersist ? persist : undefined,
    })

    expect(persist).toHaveBeenCalledTimes(withPersist ? 1 : 0)
    expect(result).toMatchObject({ applied: true, advanced: false })
    expect(result.rosterAfter.map((e) => e.did)).not.toContain(self.identity.id)
  }
})

test('state persisted before a throw is reported applied even when nothing visible changed', async () => {
  const group = await createRealGroup(1, 'apply-commit-persisted-callback')
  const self = member(group)
  const commit = await noteCommit(group, ['x'])
  const handle = throwingAfter(self.handle, async (target, _bytes, options) => {
    await options.persist?.(target)
  })

  const result = await applyCommit({
    handle,
    commit,
    ...context({ group, self }),
    persist: async () => {},
  })

  expect(result).toMatchObject({ applied: true, advanced: false })
})

test('a resolver fault propagates, and the same commit applies on retry', async () => {
  const group = await createRealGroup(1, 'apply-commit-resolver-fault')
  const self = member(group)
  const commit = await noteCommit(group, ['x'])
  const before = self.handle.epoch
  await expect(
    applyCommit({
      handle: self.handle,
      commit,
      ...context({
        group,
        self,
        resolve: async () => {
          throw new Error('network down')
        },
      }),
    }),
  ).rejects.toThrow('network down')
  expect(self.handle.epoch).toBe(before)

  const retry = await applyCommit({ handle: self.handle, commit, ...context({ group, self }) })
  expect(retry).toMatchObject({ applied: true, advanced: true })
})

test('a commit removing this member surfaces the entries it appended', async () => {
  const group = await createRealGroup(2, 'apply-commit-removed-entries')
  const self = member(group)
  const token = await signLedgerEntry({
    identity: group.committer.identity,
    entry: {
      type: 'app.note',
      groupID: group.committer.handle.groupID,
      subject: group.committer.identity.id,
      value: 'parting',
    },
  })
  group.bodies.set(ledgerEntryDigest(token), token)
  const leaf = group.committer.handle.findMemberLeafIndex(self.identity.id)
  if (leaf == null) throw new Error('missing leaf')
  const removed = await removeMember({
    group: group.committer.handle,
    leafIndex: leaf,
    ledgerEntries: [token],
  })

  const result = await applyCommit({
    handle: self.handle,
    commit: removed.commitMessage,
    ...context({ group, self }),
  })

  expect(result).toMatchObject({ applied: true, advanced: false })
  expect(result.surfacedEntries.map((v) => v.entry.value)).toEqual(['parting'])
})

test.each(['applyCommit', 'processCommit'] as const)(
  '%s forwards the non-yielding policy through header authentication',
  async (method) => {
    const group = await createRealGroup(1, 'commit-yield-policy')
    const self = member(group)
    const commit = await noteCommit(group, ['yield policy'])
    const header = vi.spyOn(self.handle, 'readCommitHeader')
    const process = vi.spyOn(self.handle, 'processMessage')
    if (method === 'applyCommit') {
      expect(
        await applyCommit({
          handle: self.handle,
          commit,
          ...context({ group, self }),
          yield: false,
        }),
      ).toMatchObject({ advanced: true })
    } else {
      const port = createGroupMLS({
        access: simpleHandleAccess({
          handle: () => self.handle,
          adopt: (next) => {
            self.handle = next
          },
        }),
        identity: self.identity,
        entrySlot: self.slot,
        yield: false,
      })
      await port.readCommitHeader(commit)
      expect(header).toHaveBeenCalledWith(commit, { yield: false })
      header.mockClear()
      expect(
        await port.processCommit({
          commit,
          context: { resolveLedgerEntries: group.resolveLedgerEntries },
        }),
      ).toMatchObject({ advanced: true })
      expect(header).toHaveBeenCalledTimes(2)
    }
    expect(header).toHaveBeenCalled()
    for (const args of header.mock.calls) expect(args).toEqual([commit, { yield: false }])
    expect(process).toHaveBeenCalledWith(expect.objectContaining({ yield: false }))
  },
)

test('unanchored commits keep optional metadata refusal semantics', async () => {
  const group = await createRealGroup(1, 'unanchored-transition')
  const self = member(group)
  const commit = await noteCommit(group, ['optional'])
  const persist = vi.fn(async () => {})
  const withTransition = await applyCommit({
    handle: self.handle,
    commit,
    ...context({ group, self }),
    persist,
    transition: {
      topicID: 'A'.repeat(43),
      rotation: new Uint8Array(),
      handover: null,
      delegation: null,
    },
  })
  expect(withTransition.refusal).toBe('transition')
  expect(persist).not.toHaveBeenCalled()
  const withoutTransition = await applyCommit({
    handle: self.handle,
    commit,
    ...context({ group, self }),
    persist,
  })
  expect(withoutTransition.advanced).toBe(true)
  expect(persist).toHaveBeenCalledOnce()
})

test('a same-DID sibling leaf commit applies without accepting an own-leaf commit', async () => {
  const identity = await createIdentity({
    keys: [
      { alg: 'EdDSA', purpose: 'sig' },
      { alg: 'EdDSA', purpose: 'sig' },
    ],
  })
  const second = identity.keys[1]
  if (second == null) throw new Error('Missing sibling key')
  const sibling: OwnIdentity = {
    ...identity,
    publicKey: second.publicKey,
    privateKey: second.privateKey,
    signToken: (request) =>
      identity.signToken({ ...request, kid: second.fragment, embedLongForm: true }),
  }
  const group = await createRealGroupFactory(createLedgerEntrySlot, {
    committerIdentity: identity,
  })(0, 'apply-commit-sibling')
  const author = group.committer
  author.handle = author.handle.clone({ resolveControllerChain: fixtureResolveControllerChain })
  const at = Math.floor(Date.now() / 1000)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      identity: sibling,
      now: Date.now,
      controller: await timedBinding({ identity: sibling, iat: at, exp: at + 3600 }),
    }),
  )
  const { invite } = await createInvite({
    group: author.handle,
    identity: author.identity,
    recipientDID: author.identity.id,
    permission: 'admin',
  })
  const admitted = await commitInvite({
    group: author.handle,
    invite,
    keyPackage: bundle.publicPackage,
    now: Date.now,
  })
  author.handle = admitted.newGroup
  const slot = createLedgerEntrySlot()
  const { group: handle } = await processWelcome({
    identity: sibling,
    invite,
    welcome: admitted.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveLedgerEntries: slot.resolve,
      resolveControllerChain: fixtureResolveControllerChain,
    },
  })
  expect(handle.ownLeafIndex).not.toBe(author.handle.ownLeafIndex)
  const commit = await noteCommit(group, ['sibling'])
  const port = createGroupMLS({
    access: simpleHandleAccess({
      handle: () => handle,
      adopt: async () => {
        throw new Error('Unexpected header replacement')
      },
    }),
    identity: sibling,
    entrySlot: slot,
  })
  expect(await port.readCommitHeader(commit)).toEqual({
    epoch: Number(handle.epoch),
    committerDID: author.identity.id,
  })
  const resolve = vi.fn(group.resolveLedgerEntries)
  const persist = vi.fn(async () => {})
  const result = await applyCommit({
    handle,
    commit,
    entrySlot: slot,
    ownDID: author.identity.id,
    senderDID: author.identity.id,
    resolveLedgerEntries: resolve,
    persist,
  })
  expect(result.advanced).toBe(true)
  expect(handle.epoch).toBe(author.handle.epoch)
  expect(resolve).toHaveBeenCalled()
  expect(persist).toHaveBeenCalledOnce()
})
