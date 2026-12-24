import {
  commitInvite,
  commitLedgerEntries,
  controlCapabilities,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  GroupStateMismatchError,
  ledgerEntryDigest,
  processWelcome,
  removeMember,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import {
  createRegistryGroupCrypto,
  GroupHandleConflictError,
  type GroupHandleRegistry,
  MissingGroupMLSStateError,
  MLSEncryptor,
} from '@kumiai/mls-rpc'
import { buildRealCommit, type MemoryScope, randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import {
  createManualScheduler,
  createRegistryGroup,
  type RegistryGroup,
} from './fixtures/registry-world.js'

const groups: Array<RegistryGroup> = []
const registries: Array<GroupHandleRegistry<MemoryScope>> = []

async function setup() {
  const scheduler = createManualScheduler()
  const group = await createRegistryGroup({
    id: `registry-epochs-${groups.length}`,
    size: 2,
    registry: { scheduleReceiveFlush: scheduler.schedule },
  })
  groups.push(group)
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const scopes = member.world.scopes
  const store = await scopes.store(scopes.base)
  const registry = member.registry
  const groupID = group.groupID
  const read = () => registry.readHandle({ groupID, fn: (handle) => handle })
  const stored = async () => {
    const state = await store.get(groupID)
    if (state == null || state.deleted) throw new Error('missing live state')
    return state
  }
  return { group, member, scopes, store, registry, groupID, read, stored }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0))
    for (const member of group.members) await member.registry.dispose()
})

test.each(['staged open', 'transaction refresh', 'receiver drain'] as const)(
  'a same-epoch fork drops the live handle and reports one mismatch without merging (%s)',
  async (path) => {
    const s = await setup()
    const base = s.group.real.committer.handle
    const branch = async () => {
      const identity = await randomDeviceIdentity()
      const bundle = await createKeyPackageBundle(
        fixtureOptions({
          now: Date.now,
          identity,
          capabilities: controlCapabilities(),
        }),
      )
      const { invite } = await createInvite({
        group: base,
        identity: s.group.real.committer.identity,
        recipientDID: identity.id,
        permission: 'member',
      })
      for (const token of invite.ledgerEntries)
        s.group.real.bodies.set(ledgerEntryDigest(token), token)
      return commitInvite({
        identity: s.group.real.committer.identity,
        now: Date.now,
        group: base,
        keyPackage: bundle.publicPackage,
        invite,
      })
    }
    const advanced = await branch()
    const forked = await branch()
    const initial = await s.read()
    const live = initial.clone()
    await live.processMessage({ message: advanced.commitMessage })
    const fork = initial.clone()
    await fork.processMessage({ message: forked.commitMessage })
    let state = { ...(await s.stored()), serialized: serializeGroupState(live), stateVersion: 0 }
    s.member.store.intercept('get', () => async () => state)
    const registry = s.member.restart({ scheduleReceiveFlush: createManualScheduler().schedule })
    registries.push(registry)
    await registry.readHandle({ groupID: s.groupID, fn: () => undefined })
    const forkState = { ...state, serialized: serializeGroupState(fork), stateVersion: 1 }
    const durable = structuredClone(forkState)
    const sender = advanced.newGroup.clone()
    const stagedMessage = await sender.encrypt({ plaintext: new Uint8Array([1]) })
    const dirtyMessage = await sender.encrypt({ plaintext: new Uint8Array([2]) })
    const receive = () =>
      registry.withReceiveHandle(s.groupID, async (handle) => {
        await handle.decrypt({ message: dirtyMessage })
        return { result: undefined, accepted: 1 }
      })
    expect(durable.serialized.epoch).toBe(state.serialized.epoch)
    expect(fork.treeHash).not.toEqual(live.treeHash)
    const observed = vi.fn()
    const off = registry.onStateMismatch(observed)
    const displaced = vi.fn()
    registry.onHandleDisplaced(displaced)
    const saves: Array<number | undefined> = []
    s.member.store.intercept('save', () => async (params) => {
      saves.push(params.expected?.stateVersion)
      return path !== 'receiver drain'
    })
    let operation: Promise<unknown>
    if (path === 'staged open') {
      s.member.store.intercept('saveOpened', () => async () => {
        state = forkState
        return false
      })
      operation = registry.openStaged(s.groupID, async (handle, persistOpened) => {
        await receive()
        await handle.decrypt({ message: stagedMessage })
        await persistOpened(serializeGroupState(handle).mlsState, {
          frame: {
            id: 'fork-open',
            topicID: 'fork',
            protocol: 'test/log',
            segment: 1,
            position: '1',
          },
          payload: new Uint8Array([1]),
          senderDID: live.anchor.creatorDID,
        })
      })
    } else if (path === 'transaction refresh') {
      state = forkState
      operation = s.scopes.withTransaction(s.scopes.base, (scope) =>
        registry.withHandle({ groupID: s.groupID, scope, fn: async () => undefined }),
      )
    } else {
      await receive()
      state = forkState
      operation = registry.flushReceives(s.groupID)
    }
    await expect(operation).rejects.toThrow(GroupStateMismatchError)
    const reads = s.member.store.count('get')
    expect(
      await registry.readHandle({ groupID: s.groupID, fn: (handle) => handle.treeHash }),
    ).toEqual(fork.treeHash)
    expect(s.member.store.count('get')).toBe(reads + 1)
    expect(displaced).toHaveBeenCalledExactlyOnceWith(s.groupID)
    expect(state).toEqual(durable)
    expect(saves.every((version) => version === 0)).toBe(true)
    expect(observed).toHaveBeenCalledExactlyOnceWith({ groupID: s.groupID, field: 'treeHash' })
    off()
  },
)

test('a commit received during a merged save drops the incompatible live handle', async () => {
  const s = await setup()
  let state = await s.stored()
  s.member.store.intercept('get', () => async () => state)
  const registry = s.member.restart({ scheduleReceiveFlush: createManualScheduler().schedule })
  registries.push(registry)
  const initial = await s.read()
  const message = await s.group.real.committer.handle
    .clone()
    .encrypt({ plaintext: new Uint8Array([1]) })
  const token = s.group.real.committer.handle.ledgerTokens.at(-1)
  if (token == null) throw new Error('missing ledger token')
  const { commitMessage: nextCommit } = await commitLedgerEntries({
    identity: s.group.real.committer.identity,
    group: s.group.real.committer.handle,
    tokens: [token],
  })
  await registry.withReceiveHandle(s.groupID, async (handle) => {
    await handle.decrypt({ message })
    return { result: undefined, accepted: 1 }
  })
  state = { ...state, stateVersion: state.stateVersion + 1 }
  let saved: typeof state | undefined
  let saves = 0
  s.member.store.intercept('save', () => async (params) => {
    saves++
    if (saves === 1) return false
    state = { ...state, serialized: params.serialized, stateVersion: params.stateVersion }
    saved = structuredClone(state)
    await registry.withReceiveHandle(s.groupID, async (handle) => {
      await handle.processMessage({ message: nextCommit })
      expect(handle.epoch).toBe(initial.epoch + 1n)
      return { result: undefined, accepted: 1 }
    })
    return true
  })
  const observed = vi.fn()
  registry.onStateMismatch(observed)
  await expect(registry.flushReceives(s.groupID)).rejects.toThrow(GroupStateMismatchError)
  const reads = s.member.store.count('get')
  expect(await registry.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })).toBe(
    initial.epoch,
  )
  expect(s.member.store.count('get')).toBe(reads + 1)
  expect(state).toEqual(saved)
  expect(saves).toBe(2)
  expect(observed).toHaveBeenCalledExactlyOnceWith({ groupID: s.groupID, field: 'epoch' })
})

async function rosterSetup() {
  const s = await setup()
  const admin = s.group.real.committer.identity
  const member = await randomDeviceIdentity()
  const created = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: admin,
      groupID: `${s.groupID}-roster`,
      capabilities: controlCapabilities(),
    }),
  )
  const groupID = created.group.groupID
  await s.registry.seed({ groupID, handle: created.group, scope: s.scopes.base })
  const invite = async (group: GroupHandle) => {
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: member,
        capabilities: controlCapabilities(),
      }),
    )
    const { invite } = await createInvite({
      group,
      identity: admin,
      recipientDID: member.id,
      permission: 'member',
    })
    const added = await commitInvite({
      identity: admin,
      now: Date.now,
      group,
      keyPackage: bundle.publicPackage,
      invite,
    })
    return { ...added, bundle, invite }
  }
  return { ...s, groupID, admin, member, initial: created.group, invite }
}

test('epoch events carry the committed roster across removal and re-add', async () => {
  const s = await rosterSetup()
  const observed: Array<{ epoch: number; present: boolean | undefined }> = []
  s.registry.onEpochChanged((groupID, epoch, members) => {
    if (groupID === s.groupID) observed.push({ epoch, present: members?.has(s.member.id) })
  })
  const admitted = await s.invite(s.initial)
  await s.registry.replaceHandle({ groupID: s.groupID, handle: admitted.newGroup })
  const leafIndex = admitted.newGroup.findMemberLeafIndex(s.member.id)
  if (leafIndex == null) throw new Error('missing member leaf')
  const removed = await removeMember({ identity: s.admin, group: admitted.newGroup, leafIndex })
  await s.registry.replaceHandle({ groupID: s.groupID, handle: removed.newGroup })
  const readmitted = await s.invite(removed.newGroup)
  await s.registry.replaceHandle({ groupID: s.groupID, handle: readmitted.newGroup })
  expect(observed).toEqual([
    { epoch: Number(admitted.newGroup.epoch), present: true },
    { epoch: Number(removed.newGroup.epoch), present: false },
    { epoch: Number(readmitted.newGroup.epoch), present: true },
  ])
})

test('an unavailable committed roster publishes no members and allows same-epoch recovery', async () => {
  const s = await rosterSetup()
  const observed: Array<ReadonlySet<string> | undefined> = []
  s.registry.onEpochChanged((groupID, _epoch, members) => {
    if (groupID === s.groupID) observed.push(members)
  })
  const dialer = new MLSEncryptor({
    registry: s.registry,
    groupID: s.groupID,
    peerDID: s.member.id,
    role: 'dialer',
  })
  const disposed = vi.fn(async () => undefined)
  const unwatch = dialer.watchPeerRemoval(disposed)
  const admitted = await s.invite(s.initial)
  const memberRead = vi.spyOn(admitted.newGroup, 'listMembers').mockImplementation(() => {
    throw new Error('roster unavailable')
  })
  await expect(
    s.registry.replaceHandle({ groupID: s.groupID, handle: admitted.newGroup }),
  ).rejects.toThrow('roster unavailable')
  expect(observed).toEqual([undefined])
  expect(disposed).toHaveBeenCalledOnce()
  await expect(
    s.registry.replaceHandle({ groupID: s.groupID, handle: admitted.newGroup }),
  ).rejects.toThrow('roster unavailable')
  expect(observed).toEqual([undefined])
  memberRead.mockRestore()
  await s.registry.replaceHandle({ groupID: s.groupID, handle: admitted.newGroup })
  expect(observed).toHaveLength(2)
  expect(observed[1]?.has(s.member.id)).toBe(true)
  unwatch()
})

test('a newer Welcome seeds over a removed row with one save', async () => {
  const s = await rosterSetup()
  const admitted = await s.invite(s.initial)
  const { group: phoneHandle } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: s.member,
    invite: admitted.invite,
    welcome: admitted.welcomeMessage,
    keyPackageBundle: admitted.bundle,
  })
  const leafIndex = admitted.newGroup.findMemberLeafIndex(s.member.id)
  if (leafIndex == null) throw new Error('phone leaf missing before removal')
  const removal = await removeMember({ identity: s.admin, group: admitted.newGroup, leafIndex })
  await phoneHandle.processMessage({ message: removal.commitMessage })
  expect(phoneHandle.findMemberLeafIndex(s.member.id)).toBeUndefined()
  const readmitted = await s.invite(removal.newGroup)
  const { group: nextHandle } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: s.member,
    invite: readmitted.invite,
    welcome: readmitted.welcomeMessage,
    keyPackageBundle: readmitted.bundle,
  })
  const owner = s.group.members[0]
  if (owner == null) throw new Error('missing owner')
  owner.store.intercept('get', () => async () => ({
    deleted: false,
    serialized: serializeGroupState(phoneHandle),
    stateVersion: 0,
    senderGenerationHWM: 4,
  }))
  const saves: Array<number> = []
  owner.store.intercept('save', () => async (params) => {
    saves.push(params.serialized.epoch)
    return true
  })
  const registry = owner.restart()
  registries.push(registry)
  await registry.seed({
    groupID: s.groupID,
    handle: nextHandle,
    scope: s.scopes.base,
    replace: true,
  })
  expect(saves).toHaveLength(1)
  expect(saves[0]).toBe(Number(nextHandle.epoch))
  expect(
    await registry.readHandle({ groupID: s.groupID, fn: (handle) => Number(handle.epoch) }),
  ).toBe(Number(nextHandle.epoch))
})

test('restore resumes the sender at the stored high-water mark', async () => {
  const s = await setup()
  const state = await s.stored()
  s.member.store.intercept('get', () => async () => ({ ...state, senderGenerationHWM: 4 }))
  const registry = s.member.restart()
  registries.push(registry)
  const generation = await registry.readHandle({
    groupID: s.groupID,
    fn: (handle) => handle.senderGeneration(),
  })
  expect(generation).toBe(4)
})

test.each([false, true])(
  'delete refuses same-epoch seed and a newer epoch revives the tombstone (missing-row load: %s)',
  async (loadMissingRow) => {
    const s = await setup()
    const handle = await s.read()
    await s.registry.deleteHandle({ groupID: s.groupID, scope: s.scopes.base })
    expect(await s.store.get(s.groupID)).toBeUndefined()
    if (loadMissingRow) {
      s.registry.invalidate(s.groupID)
      await expect(
        s.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch }),
      ).rejects.toThrow('No MLS state')
    }
    await expect(
      s.registry.seed({ groupID: s.groupID, handle, scope: s.scopes.base }),
    ).rejects.toBeInstanceOf(GroupHandleConflictError)
    await handle.processMessage({ message: await buildRealCommit(s.group.real, {}) })
    await s.registry.seed({ groupID: s.groupID, handle, scope: s.scopes.base })
    expect(
      await s.registry.readHandle({ groupID: s.groupID, fn: (handle) => Number(handle.epoch) }),
    ).toBe(Number(handle.epoch))
    expect((await s.stored()).stateVersion).toBe(2)
    await s.registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
    expect((await s.stored()).stateVersion).toBe(3)
  },
)

test('a read racing a replace does not republish the older epoch', async () => {
  const s = await setup()
  const addCommit = await buildRealCommit(s.group.real)
  await s.registry.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async ({ handle }) => {
      await handle.processMessage({ message: addCommit })
      return { result: { epoch: Number(handle.epoch) }, updated: handle }
    },
    options: { resolveLedgerEntries: s.group.real.resolveLedgerEntries },
  })
  const N = (await s.stored()).serialized.epoch
  const removeCommit = await buildRealCommit(s.group.real, { removes: 1 })
  let concurrentEpochSeen: number | undefined
  await s.registry.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async ({ handle }) => {
      await handle.processMessage({ message: removeCommit })
      concurrentEpochSeen = await s.registry.readHandle({
        groupID: s.groupID,
        fn: (handle) => Number(handle.epoch),
      })
      return { result: { epoch: Number(handle.epoch) }, updated: handle }
    },
  })
  const finalEpoch = (await s.stored()).serialized.epoch
  expect(finalEpoch).toBe(N + 1)
  expect(concurrentEpochSeen).toBe(N)
  const reread = await s.registry.withHandle({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async (handle) => Number(handle.epoch),
  })
  expect(reread).toBe(N + 1)
})

test('a replace with an older handle is refused after a newer commit', async () => {
  const s = await setup()
  const frozen = await s.registry.readHandle({ groupID: s.groupID, fn: serializeGroupState })
  const addCommit = await buildRealCommit(s.group.real)
  await s.registry.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.scopes.base,
    fn: async ({ handle }) => {
      await handle.processMessage({ message: addCommit })
      return { result: undefined, updated: handle }
    },
    options: { resolveLedgerEntries: s.group.real.resolveLedgerEntries },
  })
  const accepted = await s.stored()
  const saves = s.member.store.count('save')
  await s.registry.replaceHandle({
    groupID: s.groupID,
    handle: await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: frozen,
    }),
    requireNewerEpoch: true,
  })
  expect(s.member.store.count('save')).toBe(saves)
  expect(await s.stored()).toEqual(accepted)
})

test('same-epoch revival is refused before a sender generation can be reused', async () => {
  const g = await createRegistryGroup({
    id: 'review-revival',
    size: 1,
    includeCommitter: true,
    yield: false,
  })
  const [sender, receiver] = g.members
  if (sender == null || receiver == null) throw new Error('missing members')
  const { registry, world } = sender
  const groupID = g.groupID
  const crypto = createRegistryGroupCrypto({
    registry,
    groupID,
    initialEpoch: 1,
    runtime: createRuntime(),
  })
  try {
    const old = await registry.readHandle({ groupID, fn: (h) => h })
    const first = await crypto.wrap({ bytes: new TextEncoder().encode('first') })
    await receiver.registry.withReceiveHandle(groupID, async (h) => ({
      result: await h.decrypt({ message: first }),
      accepted: 1,
    }))
    await registry.deleteHandle({ groupID, scope: world.scopes.base })
    await expect(
      registry.seed({ groupID, handle: old, scope: world.scopes.base }),
    ).rejects.toBeInstanceOf(GroupHandleConflictError)
    await expect(crypto.wrap({ bytes: new TextEncoder().encode('second') })).rejects.toBeInstanceOf(
      MissingGroupMLSStateError,
    )
  } finally {
    for (const member of g.members) await member.registry.dispose()
  }
})
