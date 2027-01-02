import {
  createControllerIdentity,
  createInception,
  createSubjectRevoke,
  didFromInception,
} from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import * as mls from '@kumiai/mls'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type GroupHandleEvents,
  mintLeafCapability,
  processWelcome,
  renewLeaf,
  restoreGroupState,
  restoreGroupStateForDeletion,
  revokeWithProof,
  serializeGroupState,
} from '@kumiai/mls'
import {
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  GroupHandleConflictError,
  type GroupHandleRegistry,
  guardedReplace,
  MissingGroupMLSStateError,
} from '@kumiai/mls-rpc'
import { buildRealCommit, type MemoryScope } from '@kumiai/mls-rpc-testing'
import { encodeAppAAD } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { fixtureOptions, rememberToken } from './fixtures/capability-tokens.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import {
  createManualScheduler,
  createRegistryGroup,
  type RegistryGroup,
  type RegistryMember,
} from './fixtures/registry-world.js'

vi.mock('@kumiai/mls', async (importOriginal) => {
  const original = await importOriginal<typeof mls>()
  return {
    ...original,
    restoreGroupState: vi.fn(original.restoreGroupState),
    restoreGroupStateForDeletion: vi.fn(original.restoreGroupStateForDeletion),
  }
})

const restores = vi.mocked(restoreGroupState)
const deletionRestores = vi.mocked(restoreGroupStateForDeletion)
const runtime = createRuntime()
const groups: Array<RegistryGroup> = []
const registries: Array<GroupHandleRegistry<MemoryScope>> = []
const bytes = new Uint8Array([1, 2, 3])

async function setup(options: { emptyLedger?: boolean } = {}) {
  const scheduler = createManualScheduler()
  const group = await createRegistryGroup({
    id: `registry-transactions-${groups.length}`,
    size: 2,
    registry: { scheduleReceiveFlush: scheduler.schedule },
  })
  groups.push(group)
  const alice = group.members[0]
  const bob = group.members[1]
  if (alice == null || bob == null) throw new Error('missing members')
  const groupID = options.emptyLedger === true ? `${group.groupID}-empty` : group.groupID
  const creator = group.real.members[0]
  if (creator == null) throw new Error('Missing creator')
  let serialized = await alice.registry.readHandle({
    groupID: group.groupID,
    fn: serializeGroupState,
  })
  if (options.emptyLedger === true) {
    const { group: fresh } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: creator.identity,
      groupID: group.groupID,
    })
    const token = await mls.signLedgerEntry({
      identity: creator.identity,
      entry: {
        type: 'note',
        groupID: group.groupID,
        subject: creator.identity.id,
        value: 'transaction',
      },
    })
    const built = await mls.commitLedgerEntries({
      identity: creator.identity,
      group: fresh,
      tokens: [token],
    })
    serialized = serializeGroupState(built.newGroup)
  }
  if (options.emptyLedger === true) {
    const initial = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: { ...serialized, ledgerEntries: '[]' },
    })
    await alice.registry.seed({ groupID, handle: initial, scope: alice.world.scopes.base })
  }
  const scopes = alice.world.scopes
  const store = await scopes.store(scopes.base)
  const stored = async () => {
    const state = await store.get(groupID)
    if (state == null || state.deleted) throw new Error('missing live state')
    return state
  }
  const advance = async () => {
    const commit = await buildRealCommit(group.real)
    return alice.registry.readHandle({
      groupID,
      fn: async (handle) => {
        await handle.processMessage({ message: commit })
        return handle
      },
    })
  }
  const crypto = (registry: GroupHandleRegistry<MemoryScope>) =>
    createRegistryGroupCrypto({ registry, groupID, initialEpoch: 2, runtime })
  return {
    group,
    groupID,
    alice,
    bob,
    scopes,
    store,
    stored,
    advance,
    crypto,
    serialized,
    aliceCrypto: crypto(alice.registry),
    bobCrypto: crypto(bob.registry),
  }
}

function restart(member: RegistryMember) {
  const registry = member.restart()
  registries.push(registry)
  return registry
}

const epoch = (handle: GroupHandle) => Number(handle.epoch)
const generation = (handle: GroupHandle) => handle.senderGeneration()
const ledger = (handle: GroupHandle) => handle.getLedger()
const unchanged = async (handle: GroupHandle) => ({ result: undefined, updated: handle })

afterEach(async () => {
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0)) {
    for (const member of group.members) await member.registry.dispose()
  }
})

test('committed deletion clears an unavailable roster snapshot before a same-epoch observation', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const observed: Array<ReadonlySet<string> | undefined> = []
  registry.onEpochChanged(({ groupID, members }) => {
    if (groupID === s.groupID) observed.push(members)
  })
  const admitted = await s.advance()
  const memberRead = vi.spyOn(admitted, 'listMembers').mockImplementation(() => {
    throw new Error('roster unavailable')
  })
  await expect(registry.replaceHandle({ groupID: s.groupID, handle: admitted })).rejects.toThrow(
    'roster unavailable',
  )
  expect(observed).toEqual([undefined])
  memberRead.mockRestore()
  const current = await s.stored()
  const hooks: Array<() => void> = []
  const original = s.scopes.onCommit
  const held = vi.spyOn(s.scopes, 'onCommit').mockImplementation((scope, hook) => {
    if (scope === s.scopes.base) original(scope, hook)
    else hooks.push(hook)
  })
  const stale = s.alice.store.intercept('get', (next) => async (...args) => {
    const state = await next(...args)
    return state == null ? state : { ...state, stateVersion: current.stateVersion - 1 }
  })
  const removed = vi.fn(async () => true)
  const remove = s.alice.store.intercept('delete', () => removed)
  await s.scopes.withTransaction(s.scopes.base, (scope) =>
    registry.deleteHandle({ groupID: s.groupID, scope }),
  )
  expect(removed).toHaveBeenCalledOnce()
  expect(hooks).toHaveLength(1)
  for (const hook of hooks) hook()
  held.mockRestore()
  stale()
  remove()
  registry.invalidate(s.groupID)
  await registry.readHandle({ groupID: s.groupID, fn: epoch })
  expect(observed).toEqual([undefined])
})

test('a committed hub change updates the published snapshot and a failed one does not', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const { committer, bodies } = s.group.real
  const hubA = { hubURL: 'https://a.example', hubStoreID: 'a', serverDID: 'did:key:zHubA' }
  const hubB = { hubURL: 'https://b.example', hubStoreID: 'b', serverDID: 'did:key:zHubB' }
  const commitHub = async (value: mls.HubValue) => {
    const token = await mls.signLedgerEntry({
      identity: committer.identity,
      entry: { type: mls.HUB_ENTRY_TYPE, groupID: s.groupID, subject: s.groupID, value },
    })
    bodies.set(mls.ledgerEntryDigest(token), token)
    const { commitMessage, newGroup } = await mls.commitLedgerEntries({
      identity: committer.identity,
      group: committer.handle,
      tokens: [token],
    })
    committer.handle = newGroup
    return commitMessage
  }
  const receive = (message: Uint8Array, scope?: MemoryScope) =>
    registry.withHandle({
      groupID: s.groupID,
      scope,
      fn: async (handle) => {
        await handle.processMessage({ message })
      },
    })
  const published = async (scope?: MemoryScope) =>
    (await registry.readControlSnapshot(s.groupID, { scope })).hub

  await receive(await commitHub(hubA))
  expect(await published()).toEqual(hubA)
  const change = await commitHub(hubB)
  const rollback = new Error('rollback')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await receive(change, scope)
      expect(await published(scope)).toEqual(hubB)
      expect(await published()).toEqual(hubA)
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await published()).toEqual(hubA)
  await receive(change)
  expect(await published()).toEqual(hubB)
})

test('a delayed seed commit hook cannot publish an older epoch over a newer base seed', async () => {
  const s = await setup()
  const registry = restart(s.alice)
  const groupID = `${s.groupID}-seed`
  const initial = await s.alice.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const advanced = await s.advance()
  const hooks: Array<() => void> = []
  const changes: Array<number> = []
  registry.onEpochChanged(({ epoch: value }) => changes.push(value))
  const held = vi.spyOn(s.scopes, 'onCommit').mockImplementation((_scope, hook) => hooks.push(hook))
  await s.scopes.withTransaction(s.scopes.base, (scope) =>
    registry.seed({ groupID, handle: initial, scope }),
  )
  expect(hooks).toHaveLength(2)
  held.mockRestore()
  await registry.seed({ groupID, handle: advanced, scope: s.scopes.base, replace: true })
  for (const hook of hooks) hook()
  const state = await s.store.get(groupID)
  expect(state != null && !state.deleted && state.serialized.epoch).toBe(Number(advanced.epoch))
  expect(registry.groupEpoch(groupID)).toBe(Number(advanced.epoch))
  expect((await registry.readControlSnapshot(groupID)).ledger).toEqual(advanced.ledger)
  expect(changes).toEqual([])
})

test('a delayed delete hook cannot hide a newer committed rejoin', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const advanced = await s.advance()
  const hooks: Array<() => void> = []
  const held = vi.spyOn(s.scopes, 'onCommit').mockImplementation((_scope, hook) => hooks.push(hook))
  await s.scopes.withTransaction(s.scopes.base, (scope) =>
    registry.deleteHandle({ groupID: s.groupID, scope }),
  )
  expect(hooks).toHaveLength(1)
  held.mockRestore()
  await registry.seed({ groupID: s.groupID, handle: advanced, scope: s.scopes.base })
  for (const hook of hooks) hook()
  expect(registry.groupEpoch(s.groupID)).toBe(Number(advanced.epoch))
  expect((await registry.readControlSnapshot(s.groupID)).ledger).toEqual(advanced.ledger)
  expect((await s.stored()).serialized.epoch).toBe(Number(advanced.epoch))
})

test('a rolled-back replace never moves the published epoch ahead of the row', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const advanced = await s.advance()
  const before = registry.groupEpoch(s.groupID)
  const changes: Array<number> = []
  registry.onEpochChanged(({ epoch: value }) => changes.push(value))
  const rollback = new Error('rollback')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.replaceHandle({ groupID: s.groupID, handle: advanced, scope })
      expect(await registry.readHandle({ groupID: s.groupID, scope, fn: epoch })).toBe(
        Number(advanced.epoch),
      )
      expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
      expect((await registry.readControlSnapshot(s.groupID, { scope })).ledger).not.toEqual(
        (await registry.readControlSnapshot(s.groupID)).ledger,
      )
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect((await s.stored()).serialized.epoch).toBe(before)
  expect(registry.groupEpoch(s.groupID)).toBe(before)
  expect(changes).toEqual([])
  const other = restart(s.alice)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const commits: Array<() => void> = []
  const rollbacks: Array<() => void> = []
  const holdCommit = vi
    .spyOn(s.scopes, 'onCommit')
    .mockImplementation((_scope, hook) => commits.push(hook))
  const holdRollback = vi
    .spyOn(s.scopes, 'onRollback')
    .mockImplementation((_scope, hook) => rollbacks.push(hook))
  const held = s.alice.store.intercept('save', (next) => async (params) => {
    if (params.serialized.epoch === Number(advanced.epoch)) {
      started.resolve()
      await release.promise
    }
    return next(params)
  })
  const transaction = vi
    .spyOn(s.scopes, 'withTransaction')
    .mockImplementation(async (scope, fn) => fn(scope))
  try {
    const result = registry
      .seed({ groupID: s.groupID, handle: advanced, scope: s.scopes.base, replace: true })
      .then(
        () => 'saved',
        (error: unknown) => error,
      )
    await started.promise
    await other.withHandle({ groupID: s.groupID, fn: async () => undefined })
    release.resolve()
    expect(String(await result)).toContain('superseded')
    for (const hook of rollbacks) hook()
    expect(commits).toHaveLength(1)
    expect((await s.stored()).serialized.epoch).toBe(before)
    expect((await s.stored()).stateVersion).toBe(1)
  } finally {
    release.resolve()
    held()
    transaction.mockRestore()
    holdCommit.mockRestore()
    holdRollback.mockRestore()
  }
  const rejoinRollback = new Error('rejoin rollback')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.seed({ groupID: s.groupID, handle: advanced, scope, replace: true })
      expect(await registry.readHandle({ groupID: s.groupID, fn: epoch, scope })).toBe(
        Number(advanced.epoch),
      )
      expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
      expect(registry.groupEpoch(s.groupID)).toBe(before)
      throw rejoinRollback
    }),
  ).rejects.toBe(rejoinRollback)
  expect(registry.groupEpoch(s.groupID)).toBe(before)
  expect(changes).toEqual([])
})

test('a transactional seed is private to its scope and gone after rollback', async () => {
  const s = await setup()
  const registry = restart(s.alice)
  const groupID = `${s.groupID}-absent`
  const handle = await s.alice.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const changes: Array<number> = []
  registry.onEpochChanged(({ epoch: value }) => changes.push(value))
  const rollback = new Error('seed rollback')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.seed({ groupID, handle, scope })
      expect(await registry.readHandle({ groupID, fn: epoch, scope })).toBe(Number(handle.epoch))
      expect((await registry.readControlSnapshot(groupID, { scope })).ledger).toEqual(handle.ledger)
      expect(registry.groupEpoch(groupID)).toBeNull()
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await s.store.get(groupID)).toBeUndefined()
  expect(registry.groupEpoch(groupID)).toBeNull()
  expect(changes).toEqual([])
})

test('seed then replace in one transaction publishes nothing before commit or after rollback', async () => {
  const s = await setup()
  const registry = restart(s.alice)
  const groupID = `${s.groupID}-absent`
  const handle = await s.alice.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const before = registry.groupEpoch(groupID)
  const rollback = new Error('seed rollback')
  let rolledBack = false
  try {
    await s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.seed({ groupID, handle, scope })
      await registry.replaceHandle({ groupID, handle, scope })
      expect((await registry.readControlSnapshot(groupID, { scope })).ledger).toEqual(handle.ledger)
      await expect(registry.readControlSnapshot(groupID)).rejects.toThrow(
        `No MLS state for group ${groupID}`,
      )
      expect(registry.groupEpoch(groupID)).toBe(before)
      throw rollback
    })
  } catch (error) {
    if (error !== rollback) throw error
    rolledBack = true
  }
  expect(rolledBack).toBe(true)
  await expect(registry.readControlSnapshot(groupID)).rejects.toThrow(
    `No MLS state for group ${groupID}`,
  )
  await expect(registry.readHandle({ groupID, fn: () => undefined })).rejects.toThrow(
    `No MLS state for group ${groupID}`,
  )
  expect(registry.groupEpoch(groupID)).toBe(before)
})

test('seed then replace in one transaction publishes only the final epoch on commit', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const initial = await s.stored()
  const seeded = await s.advance()
  const seedHandle = seeded.clone()
  await seeded.processMessage({ message: await buildRealCommit(s.group.real) })
  const replacement = seeded
  const nextEpoch = Number(seedHandle.epoch) + 1
  expect(Number(replacement.epoch)).toBe(nextEpoch)
  expect(registry.groupEpoch(s.groupID)).toBe(initial.serialized.epoch)
  const changes: Array<number> = []
  registry.onEpochChanged(({ epoch: value }) => changes.push(value))
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    await registry.seed({ groupID: s.groupID, handle: seedHandle, scope, replace: true })
    await registry.replaceHandle({ groupID: s.groupID, handle: replacement, scope })
    expect(registry.groupEpoch(s.groupID)).toBe(initial.serialized.epoch)
    expect(changes).toEqual([])
  })
  expect((await s.stored()).serialized.epoch).toBe(nextEpoch)
  expect(registry.groupEpoch(s.groupID)).toBe(nextEpoch)
  expect(changes).toEqual([nextEpoch])
})

test('a cold transactional load keeps the committed snapshot readable on base', async () => {
  const s = await setup({ emptyLedger: true })
  const serialized = s.serialized
  const registry = restart(s.alice)
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    await registry.withHandleReplacing({
      groupID: s.groupID,
      scope,
      fn: async (working) => {
        await working.bootstrapLedger({ tokens: JSON.parse(serialized.ledgerEntries) })
        return { result: undefined, updated: working }
      },
    })
    let committed: unknown = null
    const read = registry.readControlSnapshot(s.groupID).then((snapshot) => {
      committed = snapshot.ledger
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(committed).toEqual([])
    await read
  })
})

describe.each([
  'readHandle',
  'readControlSnapshot',
  'replaceHandle',
  'rejoin existing',
  'rejoin new',
] as const)('%s cold transactional entry', (path) => {
  test.each(['rollback', 'commit'] as const)(
    'a base snapshot read during an open transactional mutation resolves to the committed snapshot (%s)',
    async (outcome) => {
      const s = await setup()
      const registry = restart(s.alice)
      const absent = path === 'rejoin new'
      const groupID = absent ? `${s.groupID}-absent` : s.groupID
      const initial = await s.alice.registry.readHandle({
        groupID: s.groupID,
        fn: (handle) => handle,
      })
      const advanced = await s.advance()
      const committedLedger = absent ? null : initial.ledger
      const finalHandle = absent ? initial : advanced
      const observeBase = async () => {
        let observed: unknown
        const read = registry.readControlSnapshot(groupID).then(
          (snapshot) => {
            observed = snapshot.ledger
          },
          (error: unknown) => {
            if (!(error instanceof MissingGroupMLSStateError)) throw error
            observed = 'absent'
          },
        )
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(observed).toEqual(committedLedger ?? 'absent')
        await read
      }
      const rollback = new Error('rollback requested')
      const operation = s.scopes.withTransaction(s.scopes.base, async (scope) => {
        if (path === 'readHandle')
          await registry.readHandle({ groupID, fn: () => undefined, scope })
        else if (path === 'readControlSnapshot')
          await registry.readControlSnapshot(groupID, { scope })
        else if (path === 'replaceHandle')
          await registry.replaceHandle({ groupID, handle: initial, scope, requireNewerEpoch: true })
        else
          await registry.seed({
            groupID,
            handle: finalHandle,
            scope,
            replace: path === 'rejoin existing',
          })
        await observeBase()
        if (path === 'readHandle' || path === 'readControlSnapshot' || path === 'replaceHandle') {
          await registry.replaceHandle({ groupID, handle: advanced, scope })
        } else await registry.withHandle({ groupID, fn: async () => undefined, scope })
        await observeBase()
        if (outcome === 'rollback') throw rollback
      })
      if (outcome === 'rollback') await expect(operation).rejects.toBe(rollback)
      else await operation
      if (outcome === 'rollback') {
        if (absent)
          await expect(registry.readControlSnapshot(groupID)).rejects.toThrow('No MLS state')
        else expect((await registry.readControlSnapshot(groupID)).ledger).toEqual(initial.ledger)
      } else {
        expect((await registry.readControlSnapshot(groupID)).ledger).toEqual(finalHandle.ledger)
        expect(registry.groupEpoch(groupID)).toBe(Number(finalHandle.epoch))
      }
    },
  )
})

test.each(['rollback', 'commit'] as const)(
  'a transactional delete keeps the prior snapshot until commit (%s)',
  async (outcome) => {
    const s = await setup()
    const registry = restart(s.alice)
    const initial = await s.alice.registry.readHandle({
      groupID: s.groupID,
      fn: (handle) => handle,
    })
    const rollback = new Error('rollback requested')
    const operation = s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.deleteHandle({ groupID: s.groupID, scope })
      let observed: unknown
      const read = registry.readControlSnapshot(s.groupID).then((snapshot) => {
        observed = snapshot.ledger
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(observed).toEqual(initial.ledger)
      await read
      if (outcome === 'rollback') throw rollback
    })
    if (outcome === 'rollback') {
      await expect(operation).rejects.toBe(rollback)
      expect((await registry.readControlSnapshot(s.groupID)).ledger).toEqual(initial.ledger)
    } else {
      await operation
      await expect(registry.readControlSnapshot(s.groupID)).rejects.toThrow('No MLS state')
    }
  },
)

test('a transactional teardown leaves the committed row until commit', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const before = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  const rollback = new Error('teardown rollback')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.deleteHandle({ groupID: s.groupID, scope })
      await expect(registry.readHandle({ groupID: s.groupID, fn: epoch, scope })).rejects.toThrow(
        'No MLS state',
      )
      expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
      await expect(
        registry.withHandle({ groupID: s.groupID, fn: async () => undefined }),
      ).rejects.toThrow('superseded')
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
  await s.scopes.withTransaction(s.scopes.base, (scope) =>
    registry.deleteHandle({ groupID: s.groupID, scope }),
  )
  expect(await s.store.get(s.groupID)).toBeUndefined()
  await expect(
    registry.readHandle({ groupID: s.groupID, fn: async () => undefined }),
  ).rejects.toThrow('No MLS state')
})

test('a caller-owned replacement stays private until commit', async () => {
  const s = await setup({ emptyLedger: true })
  const serialized = s.serialized
  const registry = s.alice.registry
  const before = await registry.readHandle({ groupID: s.groupID, fn: ledger })
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    await registry.withHandleReplacing({
      groupID: s.groupID,
      scope,
      fn: async (working) => {
        await working.bootstrapLedger({ tokens: JSON.parse(serialized.ledgerEntries) })
        return { result: undefined, updated: working }
      },
    })
    expect(await registry.readHandle({ groupID: s.groupID, fn: ledger, scope })).not.toEqual(before)
    expect(await registry.readHandle({ groupID: s.groupID, fn: ledger })).toEqual(before)
  })
  expect(await registry.readHandle({ groupID: s.groupID, fn: ledger })).not.toEqual(before)
})

test('an older same-epoch save cannot overwrite a committed ledger', async () => {
  const s = await setup({ emptyLedger: true })
  const serialized = s.serialized
  const registry = s.alice.registry
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let once = true
  const unhook = s.alice.store.intercept('save', (next) => async (params) => {
    if (once) {
      once = false
      held.resolve()
      await release.promise
    }
    return next(params)
  })
  try {
    const older = registry.withHandle({ groupID: s.groupID, fn: async () => undefined }).then(
      () => 'saved',
      (error: unknown) => error,
    )
    await held.promise
    await s.scopes.withTransaction(s.scopes.base, (scope) =>
      registry.withHandleReplacing({
        groupID: s.groupID,
        scope,
        fn: async (working) => {
          await working.bootstrapLedger({ tokens: JSON.parse(serialized.ledgerEntries) })
          return { result: undefined, updated: working }
        },
      }),
    )
    release.resolve()
    expect(String(await older)).toContain('superseded')
    const state = await s.stored()
    expect(JSON.parse(state.serialized.ledgerEntries)).toEqual(JSON.parse(serialized.ledgerEntries))
    expect(state.stateVersion).toBe(1)
    expect(await registry.readHandle({ groupID: s.groupID, fn: ledger })).not.toEqual([])
  } finally {
    release.resolve()
    unhook()
  }
})

test('a failed second replacement leaves the transaction intent guarded', async () => {
  const s = await setup({ emptyLedger: true })
  const serialized = s.serialized
  const registry = s.alice.registry
  const before = await registry.readHandle({ groupID: s.groupID, fn: ledger })
  const rollback = new Error('rollback both')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.withHandleReplacing({
        groupID: s.groupID,
        scope,
        fn: async (working) => {
          await working.bootstrapLedger({ tokens: JSON.parse(serialized.ledgerEntries) })
          return { result: undefined, updated: working }
        },
      })
      let once = true
      const fail = s.alice.store.intercept('save', (next, current) => async (params) => {
        if (current === scope && once) {
          once = false
          return false
        }
        return next(params)
      })
      try {
        await expect(
          registry.withHandleReplacing({ groupID: s.groupID, scope, fn: unchanged }),
        ).rejects.toThrow('superseded')
      } finally {
        fail()
      }
      expect(await registry.readHandle({ groupID: s.groupID, fn: ledger, scope })).not.toEqual(
        before,
      )
      expect(await registry.readHandle({ groupID: s.groupID, fn: ledger })).toEqual(before)
      await expect(
        registry.withHandle({ groupID: s.groupID, fn: async () => undefined }),
      ).rejects.toThrow('superseded')
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await registry.readHandle({ groupID: s.groupID, fn: ledger })).toEqual(before)
})

test.each(['receive flush', 'staged open', 'durable mutation'] as const)(
  'a transaction reads the saved row while a base write sits between save and publish (%s)',
  async (writerKind) => {
    const aad = encodeAppAAD({ intent: 'log', topicID: 'restore-count' })
    const s = await setup()
    const registry = s.alice.registry
    const receiver = createRegistryGroupCrypto({
      registry,
      groupID: s.groupID,
      initialEpoch: 2,
      runtime,
      pending: {
        scope: s.scopes.base,
        list: () => s.store.listOpened(s.groupID),
        complete: (id) => s.store.completeOpened(s.groupID, id),
      },
    })
    const frame = await s.bobCrypto.wrap({ bytes, aad })
    if (writerKind === 'receive flush')
      expect((await receiver.unwrap({ bytes: frame, expectedAAD: aad })).payload).toEqual(bytes)
    const before = await s.stored()
    const saved = Promise.withResolvers<void>()
    const publish = Promise.withResolvers<void>()
    let once = true
    const holdPublication = async (write: Promise<boolean>) => {
      const result = await write
      if (once) {
        once = false
        saved.resolve()
        await publish.promise
      }
      return result
    }
    const unhook =
      writerKind === 'staged open'
        ? s.alice.store.intercept('saveOpened', (next) => (params) => holdPublication(next(params)))
        : s.alice.store.intercept('save', (next) => (params) => holdPublication(next(params)))
    const writing =
      writerKind === 'staged open'
        ? receiver.unwrap({
            bytes: frame,
            expectedAAD: aad,
            frame: {
              id: 'publication',
              topicID: 'restore-count',
              protocol: 'test/log',
              segment: 1,
              position: '1',
            },
          })
        : writerKind === 'receive flush'
          ? registry.flushReceives(s.groupID)
          : registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
    const written = Promise.resolve(writing).then(
      () => null,
      (error: unknown) => error,
    )
    let lateFrame: Uint8Array | undefined
    try {
      await saved.promise
      expect((await s.stored()).stateVersion).toBe(before.stateVersion + 1)
      if (writerKind !== 'durable mutation') {
        lateFrame = await s.bobCrypto.wrap({ bytes })
        expect((await receiver.unwrap({ bytes: lateFrame })).payload).toEqual(bytes)
      }
      await expect(
        s.scopes.withTransaction(s.scopes.base, (scope) =>
          registry.withHandleReplacing({ groupID: s.groupID, scope, fn: unchanged }),
        ),
      ).resolves.toBeUndefined()
    } finally {
      publish.resolve()
      await written
      unhook()
    }
    expect(await written).toBeNull()
    const after = await s.stored()
    expect(after.stateVersion).toBeGreaterThan(before.stateVersion + 1)
    const restoreCount = restores.mock.calls.length
    expect(await registry.readHandle({ groupID: s.groupID, fn: serializeGroupState })).toEqual(
      after.serialized,
    )
    expect(registry.groupEpoch(s.groupID)).toBe(after.serialized.epoch)
    if (writerKind !== 'staged open') expect(restores).toHaveBeenCalledTimes(restoreCount)
    const nextSave = vi.fn()
    const next = s.alice.store.intercept('save', (save) => async (params) => {
      nextSave(params)
      return save(params)
    })
    await expect(
      registry.withHandle({
        groupID: s.groupID,
        fn: async (handle) => {
          expect(serializeGroupState(handle)).toEqual(after.serialized)
        },
      }),
    ).resolves.toBeUndefined()
    expect(nextSave).toHaveBeenCalledTimes(1)
    expect(nextSave.mock.calls[0]?.[0].expected).toEqual({
      epoch: after.serialized.epoch,
      stateVersion: after.stateVersion,
    })
    expect((await s.stored()).stateVersion).toBe(after.stateVersion + 1)
    next()
    if (writerKind === 'staged open') expect(await s.store.listOpened(s.groupID)).toHaveLength(1)
    const restarted = restart(s.alice)
    const crypto = s.crypto(restarted)
    if (writerKind !== 'durable mutation') {
      await expect(crypto.unwrap({ bytes: frame, expectedAAD: aad })).rejects.toThrow()
      if (lateFrame == null) throw new Error('missing later receive')
      await expect(crypto.unwrap({ bytes: lateFrame })).rejects.toThrow()
    }
  },
)

test('a transaction refresh takes advanced control state and skips reserved sender generations', async () => {
  const s = await setup()
  const advanced = await s.advance()
  const registry = s.alice.restart({ hooks: { saveNeedsTransaction: () => true } })
  registries.push(registry)
  await registry.readHandle({ groupID: s.groupID, fn: () => undefined })
  const before = await s.stored()
  const stale = await registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const saved = Promise.withResolvers<void>()
  const publish = Promise.withResolvers<void>()
  const transaction = s.scopes.withTransaction.bind(s.scopes)
  const held = vi.spyOn(s.scopes, 'withTransaction').mockImplementationOnce(async (scope, fn) => {
    const result = await transaction(scope, fn)
    saved.resolve()
    await publish.promise
    return result
  })
  const written = registry
    .withHandleReplacing({
      groupID: s.groupID,
      fn: async () => ({ result: undefined, updated: advanced }),
    })
    .then(
      () => null,
      (error: unknown) => error,
    )
  try {
    await saved.promise
    expect(
      await s.store.reserveSenderGenerations({
        groupID: s.groupID,
        epoch: Number(advanced.epoch),
        current: 0,
        size: 8,
        expectedHWM: 0,
      }),
    ).toBe(8)
    const state = await s.stored()
    expect(state.serialized.epoch).toBeGreaterThan(before.serialized.epoch)
    expect(state.stateVersion).toBe(before.stateVersion + 1)
    expect(state.senderGenerationHWM).toBeGreaterThan(0)
    expect(JSON.parse(state.serialized.ledgerEntries)).not.toEqual(stale.ledgerTokens)
    expect(registry.groupEpoch(s.groupID)).toBe(before.serialized.epoch)
    await expect(
      s.scopes.withTransaction(s.scopes.base, (scope) =>
        registry.withHandle({
          groupID: s.groupID,
          scope,
          fn: async (handle) => {
            expect(Number(handle.epoch)).toBe(state.serialized.epoch)
            expect(handle.ledgerTokens).toEqual(JSON.parse(state.serialized.ledgerEntries))
            expect(
              handle
                .listMembers()
                .map((member) => member.id)
                .sort(),
            ).toEqual(
              advanced
                .listMembers()
                .map((member) => member.id)
                .sort(),
            )
            expect(generation(handle)).toBe(state.senderGenerationHWM)
          },
        }),
      ),
    ).resolves.toBeUndefined()
    const after = await s.stored()
    expect(after.serialized.epoch).toBe(state.serialized.epoch)
    expect(after.stateVersion).toBe(state.stateVersion + 1)
    expect(after.serialized.ledgerEntries).toEqual(state.serialized.ledgerEntries)
  } finally {
    publish.resolve()
    await written
    held.mockRestore()
  }
  expect(await written).toBeNull()
  const newest = await s.stored()
  const restoreCount = restores.mock.calls.length
  expect(await registry.readHandle({ groupID: s.groupID, fn: serializeGroupState })).toEqual(
    newest.serialized,
  )
  expect(registry.groupEpoch(s.groupID)).toBe(newest.serialized.epoch)
  expect(restores).toHaveBeenCalledTimes(restoreCount)
  const nextSave = vi.fn()
  const unhook = s.alice.store.intercept('save', (next) => async (params) => {
    nextSave(params)
    return next(params)
  })
  await registry.withHandle({ groupID: s.groupID, fn: async () => {} })
  expect(nextSave).toHaveBeenCalledTimes(1)
  expect(nextSave.mock.calls[0]?.[0].expected).toEqual({
    epoch: newest.serialized.epoch,
    stateVersion: newest.stateVersion,
  })
  expect((await s.stored()).stateVersion).toBe(newest.stateVersion + 1)
  unhook()
})

test('a caller transaction cannot publish a sender behind intervening live sends', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const first = await s.aliceCrypto.wrap({ bytes: new TextEncoder().encode('first') })
  let intervening: Uint8Array | undefined
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    await registry.withHandle({ groupID: s.groupID, scope, fn: async () => {} })
    intervening = await s.aliceCrypto.wrap({ bytes: new TextEncoder().encode('intervening') })
    expect(await registry.readHandle({ groupID: s.groupID, fn: generation })).toBe(2)
  })
  const next = await s.aliceCrypto.wrap({ bytes: new TextEncoder().encode('after commit') })
  expect(await registry.readHandle({ groupID: s.groupID, fn: generation })).toBe(3)
  if (intervening == null) throw new Error('missing intervening frame')
  expect(new TextDecoder().decode((await s.bobCrypto.unwrap({ bytes: next })).payload)).toBe(
    'after commit',
  )
  expect(new TextDecoder().decode((await s.bobCrypto.unwrap({ bytes: intervening })).payload)).toBe(
    'intervening',
  )
  expect(new TextDecoder().decode((await s.bobCrypto.unwrap({ bytes: first })).payload)).toBe(
    'first',
  )
})

test.each(['restore count', 'restart state'])(
  'a rolled-back cold delete separates live and deletion restores and leaves restartable state (%s)',
  async (check) => {
    const s = await setup()
    const registry = restart(s.bob)
    const scopes = s.bob.world.scopes
    restores.mockClear()
    deletionRestores.mockClear()
    const rollback = new Error('abort delete')
    await expect(
      scopes.withTransaction(scopes.base, async (scope) => {
        await registry.deleteHandle({ groupID: s.groupID, scope })
        expect(await (await scopes.store(scope)).get(s.groupID)).toBeUndefined()
        throw rollback
      }),
    ).rejects.toBe(rollback)
    if (check === 'restore count') {
      expect(restores).toHaveBeenCalledTimes(1)
      expect(deletionRestores).toHaveBeenCalledTimes(1)
      expect(restores.mock.invocationCallOrder[0]).toBeLessThan(
        deletionRestores.mock.invocationCallOrder[0] ?? 0,
      )
    }
    const restarted = restart(s.bob)
    const first = await restarted.readHandle({ groupID: s.groupID, fn: (handle) => handle })
    expect(Number(first.epoch)).toBe(2)
    expect(
      first
        .listMembers()
        .map((member) => member.id)
        .sort(),
    ).toEqual(
      [
        s.group.real.committer.identity.id,
        ...s.group.real.members.map((member) => member.identity.id),
      ].toSorted(),
    )
    const second = await restarted.readHandle({ groupID: s.groupID, fn: (handle) => handle })
    expect(first).not.toBe(second)
    const crypto = s.crypto(restarted)
    const sealed = await s.aliceCrypto.wrap({ bytes: new TextEncoder().encode('after restart') })
    expect(new TextDecoder().decode((await crypto.unwrap({ bytes: sealed })).payload)).toBe(
      'after restart',
    )
  },
)

test('two restored registries get disjoint sender leases', async () => {
  const s = await setup()
  const first = restart(s.alice)
  const second = restart(s.alice)
  await second.readHandle({ groupID: s.groupID, fn: () => undefined })
  const firstCrypto = s.crypto(first)
  const secondCrypto = s.crypto(second)
  const firstBytes = new TextEncoder().encode('first lease holder')
  const secondBytes = new TextEncoder().encode('second lease holder')
  expect(
    (await s.bobCrypto.unwrap({ bytes: await firstCrypto.wrap({ bytes: firstBytes }) })).payload,
  ).toEqual(firstBytes)
  expect(
    (await s.bobCrypto.unwrap({ bytes: await secondCrypto.wrap({ bytes: secondBytes }) })).payload,
  ).toEqual(secondBytes)
})

test('a wrap after a rolled-back transactional replace seals at the committed epoch', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const before = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  const advanced = await s.advance()
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const rollback = new Error('probe rollback')
  const transaction = s.scopes.withTransaction(s.scopes.base, async (scope) => {
    await registry.replaceHandle({ groupID: s.groupID, handle: advanced, scope })
    ready.resolve()
    await release.promise
    throw rollback
  })
  await ready.promise
  try {
    await expect(
      s.aliceCrypto.wrap({ bytes: new TextEncoder().encode('during aborted invite') }),
    ).rejects.toThrow('superseded')
  } finally {
    release.resolve()
  }
  await expect(transaction).rejects.toBe(rollback)
  expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
  expect((await s.stored()).serialized.epoch).toBe(before)
}, 60000)

test('a base wrap during an open transactional replace neither waits on nor sees it', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const before = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  await s.aliceCrypto.wrap({ bytes: new TextEncoder().encode('reserve') })
  const advanced = await s.advance()
  const rollback = new Error('rollback nested replacement')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.replaceHandle({ groupID: s.groupID, handle: advanced, scope })
      const wrapped = s.aliceCrypto.wrap({
        bytes: new TextEncoder().encode('inside outer transaction'),
      })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          wrapped,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('nested wrap timed out')), 500)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
  expect((await s.stored()).serialized.epoch).toBe(before)
})

test('a transactional replace carries dirty receives into its own save', async () => {
  const s = await setup()
  const registry = s.alice.registry
  await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes: new Uint8Array([1]) }) })
  const before = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  const advanced = await s.advance()
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    const epochs: Array<number> = []
    const unhook = s.alice.store.intercept('save', (next, current) => async (params) => {
      if (current === scope) epochs.push(params.serialized.epoch)
      return next(params)
    })
    try {
      await registry.withHandleReplacing({
        groupID: s.groupID,
        scope,
        fn: async () => ({ result: undefined, updated: advanced }),
      })
      expect(epochs).toEqual([before, before + 1])
    } finally {
      unhook()
    }
  })
})

test('after a transactional replace that flushed receives, the published version matches the row', async () => {
  const s = await setup()
  const registry = s.alice.registry
  await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes: new Uint8Array([1]) }) })
  const before = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    const epochs: Array<number> = []
    const unhook = s.alice.store.intercept('save', (next, current) => async (params) => {
      if (current === scope) epochs.push(params.serialized.epoch)
      return next(params)
    })
    try {
      await registry.withHandleReplacing({ groupID: s.groupID, scope, fn: unchanged })
      expect(epochs).toEqual([before, before])
    } finally {
      unhook()
    }
  })
})

test('withHandleReplacingInTransaction stays private to its scope', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const commit = await buildRealCommit(s.group.real)
  const before = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  const control = await registry.readControlSnapshot(s.groupID)
  const changes: Array<number> = []
  registry.onEpochChanged(({ epoch: value }) => changes.push(value))
  const rollback = new Error('receive rollback')
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await registry.withHandleReplacingInTransaction({
        groupID: s.groupID,
        scope,
        fn: async ({ handle }) => {
          await handle.processMessage({ message: commit })
          return { result: undefined, updated: handle }
        },
      })
      expect(await registry.readHandle({ groupID: s.groupID, scope, fn: epoch })).toBe(before + 1)
      expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
      expect((await registry.readControlSnapshot(s.groupID)).ledger).toEqual(control.ledger)
      expect(registry.groupEpoch(s.groupID)).toBe(before)
      expect(changes).toEqual([])
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect((await s.stored()).serialized.epoch).toBe(before)
  expect(registry.groupEpoch(s.groupID)).toBe(before)
  expect(changes).toEqual([])
})

test('a base persist racing a transactional one conflicts within the mutex timeout', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const commit = await buildRealCommit(s.group.real)
  await registry.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async ({ handle }) => {
      await handle.processMessage({ message: commit })
      return { result: { epoch: Number(handle.epoch) }, updated: handle }
    },
  })
  const before = (await s.stored()).serialized.epoch
  const remove = await buildRealCommit(s.group.real, { removes: 1 })
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    await registry.withHandleReplacing({
      groupID: s.groupID,
      scope,
      fn: async (handle) => {
        await handle.processMessage({ message: remove })
        return { result: { epoch: Number(handle.epoch) }, updated: handle }
      },
    })
    expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
    await expect(
      registry.withHandle({ groupID: s.groupID, fn: async (handle) => Number(handle.epoch) }),
    ).rejects.toBeInstanceOf(GroupHandleConflictError)
  })
  const seen = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  const state = await s.stored()
  expect(state.serialized.epoch).toBe(before + 1)
  expect(seen).toBe(before + 1)
})

test('an epoch is never published before the row that carries it', async () => {
  const s = await setup()
  const original = s.alice.registry
  const commit = await buildRealCommit(s.group.real)
  await original.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async ({ handle }) => {
      await handle.processMessage({ message: commit })
      return { result: null, updated: handle }
    },
  })
  const before = (await s.stored()).serialized.epoch
  const order: Array<string> = []
  const unhook = s.alice.store.intercept('save', (next) => async (params) => {
    const result = await next(params)
    order.push(`persist:${params.serialized.epoch}`)
    return result
  })
  const registry = restart(s.alice)
  const stop = registry.onEpochChanged(({ groupID: changed, epoch: value }) => {
    if (changed === s.groupID) order.push(`publish:${value}`)
  })
  try {
    expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before)
    order.length = 0
    const remove = await buildRealCommit(s.group.real, { removes: 1 })
    const write = registry.withHandleReplacing({
      groupID: s.groupID,
      fn: async (handle) => {
        await handle.processMessage({ message: remove })
        return { result: Number(handle.epoch), updated: handle }
      },
    })
    const read = registry.readHandle({ groupID: s.groupID, fn: epoch })
    const [writeEpoch, readEpoch] = await Promise.all([write, read])
    expect(writeEpoch).toBe(before + 1)
    expect(readEpoch).toBe(before + 1)
    const published = order.indexOf(`publish:${before + 1}`)
    expect(published).toBeGreaterThanOrEqual(0)
    const persisted = order.indexOf(`persist:${before + 1}`)
    expect(persisted).toBeGreaterThanOrEqual(0)
    expect(persisted).toBeLessThan(published)
  } finally {
    stop()
    unhook()
  }
})

export type BoundGroupParams = {
  group: RegistryGroup
  groupID: string
  alice: RegistryMember
  scopes: RegistryMember['world']['scopes']
}

async function boundGroup(s: BoundGroupParams) {
  const seed = new Uint8Array(32).fill(73)
  const inception = await createInception({ seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const log = { chain: [inception], events: [] }
  const signer = await createControllerIdentity({ seed, profile: 0, log })
  const alice = s.group.real.members[0]
  const bob = s.group.real.members[1]
  if (alice == null || bob == null) throw new Error('missing identities')
  const binding = async (identity: MultiKeyIdentity): Promise<ControllerBinding> => ({
    id: controllerID,
    head: fixtureHead([inception]),
    capabilityDigest: rememberToken(
      await mintLeafCapability({
        now: Date.now,
        signer,
        controllerID,
        audience: identity.id,
        leafKey: identity.writeKey.publicKey,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ),
  })
  const groupID = `${s.groupID}-bound`
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error('missing ledger entry')
      return token
    })
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice.identity,
      groupID,
      controller: await binding(alice.identity),
      controllerLog: log,
      resolveLedgerEntries,
    }),
  )
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob.identity,
      controller: await binding(bob.identity),
    }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice.identity,
    recipientDID: bob.identity.id,
  })
  for (const token of invite.ledgerEntries) tokens.set(mls.ledgerEntryDigest(token), token)
  const added = await commitInvite({
    identity: alice.identity,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const joined = await processWelcome({
    identity: bob.identity,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  await s.alice.registry.seed({ groupID, handle: added.newGroup, scope: s.scopes.base })
  return {
    groupID,
    original: added.newGroup,
    bob: joined.group,
    bobIdentity: bob.identity,
    aliceIdentity: alice.identity,
    seed,
    inception,
    controllerID,
    binding,
  }
}

test('admission changes only after the transactional replace commits', async () => {
  const s = await setup()
  const startedAt = Date.now()
  const bound = await boundGroup(s)
  const registry = s.alice.registry
  const groupID = bound.groupID
  const before = await registry.readHandle({ groupID, fn: epoch })
  const access = createRegistryHandleAccess({
    registry,
    groupID,
    scope: s.scopes.base,
    initialEpoch: before,
  })
  expect(access.admission()).toEqual({ epoch: before, admissible: true })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(startedAt + 3661000)
  try {
    const renewed = await renewLeaf(
      fixtureOptions({
        identity: bound.bobIdentity,
        now: Date.now,
        group: bound.bob,
        binding: await bound.binding(bound.bobIdentity),
      }),
    )
    const candidate = await registry.readHandle({
      groupID,
      fn: async (handle) => {
        await handle.processMessage({
          message: renewed.commitMessage,
          resolveCarriedTokens: async () => renewed.carriedTokens,
        })
        return handle
      },
    })
    expect(candidate.sendAdmission()).toEqual({
      epoch: before + 1,
      admissible: false,
      reason: 'lapsed',
    })
    await s.scopes.withTransaction(s.scopes.base, async (scope) => {
      const transactionAccess = createRegistryHandleAccess({
        registry,
        groupID,
        scope,
        initialEpoch: before,
      })
      await guardedReplace({ access: transactionAccess, next: candidate })
      expect(access.epoch()).toBe(before)
      expect(access.admission()).toEqual({ epoch: before, admissible: true })
    })
    expect(access.epoch()).toBe(before + 1)
    expect(access.admission()).toEqual({ epoch: before + 1, admissible: false, reason: 'lapsed' })
    const restored = restart(s.alice)
    const restoredAccess = createRegistryHandleAccess({
      registry: restored,
      groupID,
      scope: s.scopes.base,
      initialEpoch: before,
    })
    await restored.readHandle({ groupID, fn: (handle) => handle.sendAdmission() })
    expect(restoredAccess.admission()).toEqual({
      epoch: before + 1,
      admissible: false,
      reason: 'lapsed',
    })
  } finally {
    vi.useRealTimers()
  }
})

test.each(['replacement', 'private mutation', 'seed'] as const)(
  'adoption confirms only after the outermost transaction commits (%s)',
  async (path) => {
    const s = await setup()
    const bound = await boundGroup(s)
    const registry = s.alice.registry
    const groupID = bound.groupID
    const original = await registry.readHandle({ groupID, fn: (handle) => handle })
    const seen: GroupHandleEvents['deviceRevoked'] = []
    original.events.on('deviceRevoked', (batch) => {
      seen.push(...batch)
    })
    const log = [
      bound.inception,
      await createSubjectRevoke({
        seed: new Uint8Array(32).fill(73),
        profile: 0,
        did: bound.controllerID,
        chain: [bound.inception],
        events: [],
        subject: bound.bobIdentity.id,
      }),
    ]
    const built = await revokeWithProof({
      identity: bound.aliceIdentity,
      group: original,
      log: { chain: log, events: [] },
      deny: [bound.bobIdentity.id],
    })
    if (built.status !== 'built') throw new Error('revocation proof produced no candidate')
    const candidate = built.result.newGroup
    const adopt = async (scope: MemoryScope) => {
      if (path === 'replacement')
        await registry.replaceHandle({ groupID, handle: candidate, scope })
      else if (path === 'private mutation')
        await registry.withHandleReplacingInTransaction({
          groupID,
          scope,
          fn: async () => ({ result: undefined, updated: candidate }),
        })
      else await registry.seed({ groupID, handle: candidate, scope, replace: true })
    }
    const rollback = new Error('abort adoption')
    await expect(
      s.scopes.withTransaction(s.scopes.base, async (scope) => {
        await s.scopes.withTransaction(scope, adopt)
        expect(seen).toEqual([])
        expect(registry.groupEpoch(groupID)).toBe(Number(original.epoch))
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(seen).toEqual([])
    expect(await registry.readHandle({ groupID, fn: epoch })).toBe(Number(original.epoch))
    await s.scopes.withTransaction(s.scopes.base, async (scope) => {
      await s.scopes.withTransaction(scope, adopt)
      expect(seen).toEqual([])
      expect(registry.groupEpoch(groupID)).toBe(Number(original.epoch))
    })
    expect(seen).toEqual([
      { device: bound.bobIdentity.id, controller: bound.controllerID, proofRef: { chainIndex: 1 } },
    ])
    expect(await registry.readHandle({ groupID, fn: epoch })).toBe(Number(candidate.epoch))
    candidate.confirmAdopted()
    expect(seen).toHaveLength(1)
  },
)

test('a failed delete CAS must not publish a tombstone on commit', async () => {
  const g = await createRegistryGroup({ id: 'review-delete-cas', size: 1, yield: false })
  const member = g.members[0]
  if (member == null) throw new Error('missing member')
  const { scopes } = member.world
  const groupID = g.groupID
  const stop = member.store.intercept('delete', (next) => async (params) => {
    const base = await scopes.store(scopes.base)
    const row = await base.get(groupID)
    if (row == null || row.deleted) throw new Error('missing state')
    expect(
      await base.save({
        groupID,
        serialized: row.serialized,
        stateVersion: row.stateVersion + 1,
        expected: { epoch: row.serialized.epoch, stateVersion: row.stateVersion },
      }),
    ).toBe(true)
    return next(params)
  })
  try {
    await scopes.withTransaction(scopes.base, async (scope) => {
      await expect(member.registry.deleteHandle({ groupID, scope })).rejects.toBeInstanceOf(
        GroupHandleConflictError,
      )
    })
    expect(await (await scopes.store(scopes.base)).get(groupID)).toMatchObject({ deleted: false })
    await expect(member.registry.readHandle({ groupID, fn: (h) => Number(h.epoch) })).resolves.toBe(
      Number(g.real.committer.handle.epoch),
    )
  } finally {
    stop()
    for (const entry of g.members) await entry.registry.dispose()
  }
})

test('a reload during an open transaction still publishes what it commits', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const before = await registry.readHandle({ groupID: s.groupID, fn: epoch })
  const advanced = await s.advance()
  const changes: Array<number> = []
  registry.onEpochChanged(({ epoch: value }) => changes.push(value))
  await s.scopes.withTransaction(s.scopes.base, async (scope) => {
    await registry.replaceHandle({ groupID: s.groupID, handle: advanced, scope })
    await registry.reload(s.groupID)
  })
  expect(changes).toEqual([before + 1])
  expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before + 1)
})

test.each(['before the transaction', 'before its first read ends'] as const)(
  'a transactional commit succeeds when a receive flush starts %s',
  async (start) => {
    const s = await setup()
    const registry = s.alice.registry
    await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes }) })
    const commit = await buildRealCommit(s.group.real)
    const before = (await s.stored()).serialized.epoch
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const unhook = s.alice.store.intercept('save', (next, scope) => async (params) => {
      if (scope === s.scopes.base) {
        started.resolve()
        await release.promise
      }
      return next(params)
    })
    let flushing: Promise<void> | undefined
    if (start === 'before the transaction') {
      flushing = registry.flushReceives(s.groupID)
      await started.promise
    }
    const unread = s.alice.store.intercept('get', (next, scope) => async (...args) => {
      const row = await next(...args)
      if (scope !== s.scopes.base && flushing == null) {
        release.resolve()
        flushing = registry.flushReceives(s.groupID)
        await Promise.race([flushing, new Promise((resolve) => setTimeout(resolve, 20))])
      }
      return row
    })
    const mutating = registry.withHandleReplacingInTransaction({
      groupID: s.groupID,
      scope: s.scopes.base,
      fn: async ({ handle }) => {
        release.resolve()
        if (start === 'before the transaction') await flushing
        await handle.processMessage({ message: commit })
        return { result: undefined, updated: handle }
      },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    release.resolve()
    await expect(mutating).resolves.toBeUndefined()
    await flushing
    unhook()
    unread()
    expect((await s.stored()).serialized.epoch).toBe(before + 1)
    expect(await registry.readHandle({ groupID: s.groupID, fn: epoch })).toBe(before + 1)
  },
)

test('a transactional commit succeeds while an opened message is being saved', async () => {
  const s = await setup()
  const registry = s.alice.registry
  const crypto = createRegistryGroupCrypto({
    registry,
    groupID: s.groupID,
    initialEpoch: 2,
    runtime,
    pending: {
      scope: s.scopes.base,
      list: () => s.store.listOpened(s.groupID),
      complete: (id) => s.store.completeOpened(s.groupID, id),
    },
  })
  const frame = await s.bobCrypto.wrap({ bytes })
  const commit = await buildRealCommit(s.group.real)
  const before = (await s.stored()).serialized.epoch
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unhook = s.alice.store.intercept('saveOpened', (next) => async (params) => {
    started.resolve()
    await release.promise
    return next(params)
  })
  const opening = crypto.unwrap({
    bytes: frame,
    frame: { id: 'one', topicID: 'topic', protocol: 'test/log', segment: 1, position: '1' },
  })
  await started.promise
  const mutating = registry.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async ({ handle }) => {
      release.resolve()
      await new Promise((resolve) => setTimeout(resolve, 20))
      await handle.processMessage({ message: commit })
      return { result: undefined, updated: handle }
    },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  release.resolve()
  await expect(mutating).resolves.toBeUndefined()
  expect((await opening).payload).toEqual(bytes)
  unhook()
  expect((await s.stored()).serialized.epoch).toBe(before + 1)
  expect(await s.store.listOpened(s.groupID)).toHaveLength(1)
})

test('a receive flush that waits for the handle ends before a transactional commit starts', async () => {
  const s = await setup()
  const registry = s.alice.registry
  await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes }) })
  const commit = await buildRealCommit(s.group.real)
  const before = (await s.stored()).serialized.epoch
  const reading = Promise.withResolvers<void>()
  const read = Promise.withResolvers<void>()
  const reader = registry.readHandle({
    groupID: s.groupID,
    fn: async () => {
      reading.resolve()
      await read.promise
    },
  })
  await reading.promise
  const flushing = registry.flushReceives(s.groupID)
  const mutating = registry.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async ({ handle }) => {
      await handle.processMessage({ message: commit })
      return { result: undefined, updated: handle }
    },
  })
  read.resolve()
  await reader
  await expect(mutating).resolves.toBeUndefined()
  await expect(flushing).resolves.toBeUndefined()
  expect((await s.stored()).serialized.epoch).toBe(before + 1)
})

test('a delete succeeds while a receive flush is being saved', async () => {
  const s = await setup()
  const registry = s.alice.registry
  await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes }) })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const unhook = s.alice.store.intercept('save', (next) => async (params) => {
    started.resolve()
    await release.promise
    return next(params)
  })
  const unread = s.alice.store.intercept('get', (next, scope) => async (...args) => {
    const row = await next(...args)
    if (scope !== s.scopes.base) {
      release.resolve()
      await flushing
    }
    return row
  })
  const flushing = registry.flushReceives(s.groupID).catch(() => {})
  await started.promise
  const deleting = registry.deleteHandle({ groupID: s.groupID, scope: s.scopes.base })
  await new Promise((resolve) => setTimeout(resolve, 20))
  release.resolve()
  await expect(deleting).resolves.toBeUndefined()
  unhook()
  unread()
  expect((await s.store.get(s.groupID, { includeDeleted: true }))?.deleted).toBe(true)
})

test('held saves continue after the held function throws', async () => {
  const s = await setup()
  const registry = s.alice.registry
  await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes }) })
  const before = await s.stored()
  const failure = new Error('held')
  let flushing: Promise<void> | undefined
  await expect(
    registry.holdGroupWrites({
      groupID: s.groupID,
      fn: async () => {
        flushing = registry.flushReceives(s.groupID)
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect((await s.stored()).stateVersion).toBe(before.stateVersion)
        throw failure
      },
    }),
  ).rejects.toBe(failure)
  await flushing
  expect((await s.stored()).stateVersion).toBe(before.stateVersion + 1)
})
