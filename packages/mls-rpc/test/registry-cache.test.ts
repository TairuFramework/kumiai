import type * as GroupModule from '@kumiai/mls'
import {
  type GroupHandle,
  HUB_ENTRY_TYPE,
  resolveToken,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  GroupHandleConflictError,
  GroupHandleRegistry,
  MissingGroupMLSStateError,
} from '@kumiai/mls-rpc'
import { createMemoryGroupStateWorld, type MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createDelegatedGroup } from './fixtures/delegated-group.js'
import {
  createManualScheduler,
  createRegistryGroup,
  type RegistryGroup,
  type RegistryMember,
} from './fixtures/registry-world.js'

vi.mock('@kumiai/mls', async (importOriginal) => {
  const original = await importOriginal<typeof GroupModule>()
  return { ...original, restoreGroupState: vi.fn(original.restoreGroupState) }
})

const groups: Array<RegistryGroup> = []
const registries: Array<GroupHandleRegistry<MemoryScope>> = []
const restores = vi.mocked(restoreGroupState)

async function setup() {
  const group = await createRegistryGroup({ id: `registry-cache-${groups.length}`, size: 1 })
  groups.push(group)
  const member = group.members[0]
  const real = group.real.members[0]
  if (member == null || real == null) throw new Error('missing member')
  const store = await member.world.scopes.store(member.world.scopes.base)
  const stored = async () => {
    const state = await store.get(group.groupID)
    if (state == null || state.deleted) throw new Error('missing live state')
    return state
  }
  return {
    groupID: group.groupID,
    member,
    handle: real.handle,
    committer: group.real.committer.identity,
    store,
    stored,
  }
}

function restart(member: RegistryMember) {
  const registry = member.restart()
  registries.push(registry)
  return registry
}

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0)) {
    for (const member of group.members) await member.registry.dispose()
  }
  vi.clearAllMocks()
})

test('a first acquire reads the store once and caches', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const gets = s.member.store.count('get')
  const saves = s.member.store.count('save')
  const epoch = await registry.withHandle({ groupID: s.groupID, fn: async (h) => Number(h.epoch) })
  expect(epoch).toBe(Number(s.handle.epoch))
  expect(s.member.store.count('get') - gets).toBe(1)
  expect(s.member.store.count('save') - saves).toBe(1)
  await registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
  expect(s.member.store.count('get') - gets).toBe(1)
  expect(s.member.store.count('save') - saves).toBe(2)
})

test('concurrent first acquires share one store read', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const gets = s.member.store.count('get')
  const gate = Promise.withResolvers<void>()
  const unhook = s.member.store.intercept('get', (next) => async (...args) => {
    await gate.promise
    return next(...args)
  })
  const a = registry.withHandle({ groupID: s.groupID, fn: async (h) => Number(h.epoch) })
  const b = registry.withHandle({ groupID: s.groupID, fn: async (h) => Number(h.epoch) })
  try {
    await vi.waitFor(() => expect(s.member.store.count('get') - gets).toBe(1))
  } finally {
    gate.resolve()
    unhook()
  }
  const [ea, eb] = await Promise.all([a, b])
  expect(ea).toBe(Number(s.handle.epoch))
  expect(eb).toBe(Number(s.handle.epoch))
  expect(s.member.store.count('get') - gets).toBe(1)
})

test('the per-group mutex runs callbacks in order', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const observed: Array<string> = []
  const a = registry.withHandle({
    groupID: s.groupID,
    fn: async () => {
      observed.push('a-start')
      await new Promise((resolve) => setTimeout(resolve, 20))
      observed.push('a-end')
    },
  })
  const b = registry.withHandle({
    groupID: s.groupID,
    fn: async () => {
      observed.push('b-start')
      observed.push('b-end')
    },
  })
  await Promise.all([a, b])
  expect(observed).toEqual(['a-start', 'a-end', 'b-start', 'b-end'])
})

test('withHandle saves after a successful callback', async () => {
  const s = await setup()
  const before = await s.stored()
  const saves = s.member.store.count('save')
  await s.member.registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
  expect(s.member.store.count('save') - saves).toBe(1)
  const saved = await s.stored()
  expect(saved.serialized.epoch).toBe(Number(s.handle.epoch))
  expect(saved.stateVersion).toBe(before.stateVersion + 1)
})

test('a lost compare-and-swap rejects the operation', async () => {
  const s = await setup()
  const registry = restart(s.member)
  let superseded = false
  s.member.store.intercept('get', (next) => async (...args) => {
    const state = await next(...args)
    return superseded && state != null && !state.deleted
      ? {
          ...state,
          serialized: { ...state.serialized, mlsState: new Uint8Array([0]) },
          stateVersion: 2,
        }
      : state
  })
  s.member.store.intercept('save', () => async () => {
    superseded = true
    return false
  })
  const operation = registry.withHandle({ groupID: s.groupID, fn: async () => 'ciphertext' })
  await expect(operation).rejects.toBeInstanceOf(GroupHandleConflictError)
  await expect(operation).rejects.toThrow('MLS state persist was superseded')
})

test('an identical later row cannot authorise an older failed save', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const gets = s.member.store.count('get')
  let superseded = false
  s.member.store.intercept('get', (next) => async (...args) => {
    const state = await next(...args)
    return superseded && state != null ? { ...state, stateVersion: 2 } : state
  })
  s.member.store.intercept('save', () => async () => {
    superseded = true
    return false
  })
  await expect(
    registry.withHandle({ groupID: s.groupID, fn: async () => 'result' }),
  ).rejects.toThrow('MLS state persist was superseded')
  expect(s.member.store.count('get') - gets).toBe(1)
})

test('a throwing callback saves nothing', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const gets = s.member.store.count('get')
  const saves = s.member.store.count('save')
  await expect(
    registry.withHandle({
      groupID: s.groupID,
      fn: async () => {
        throw new Error('boom')
      },
    }),
  ).rejects.toThrow('boom')
  expect(s.member.store.count('save') - saves).toBe(0)
  await registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
  expect(s.member.store.count('get') - gets).toBe(1)
  expect(s.member.store.count('save') - saves).toBe(1)
})

test('invalidate forces a store read', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const gets = s.member.store.count('get')
  await registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
  expect(s.member.store.count('get') - gets).toBe(1)
  registry.invalidate(s.groupID)
  await registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
  expect(s.member.store.count('get') - gets).toBe(2)
})

test('a missing row raises MissingGroupMLSStateError', async () => {
  const s = await setup()
  const operation = s.member.registry.withHandle({ groupID: 'missing', fn: async () => undefined })
  await expect(operation).rejects.toBeInstanceOf(MissingGroupMLSStateError)
  await expect(operation).rejects.toThrow(/No MLS state for group/)
})

test('seed saves and primes the cache', async () => {
  const s = await setup()
  expect(s.member.store.count('save')).toBe(1)
  expect(s.member.store.count('get')).toBe(1)
  expect((await s.stored()).serialized).toEqual(serializeGroupState(s.handle))
  const gets = s.member.store.count('get')
  await s.member.registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
  expect(s.member.store.count('get')).toBe(gets)
  expect(s.member.store.count('save')).toBe(2)
})

test('a seed inside a rolled-back transaction leaves no cache entry', async () => {
  const s = await setup()
  const groupID = `${s.groupID}-rollback`
  const registry = restart(s.member)
  const saves = s.member.store.count('save')
  const scopes = s.member.world.scopes
  const gets = s.member.store.count('get')
  await expect(
    scopes.withTransaction(scopes.base, async (scope) => {
      await registry.seed({ groupID, handle: s.handle, scope })
      expect(s.member.store.count('save') - saves).toBe(1)
      throw new Error('rollback')
    }),
  ).rejects.toThrow('rollback')
  expect(registry.groupEpoch(groupID)).toBeNull()
  await expect(registry.withHandle({ groupID, fn: async () => undefined })).rejects.toBeInstanceOf(
    MissingGroupMLSStateError,
  )
  expect(s.member.store.count('get') - gets).toBe(1)
})

test('withHandleReplacing saves and publishes the returned handle', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const gets = s.member.store.count('get')
  const saves = s.member.store.count('save')
  await registry.withHandleReplacing({
    groupID: s.groupID,
    fn: async (handle) => {
      expect(handle).toBeDefined()
      return { result: undefined, updated: s.handle }
    },
  })
  expect(s.member.store.count('save') - saves).toBe(1)
  expect((await s.stored()).serialized.epoch).toBe(Number(s.handle.epoch))
  await registry.withHandle({ groupID: s.groupID, fn: async () => undefined })
  expect(s.member.store.count('get') - gets - 1).toBe(1)
  expect(s.member.store.count('save') - saves).toBe(2)
})

test('a throwing replacing callback saves nothing', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const saves = s.member.store.count('save')
  await expect(
    registry.withHandleReplacing({
      groupID: s.groupID,
      fn: async () => {
        throw new Error('boom')
      },
    }),
  ).rejects.toThrow('boom')
  expect(s.member.store.count('save') - saves).toBe(0)
})

test('a failed save neither publishes nor persists the staged ledger', async () => {
  const s = await setup()
  const registry = restart(s.member)
  const serialized = serializeGroupState(s.handle)
  const original = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized: { ...serialized, ledgerEntries: '[]' },
  })
  const existing = await s.stored()
  expect(
    await s.store.save({
      groupID: s.groupID,
      serialized: serializeGroupState(original),
      stateVersion: existing.stateVersion + 1,
      expected: { epoch: existing.serialized.epoch, stateVersion: existing.stateVersion },
    }),
  ).toBe(true)
  const before = await registry.readHandle({ groupID: s.groupID, fn: (h) => h.getLedger() })
  expect(JSON.parse(serialized.ledgerEntries)).not.toEqual(before)
  const started = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  let fail = true
  const unhook = s.member.store.intercept('save', (next) => async (params) => {
    if (!fail) return next(params)
    fail = false
    started.resolve()
    await held.promise
    throw new Error('replacement save failed')
  })
  try {
    const replacing = registry.withHandleReplacing({
      groupID: s.groupID,
      fn: async (handle) => {
        await handle.bootstrapLedger({ tokens: JSON.parse(serialized.ledgerEntries) })
        return { result: undefined, updated: handle }
      },
    })
    await started.promise
    expect((await registry.readControlSnapshot(s.groupID)).ledger).toEqual([])
    const reader = registry.readHandle({ groupID: s.groupID, fn: (h) => h.getLedger() })
    const writer = registry.withHandle({ groupID: s.groupID, fn: (h) => h.getLedger() })
    held.resolve()
    const [replaceResult, readResult, writeResult] = await Promise.allSettled([
      replacing,
      reader,
      writer,
    ])
    expect(replaceResult).toMatchObject({
      status: 'rejected',
      reason: new Error('replacement save failed'),
    })
    expect(readResult).toEqual({ status: 'fulfilled', value: before })
    expect(writeResult).toEqual({ status: 'fulfilled', value: before })
    expect(await registry.readHandle({ groupID: s.groupID, fn: (h) => h.getLedger() })).toEqual(
      before,
    )
    expect((await registry.readControlSnapshot(s.groupID)).ledger).toEqual([])
    expect(JSON.parse((await s.stored()).serialized.ledgerEntries)).toEqual([])
  } finally {
    held.resolve()
    unhook()
  }
})

test('readHandle hands out a clone without restoring', async () => {
  const s = await setup()
  restores.mockClear()
  const gets = s.member.store.count('get')
  const first = await s.member.registry.readHandle({ groupID: s.groupID, fn: (h) => h })
  const second = await s.member.registry.readHandle({ groupID: s.groupID, fn: (h) => h })
  expect(first).not.toBe(second)
  expect(first.ledger.map((entry) => entry.entryID)).toEqual(
    second.ledger.map((entry) => entry.entryID),
  )
  expect(first.epoch).toBe(second.epoch)
  await first.encrypt({ plaintext: new Uint8Array([1, 2, 3]) })
  const next = await s.member.registry.readHandle({ groupID: s.groupID, fn: (h) => h })
  expect(next.senderGeneration()).toBe(second.senderGeneration())
  expect(first.senderGeneration()).toBe(second.senderGeneration() + 1)
  expect(s.member.store.count('get') - gets).toBe(0)
  expect(restores).not.toHaveBeenCalled()
})

test('private reads and mutations keep ledger callbacks', async () => {
  const s = await setup()
  restores.mockClear()
  const resolveLedgerEntries = vi.fn(async () => [])
  const onLedgerEntries = vi.fn()
  await s.member.registry.withHandleReplacing({
    groupID: s.groupID,
    fn: async (handle) => ({
      result: undefined,
      updated: handle.clone({ resolveLedgerEntries, onLedgerEntries }),
    }),
  })
  await s.member.registry.readHandle({
    groupID: s.groupID,
    fn: (handle) => {
      expect(handle.resolveLedgerEntries).toBe(resolveLedgerEntries)
      expect(handle.onLedgerEntries).toBe(onLedgerEntries)
    },
  })
  await s.member.registry.withHandle({
    groupID: s.groupID,
    fn: async (handle) => {
      expect(handle.resolveLedgerEntries).toBe(resolveLedgerEntries)
      expect(handle.onLedgerEntries).toBe(onLedgerEntries)
    },
  })
  expect(restores).not.toHaveBeenCalled()
})

test('a mutation works on a clone without restoring', async () => {
  const s = await setup()
  restores.mockClear()
  let working: GroupHandle | undefined
  await s.member.registry.withHandle({
    groupID: s.groupID,
    fn: async (handle) => {
      working = handle
    },
  })
  const held = await s.member.registry.readHandle({ groupID: s.groupID, fn: (h) => h })
  expect(working).not.toBe(held)
  expect(restores).not.toHaveBeenCalled()
})

test('readHandle never saves', async () => {
  const s = await setup()
  const before = await s.stored()
  const saves = s.member.store.count('save')
  const epoch = await s.member.registry.readHandle({
    groupID: s.groupID,
    scope: s.member.world.scopes.base,
    fn: (h) => h.epoch,
  })
  expect(Number(epoch)).toBe(before.serialized.epoch)
  expect(s.member.store.count('save') - saves).toBe(0)
  const after = await s.stored()
  expect(after.serialized.epoch).toBe(before.serialized.epoch)
  expect(after.stateVersion).toBe(before.stateVersion)
})

test('readControlSnapshot returns a copy', async () => {
  const s = await setup()
  const first = await s.member.registry.readControlSnapshot(s.groupID)
  const creatorDID = first.anchor?.creatorDID
  expect(creatorDID).toBeTruthy()
  if (first.anchor == null) throw new Error('missing group anchor')
  first.anchor.creatorDID = 'did:test:changed'
  const bindings = new Map(first.bindings)
  const longForms = new Map(first.memberLongForms)
  expect(first.bindings).toBeInstanceOf(Map)
  expect(first.memberLongForms).toBeInstanceOf(Map)
  if (first.bindings instanceof Map) first.bindings.clear()
  if (first.memberLongForms instanceof Map) first.memberLongForms.clear()
  const second = await s.member.registry.readControlSnapshot(s.groupID)
  expect(second.anchor?.creatorDID).toBe(creatorDID)
  expect(second.bindings).toEqual(bindings)
  expect(second.memberLongForms).toEqual(longForms)
})

test('a control snapshot carries a copy of the recorded hub', async () => {
  const s = await setup()
  expect((await s.member.registry.readControlSnapshot(s.groupID)).hub).toBeNull()
  const hub = {
    hubURL: 'https://hub.example',
    hubStoreID: 'store',
    serverDID: 'did:key:zHub',
  }
  const token = await signLedgerEntry({
    identity: s.committer,
    entry: { type: HUB_ENTRY_TYPE, groupID: s.groupID, subject: s.groupID, value: hub },
  })
  const handle = s.handle.clone()
  await handle.applyLedgerEntries([token])
  const world = createMemoryGroupStateWorld()
  const registry = new GroupHandleRegistry({ runtime: createRuntime(), scopes: world.scopes })
  registries.push(registry)
  await registry.seed({ groupID: s.groupID, handle, scope: world.scopes.base })
  const snapshot = await registry.readControlSnapshot(s.groupID)
  const read = snapshot.hub
  expect(read).toEqual(hub)
  if (read == null) throw new Error('missing hub')
  read.hubURL = 'https://other.example'
  expect(snapshot.hub).toEqual(hub)
  expect((await registry.readControlSnapshot(s.groupID)).hub).toEqual(hub)
})

test('a control snapshot resolves bound leaf digests and isolates token map mutations', async () => {
  const fixture = await createDelegatedGroup()
  const world = createMemoryGroupStateWorld()
  const registry = new GroupHandleRegistry({ runtime: createRuntime(), scopes: world.scopes })
  const groupID = fixture.member.groupID
  const expected = new Map(fixture.member.capabilityTokens)
  try {
    await registry.seed({ groupID, handle: fixture.member, scope: world.scopes.base })
    const snapshot = await registry.readControlSnapshot(groupID)
    const member = snapshot.bindings.get(fixture.identity.id)
    expect(member?.capabilityDigest).toBe(fixture.bound.binding.capabilityDigest)
    expect(member?.holderGrantDigest).toBe(fixture.bound.binding.holderGrantDigest)
    expect(member?.capabilityDigest).toBeDefined()
    expect(member?.holderGrantDigest).toBeDefined()
    const tokens = snapshot.capabilityTokens
    expect(tokens).toEqual(expected)
    for (const binding of snapshot.bindings.values()) {
      for (const digest of [binding.capabilityDigest, binding.holderGrantDigest]) {
        if (digest == null) continue
        expect(resolveToken({ digest, lookup: { held: tokens, carried: new Map() } })).toBe(
          expected.get(digest),
        )
      }
    }
    if (!(tokens instanceof Map)) throw new Error('Expected a mutable snapshot map copy')
    tokens.clear()
    expect(snapshot.capabilityTokens).toEqual(expected)
    const later = await registry.readControlSnapshot(groupID)
    expect(later.capabilityTokens).toEqual(expected)
    expect(later.capabilityTokens).not.toBe(snapshot.capabilityTokens)
    expect(fixture.member.capabilityTokens).toEqual(expected)
  } finally {
    await registry.dispose()
  }
})

test('a mutex wait times out on the injected timer, not wall time', async () => {
  const s = await setup()
  const scheduler = createManualScheduler()
  const monotonicNow = vi.fn(() => 0)
  const registry = s.member.restart({
    runtime: createRuntime({ now: () => 0, monotonicNow }),
    scheduleMutexTimeout: scheduler.schedule,
  })
  registries.push(registry)
  const started = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const holder = registry.withReceiveHandle(s.groupID, async () => {
    started.resolve()
    await gate.promise
    return { result: undefined, accepted: 0 }
  })
  await started.promise
  const before = monotonicNow.mock.calls.length
  try {
    const waiter = registry.withReceiveHandle(s.groupID, async () => ({
      result: undefined,
      accepted: 0,
    }))
    const rejected = expect(waiter).rejects.toThrow(/locked/)
    await vi.waitFor(() => expect(scheduler.pending.some((task) => !task.cancelled)).toBe(true))
    await scheduler.runNext()
    await rejected
    expect(monotonicNow.mock.calls.length).toBeGreaterThan(before)
  } finally {
    gate.resolve()
    await holder
  }
})

test.each(['scheduleMutexTimeout', 'scheduleReceiveFlush'] as const)(
  '%s invokes the scheduler with the registry as receiver',
  async (schedulerName) => {
    const s = await setup()
    const scheduler = createManualScheduler()
    const receivers: Array<GroupHandleRegistry<MemoryScope>> = []
    const epochs: Array<number | null> = []
    const registry = s.member.restart({
      [schedulerName]: function (
        this: GroupHandleRegistry<MemoryScope>,
        callback: () => void | Promise<void>,
        delayMs: number,
      ) {
        receivers.push(this)
        epochs.push(this.groupEpoch(s.groupID))
        return scheduler.schedule(callback, delayMs)
      },
    })
    registries.push(registry)
    await registry.withReceiveHandle(s.groupID, async () => ({ result: undefined, accepted: 1 }))
    expect(receivers.length).toBeGreaterThan(0)
    expect(receivers.every((receiver) => receiver === registry)).toBe(true)
    expect(epochs).toContain(Number(s.handle.epoch))
  },
)
