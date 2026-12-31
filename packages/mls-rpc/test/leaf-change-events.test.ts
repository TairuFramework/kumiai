import { type GroupHandle, type LeafChanges, removeMember } from '@kumiai/mls'
import type { GroupHandleRegistry } from '@kumiai/mls-rpc'
import { buildRealCommit, type MemoryScope } from '@kumiai/mls-rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createRegistryGroup,
  createRegistryMember,
  type RegistryGroup,
} from './fixtures/registry-world.js'

const groups: Array<RegistryGroup> = []
const registries: Array<GroupHandleRegistry<MemoryScope>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0))
    for (const member of group.members) await member.registry.dispose()
})

type ObservedEvent = {
  epoch: number
  available: boolean
  changes: LeafChanges | null
}

function observe(registry: GroupHandleRegistry<MemoryScope>, groupID: string) {
  const events: Array<ObservedEvent> = []
  const displaced: Array<string> = []
  registry.onEpochChanged(({ groupID: changed, epoch, members, changes }) => {
    if (changed === groupID) events.push({ epoch, available: members != null, changes })
  })
  registry.onHandleDisplaced((changed) => displaced.push(changed))
  return { events, displaced }
}

async function setup() {
  const group = await createRegistryGroup({ id: `leaf-changes-${groups.length}`, size: 2 })
  groups.push(group)
  const [alice, bob] = group.members
  if (alice == null || bob == null) throw new Error('Missing members')
  const { groupID } = group
  const { registry } = alice
  const { base } = alice.world.scopes
  const receive = async (message: Uint8Array, scope?: MemoryScope) => {
    await registry.withHandle({
      groupID,
      scope,
      fn: async (handle) => {
        await handle.processMessage({ message })
      },
    })
  }
  const current = () => registry.readHandle({ groupID, fn: (handle) => handle.clone() })
  const advanced = async (from: GroupHandle, message: Uint8Array) => {
    const next = from.clone()
    await next.processMessage({ message })
    return next
  }
  const start = await current()
  return {
    ...{ group, groupID, registry, base, alice, bob, receive, current, advanced },
    start,
    startEpoch: Number(start.epoch),
    ...observe(registry, groupID),
  }
}

function changes(partial: Partial<LeafChanges>): LeafChanges {
  return { removed: [], added: [], rejoined: [], rekeyed: [], ...partial }
}

test('one commit gives its exact leaf changes', async () => {
  const s = await setup()
  const other = observe(s.bob.registry, s.groupID)
  const newLeaf = s.start.members().leafCount
  const added = await buildRealCommit(s.group.real)
  await s.receive(added)
  await s.bob.registry.withHandle({
    groupID: s.groupID,
    fn: async (handle) => {
      await handle.processMessage({ message: added })
    },
  })
  const leafIndex = s.start.findMemberLeafIndex(s.bob.did)
  if (leafIndex == null) throw new Error('Missing leaf')
  await s.receive(await buildRealCommit(s.group.real, { removes: s.group.members.indexOf(s.bob) }))
  expect(s.events).toEqual([
    { epoch: s.startEpoch + 1, available: true, changes: changes({ added: [newLeaf] }) },
    { epoch: s.startEpoch + 2, available: true, changes: changes({ removed: [leafIndex] }) },
  ])
  expect(other.events).toEqual(s.events.slice(0, 1))
  expect(s.displaced).toEqual([])
})

test('an own commit gives its exact leaf changes', async () => {
  const s = await setup()
  const { committer } = s.group.real
  const { registry } = await createRegistryMember({
    groupID: s.groupID,
    did: committer.identity.id,
    handle: committer.handle,
  })
  registries.push(registry)
  const observed = observe(registry, s.groupID)
  const leafIndex = committer.handle.findMemberLeafIndex(s.bob.did)
  if (leafIndex == null) throw new Error('Missing leaf')
  const { newGroup } = await removeMember({
    group: committer.handle,
    identity: committer.identity,
    leafIndex,
  })
  await registry.replaceHandle({ groupID: s.groupID, handle: newGroup })
  expect(observed.events).toEqual([
    { epoch: s.startEpoch + 1, available: true, changes: changes({ removed: [leafIndex] }) },
  ])
})

test('several commits in one transaction give no list', async () => {
  const s = await setup()
  const messages = [await buildRealCommit(s.group.real), await buildRealCommit(s.group.real)]
  await s.alice.world.scopes.withTransaction(s.base, async (scope) => {
    for (const message of messages) await s.receive(message, scope)
  })
  expect(s.events).toEqual([{ epoch: s.startEpoch + 2, available: true, changes: null }])
  await s.receive(await buildRealCommit(s.group.real))
  expect(s.events[1]?.changes).toEqual(changes({ added: [expect.any(Number)] }))
})

test('one commit in a transaction gives its list', async () => {
  const s = await setup()
  const message = await buildRealCommit(s.group.real)
  await s.alice.world.scopes.withTransaction(s.base, (scope) => s.receive(message, scope))
  expect(s.events).toEqual([
    {
      epoch: s.startEpoch + 1,
      available: true,
      changes: changes({ added: [expect.any(Number)] }),
    },
  ])
})

test('a rejoin through a new seed gives no list and reports a displacement', async () => {
  for (const transactional of [false, true]) {
    const s = await setup()
    const next = await s.advanced(s.start, await buildRealCommit(s.group.real))
    expect(next.lastTransition).not.toBeNull()
    const seed = (scope: MemoryScope) =>
      s.registry.seed({ groupID: s.groupID, handle: next, scope, replace: true })
    await (transactional ? s.alice.world.scopes.withTransaction(s.base, seed) : seed(s.base))
    expect(s.events).toEqual([{ epoch: s.startEpoch + 1, available: true, changes: null }])
    expect(s.displaced).toEqual([s.groupID])
  }
})

test('a group forgotten and joined again gives no list', async () => {
  const s = await setup()
  const next = await s.advanced(s.start, await buildRealCommit(s.group.real))
  await s.registry.deleteHandle({ groupID: s.groupID, scope: s.base })
  await s.registry.seed({ groupID: s.groupID, handle: next, scope: s.base })
  expect(s.events).toEqual([{ epoch: s.startEpoch + 1, available: true, changes: null }])
})

test('a state restored from storage gives no list', async () => {
  const s = await setup()
  const other = s.alice.restart()
  registries.push(other)
  const next = await s.advanced(s.start, await buildRealCommit(s.group.real))
  await other.replaceHandle({ groupID: s.groupID, handle: next })
  await s.registry.refresh(s.groupID)
  expect(s.events).toEqual([{ epoch: s.startEpoch + 1, available: true, changes: null }])
})

test('a replacement in the same epoch is a displacement without a new epoch', async () => {
  const s = await setup()
  const { committer } = s.group.real
  const before = committer.handle
  const left = await buildRealCommit(s.group.real)
  committer.handle = before
  const right = await buildRealCommit(s.group.real)
  await s.receive(left)
  expect(s.events).toHaveLength(1)
  await s.registry.replaceHandle({ groupID: s.groupID, handle: await s.current() })
  expect(s.displaced).toEqual([])
  await s.registry.replaceHandle({
    groupID: s.groupID,
    handle: await s.advanced(s.start, right),
  })
  expect(s.displaced).toEqual([s.groupID])
  expect(s.events).toHaveLength(1)
  await s.receive(await buildRealCommit(s.group.real))
  expect(s.events[1]?.changes).toEqual(changes({ added: [expect.any(Number)] }))
  expect(s.displaced).toEqual([s.groupID])
})

test('a step from another branch with matching epochs gives no list', async () => {
  const s = await setup()
  const { committer } = s.group.real
  const before = committer.handle
  const left = await buildRealCommit(s.group.real)
  committer.handle = before
  const right = await buildRealCommit(s.group.real)
  const after = await buildRealCommit(s.group.real)
  await s.receive(left)
  const other = await s.advanced(await s.advanced(s.start, right), after)
  expect(other.lastTransition?.fromEpoch).toBe(BigInt(s.startEpoch + 1))
  await s.registry.replaceHandle({ groupID: s.groupID, handle: other })
  expect(s.events[1]).toEqual({ epoch: s.startEpoch + 2, available: true, changes: null })
})

test('calls about members becoming unavailable or available give no list', async () => {
  const s = await setup()
  const next = await s.advanced(s.start, await buildRealCommit(s.group.real))
  const members = vi.spyOn(next, 'listMembers').mockImplementation(() => {
    throw new Error('No members')
  })
  const replace = (handle: GroupHandle) => s.registry.replaceHandle({ groupID: s.groupID, handle })
  await expect(replace(next)).rejects.toThrow('No members')
  members.mockRestore()
  await replace(next)
  expect(s.events).toEqual([
    { epoch: s.startEpoch + 1, available: false, changes: null },
    { epoch: s.startEpoch + 1, available: true, changes: null },
  ])
  expect(s.displaced).toEqual([])
})

test('a commit after an epoch without members gives no list', async () => {
  const s = await setup()
  const next = await s.advanced(s.start, await buildRealCommit(s.group.real))
  const after = await s.advanced(next, await buildRealCommit(s.group.real))
  vi.spyOn(next, 'listMembers').mockImplementation(() => {
    throw new Error('No members')
  })
  await expect(s.registry.replaceHandle({ groupID: s.groupID, handle: next })).rejects.toThrow()
  await s.registry.replaceHandle({ groupID: s.groupID, handle: after })
  expect(s.events[1]).toEqual({ epoch: s.startEpoch + 2, available: true, changes: null })
})

test.each(['fromEpoch', 'toEpoch'] as const)(
  'a record with another %s gives no list',
  async (field) => {
    const s = await setup()
    const next = await s.advanced(s.start, await buildRealCommit(s.group.real))
    const record = next.lastTransition
    if (record == null) throw new Error('Missing record')
    vi.spyOn(next, 'lastTransition', 'get').mockReturnValue({ ...record, [field]: 99n })
    await s.registry.replaceHandle({ groupID: s.groupID, handle: next })
    expect(s.events).toEqual([{ epoch: s.startEpoch + 1, available: true, changes: null }])
  },
)

test('a rolled back commit gives no call, and the next commit gives its exact list', async () => {
  const s = await setup()
  const newLeaf = s.start.members().leafCount
  const message = await buildRealCommit(s.group.real)
  const rolledBack = s.alice.world.scopes.withTransaction(s.base, async (scope) => {
    await s.receive(message, scope)
    throw new Error('No transaction')
  })
  await expect(rolledBack).rejects.toThrow('No transaction')
  expect((await s.current()).epoch).toBe(BigInt(s.startEpoch))
  expect(s.events).toEqual([])
  expect(s.displaced).toEqual([])
  await s.receive(message)
  expect(s.events).toEqual([
    { epoch: s.startEpoch + 1, available: true, changes: changes({ added: [newLeaf] }) },
  ])
  expect(s.displaced).toEqual([])
})

test('a listener that throws stops neither the others nor the next exact list', async () => {
  const s = await setup()
  const newLeaf = s.start.members().leafCount
  const failing = vi.fn(() => {
    throw new Error('No listener')
  })
  s.registry.onEpochChanged(failing)
  s.registry.onHandleDisplaced(failing)
  const later = observe(s.registry, s.groupID)
  await s.receive(await buildRealCommit(s.group.real))
  await s.receive(await buildRealCommit(s.group.real))
  expect(failing).toHaveBeenCalledTimes(2)
  expect(later.events).toEqual([
    { epoch: s.startEpoch + 1, available: true, changes: changes({ added: [newLeaf] }) },
    { epoch: s.startEpoch + 2, available: true, changes: changes({ added: [newLeaf + 1] }) },
  ])
  expect(later.events).toEqual(s.events)
  const next = await s.advanced(await s.current(), await buildRealCommit(s.group.real))
  await s.registry.seed({ groupID: s.groupID, handle: next, scope: s.base, replace: true })
  expect(later.displaced).toEqual([s.groupID])
})

test('two groups that change by turns each give exact lists', async () => {
  const s = await setup()
  const other = await createRegistryGroup({ id: `leaf-changes-${groups.length}`, size: 3 })
  groups.push(other)
  const [member] = other.members
  if (member == null) throw new Error('Missing member')
  const { groupID } = other
  const handle = await member.registry.readHandle({ groupID, fn: (held) => held.clone() })
  await s.registry.seed({ groupID, handle, scope: s.base })
  const observed = observe(s.registry, groupID)
  const starts = [s.start.members().leafCount, handle.members().leafCount] as const
  expect(starts[0]).not.toBe(starts[1])
  for (let turn = 0; turn < 2; turn++) {
    await s.receive(await buildRealCommit(s.group.real))
    const message = await buildRealCommit(other.real)
    await s.registry.withHandle({
      groupID,
      fn: async (held) => {
        await held.processMessage({ message })
      },
    })
  }
  const expected = (epoch: number, leaf: number) =>
    [0, 1].map((turn) => ({
      epoch: epoch + turn + 1,
      available: true,
      changes: changes({ added: [leaf + turn] }),
    }))
  expect(s.events).toEqual(expected(s.startEpoch, starts[0]))
  expect(observed.events).toEqual(expected(Number(handle.epoch), starts[1]))
  expect([...s.displaced, ...observed.displaced]).toEqual([])
})
