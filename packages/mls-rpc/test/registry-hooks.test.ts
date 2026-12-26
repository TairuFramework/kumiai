import { ControllerHeadUnavailableError, type GroupHandle, serializeGroupState } from '@kumiai/mls'
import {
  createLedgerEntrySlot,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  type DeleteGroupStateParams,
  GroupStateErrors,
  type GroupStateHooks,
  type GroupStateSaveInfo,
  MissingGroupMLSStateError,
  type RegistryHandleAccessParams,
} from '@kumiai/mls-rpc'
import { buildRealCommit, type MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createManualScheduler,
  createRegistryGroup,
  type RegistryGroup,
  type RegistryMember,
} from './fixtures/registry-world.js'

const runtime = createRuntime()
const groups: Array<RegistryGroup> = []
const bytes = new Uint8Array([1, 2, 3])

async function setup(hooks: GroupStateHooks<MemoryScope> = {}) {
  const scheduler = createManualScheduler()
  const group = await createRegistryGroup({
    id: `registry-hooks-${groups.length}`,
    size: 2,
    registry: { hooks, scheduleReceiveFlush: scheduler.schedule },
  })
  groups.push(group)
  const alice = group.members[0]
  const bob = group.members[1]
  if (alice == null || bob == null) throw new Error('missing members')
  const crypto = (member: RegistryMember) =>
    createRegistryGroupCrypto({
      registry: member.registry,
      groupID: group.groupID,
      initialEpoch: 2,
      runtime,
    })
  const stored = async () => {
    const store = await alice.world.scopes.store(alice.world.scopes.base)
    const state = await store.get(group.groupID)
    if (state == null || state.deleted) throw new Error('missing live state')
    return state
  }
  const mutate = (fn?: (handle: GroupHandle) => Promise<GroupHandle>) =>
    alice.registry.withHandleReplacing({
      groupID: group.groupID,
      fn: async (handle) => {
        const updated = fn == null ? handle : await fn(handle)
        return { result: updated, updated }
      },
    })
  const advance = async () => {
    const commit = await buildRealCommit(group.real, { removes: 1 })
    return mutate(async (handle) => {
      await handle.processMessage({ message: commit })
      return handle
    })
  }
  return {
    group,
    groupID: group.groupID,
    alice,
    bob,
    aliceCrypto: crypto(alice),
    bobCrypto: crypto(bob),
    stored,
    mutate,
    advance,
  }
}

afterEach(async () => {
  for (const group of groups.splice(0)) {
    for (const member of group.members) await member.registry.dispose()
  }
})

test('beforeSave and afterSave bracket the row write with the save info', async () => {
  const events: Array<string> = []
  const beforeSave = vi.fn(async (_scope: MemoryScope, _info: GroupStateSaveInfo) => {
    events.push('beforeSave')
  })
  const afterSave = vi.fn(async (_scope: MemoryScope, _info: GroupStateSaveInfo) => {
    events.push('afterSave')
  })
  const s = await setup({ beforeSave, afterSave })
  const previous = await s.stored()
  s.alice.store.intercept('save', (next) => async (params) => {
    events.push('save')
    return next(params)
  })
  const updated = await s.advance()
  const info = {
    groupID: s.groupID,
    epoch: Number(updated.epoch),
    stateVersion: previous.stateVersion + 1,
    epochAdvanced: true,
    ledgerChanged: false,
    handle: updated,
  }
  expect(events).toEqual(['beforeSave', 'save', 'afterSave'])
  expect(beforeSave).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
  expect(afterSave).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
  expect(beforeSave.mock.calls[0]?.[1].handle).toBe(updated)
  expect(afterSave.mock.calls[0]?.[1]).toBe(beforeSave.mock.calls[0]?.[1])
})

test('a checkpoint save carries no handle', async () => {
  const infos: Array<GroupStateSaveInfo> = []
  const s = await setup({
    beforeSave: async (_scope, info) => {
      infos.push(info)
    },
  })
  let updated: GroupHandle | undefined
  await s.alice.registry.withHandleReplacing({
    groupID: s.groupID,
    fn: async (handle, persist) => {
      await persist(handle)
      updated = handle
      return { result: undefined, updated: handle }
    },
  })
  expect(infos).toHaveLength(2)
  expect(infos[0]?.handle).toBeUndefined()
  expect(infos[1]?.handle).toBe(updated)
})

test('a receive flush save carries no handle and runs the save hooks', async () => {
  const beforeSave = vi.fn(async () => {})
  const afterSave = vi.fn(async () => {})
  const saveNeedsTransaction = vi.fn(() => false)
  const s = await setup({ beforeSave, afterSave, saveNeedsTransaction })
  const previous = await s.stored()
  const frames = [await s.bobCrypto.wrap({ bytes }), await s.bobCrypto.wrap({ bytes })]
  for (const frame of frames) await s.aliceCrypto.unwrap({ bytes: frame })
  await s.alice.registry.flushReceives(s.groupID)
  const info = {
    groupID: s.groupID,
    epoch: previous.serialized.epoch,
    stateVersion: previous.stateVersion + 1,
    epochAdvanced: false,
    ledgerChanged: false,
    handle: undefined,
  }
  expect(beforeSave).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
  expect(afterSave).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
  expect(saveNeedsTransaction).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
})

test('a sender lease renewal flushes receives through the save hooks, then writes through the reservation', async () => {
  const events: Array<string> = []
  const beforeSave = vi.fn(async () => {
    events.push('beforeSave')
  })
  const afterSave = vi.fn(async () => {
    events.push('afterSave')
  })
  const saveNeedsTransaction = vi.fn(() => {
    events.push('saveNeedsTransaction')
    return false
  })
  const s = await setup({ beforeSave, afterSave, saveNeedsTransaction })
  for (let i = 0; i < 49; i++) await s.aliceCrypto.wrap({ bytes })
  const previous = await s.stored()
  const count = s.alice.store.count('reserveSenderGenerations')
  await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes }) })
  const dirty = await s.alice.registry.readHandle({ groupID: s.groupID, fn: serializeGroupState })
  const reserve = vi.fn()
  s.alice.store.intercept('reserveSenderGenerations', (next) => async (params) => {
    events.push('reserve')
    reserve(params)
    return next(params)
  })
  await s.aliceCrypto.wrap({ bytes })
  expect(s.alice.store.count('reserveSenderGenerations')).toBe(count + 1)
  expect(reserve).toHaveBeenCalledWith(
    expect.objectContaining({
      senderState: { mlsState: dirty.mlsState, stateVersion: previous.stateVersion + 1 },
    }),
  )
  const info = {
    groupID: s.groupID,
    epoch: previous.serialized.epoch,
    stateVersion: previous.stateVersion + 1,
    epochAdvanced: false,
    ledgerChanged: false,
    handle: undefined,
  }
  expect(events).toEqual(['saveNeedsTransaction', 'beforeSave', 'afterSave', 'reserve'])
  expect(beforeSave).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
  expect(afterSave).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
  expect(saveNeedsTransaction).toHaveBeenCalledExactlyOnceWith(s.alice.world.scopes.base, info)
})

test('ledgerChanged is true only when the updated ledger gains an entry', async () => {
  const infos: Array<GroupStateSaveInfo> = []
  const s = await setup({
    beforeSave: async (_scope, info) => {
      infos.push(info)
    },
  })
  await s.mutate()
  const commit = await buildRealCommit(s.group.real)
  await s.mutate(async (handle) => {
    await handle.processMessage({ message: commit })
    return handle
  })
  expect(infos.map((info) => info.ledgerChanged)).toEqual([false, true])
})

test.each([true, false, undefined])(
  'saveNeedsTransaction decides whether the save opens a transaction (%s)',
  async (decision) => {
    const scopes: Array<MemoryScope> = []
    const s = await setup({
      ...(decision == null ? {} : { saveNeedsTransaction: () => decision }),
      beforeSave: async (scope) => {
        scopes.push(scope)
      },
    })
    await s.mutate()
    expect(scopes).toHaveLength(1)
    if (decision === true)
      expect(s.alice.world.scopes.isTransactionBound(scopes[0] as MemoryScope)).toBe(true)
    else expect(scopes[0]).toBe(s.alice.world.scopes.base)
  },
)

test('a throwing afterSave rolls back a forced transaction and publishes nothing', async () => {
  const boom = new Error('boom')
  const s = await setup({
    saveNeedsTransaction: () => true,
    afterSave: async () => {
      throw boom
    },
  })
  const previous = await s.stored()
  const epoch = s.alice.registry.groupEpoch(s.groupID)
  await expect(s.advance()).rejects.toBe(boom)
  expect(await s.stored()).toEqual(previous)
  expect(s.alice.registry.groupEpoch(s.groupID)).toBe(epoch)
})

test('seed calls beforeSeedSave and afterSeedSave inside its transaction', async () => {
  const beforeSeedSave = vi.fn(async (_scope: MemoryScope) => {})
  const previous: Array<GroupHandle | null> = []
  const afterSeedSave = vi.fn(
    async (_scope: MemoryScope, info: { previous: () => GroupHandle | null }) => {
      previous.push(info.previous())
    },
  )
  const s = await setup({ beforeSeedSave, afterSeedSave })
  expect(previous).toEqual([null, null])
  for (let i = 0; i < 2; i++) {
    const tx = beforeSeedSave.mock.calls[i]?.[0]
    expect(tx).toBe(afterSeedSave.mock.calls[i]?.[0])
    expect(tx).toEqual(expect.objectContaining({ kind: 'transaction' }))
  }
  const old = await s.stored()
  await buildRealCommit(s.group.real, { removes: 1 })
  const next = s.group.real.committer.handle
  await s.alice.registry.seed({
    groupID: s.groupID,
    handle: next,
    scope: s.alice.world.scopes.base,
    replace: true,
  })
  expect(beforeSeedSave.mock.calls[2]?.[0]).toBe(afterSeedSave.mock.calls[2]?.[0])
  expect(beforeSeedSave.mock.calls[2]?.[0]).toEqual(
    expect.objectContaining({ kind: 'transaction' }),
  )
  expect(serializeGroupState(previous[2] as GroupHandle)).toEqual(old.serialized)
})

test("a rolled-back seed discards the seed hooks' transaction", async () => {
  const s = await setup()
  const boom = new Error('boom')
  const registry = s.alice.restart({
    hooks: {
      afterSeedSave: async () => {
        throw boom
      },
    },
  })
  try {
    await expect(
      registry.seed({
        groupID: 'failed-seed',
        handle: s.group.real.committer.handle,
        scope: s.alice.world.scopes.base,
      }),
    ).rejects.toBe(boom)
    const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
    expect(await store.get('failed-seed')).toBeUndefined()
    expect(registry.groupEpoch('failed-seed')).toBeNull()
    await expect(
      registry.readHandle({ groupID: 'failed-seed', fn: (handle) => handle }),
    ).rejects.toBeInstanceOf(MissingGroupMLSStateError)
  } finally {
    await registry.dispose()
  }
})

test('beforeDelete receives the handle being deleted before the tombstone', async () => {
  const beforeDelete = vi.fn(
    async (scope: MemoryScope, info: { groupID: string; handle: GroupHandle }) => {
      const store = await s.alice.world.scopes.store(scope)
      const state = await store.get(info.groupID)
      expect(state?.deleted).toBe(false)
      if (state == null || state.deleted) throw new Error('missing state')
      expect(Number(info.handle.epoch)).toBe(state.serialized.epoch)
    },
  )
  const s = await setup({ beforeDelete })
  await s.alice.registry.deleteHandle({ groupID: s.groupID, scope: s.alice.world.scopes.base })
  expect(beforeDelete).toHaveBeenCalledOnce()
  expect(beforeDelete.mock.calls[0]?.[1].groupID).toBe(s.groupID)
  const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
  expect(await store.get(s.groupID, { includeDeleted: true })).toMatchObject({ deleted: true })
})

for (const cause of ['cached', 'dirty receives', 'moved row']) {
  test(
    cause === 'cached'
      ? 'a rolled-back cached deletion keeps the locally held sender lease'
      : `a rolled-back deletion with ${cause} keeps the local sender lease`,
    async () => {
      let captured: GroupHandle | undefined
      const s = await setup({
        beforeDelete: async (_scope, info) => {
          captured = info.handle
        },
      })
      const retained = await s.aliceCrypto.wrap({ bytes })
      await s.aliceCrypto.wrap({ bytes })
      await s.aliceCrypto.wrap({ bytes })
      expect(
        await s.alice.registry.readHandle({
          groupID: s.groupID,
          fn: (handle) => handle.senderGeneration(),
        }),
      ).toBe(3)
      const state = await s.stored()
      expect(state.senderGenerationHWM).toBeGreaterThan(3)
      if (cause !== 'cached')
        await s.aliceCrypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes }) })
      if (cause === 'moved row') {
        const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
        expect(
          await store.save({
            groupID: s.groupID,
            serialized: state.serialized,
            stateVersion: state.stateVersion + 1,
            expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
          }),
        ).toBe(true)
      }
      const abort = new Error('abort delete')
      await expect(
        s.alice.world.scopes.withTransaction(s.alice.world.scopes.base, async (scope) => {
          await s.alice.registry.deleteHandle({ groupID: s.groupID, scope })
          throw abort
        }),
      ).rejects.toBe(abort)
      if (captured == null) throw new Error('missing deleted handle')
      const deleted = captured
      await expect(async () => deleted.encrypt({ plaintext: bytes })).rejects.toBeInstanceOf(
        ControllerHeadUnavailableError,
      )
      const live = await s.aliceCrypto.wrap({ bytes })
      expect(
        await s.alice.registry.readHandle({
          groupID: s.groupID,
          fn: (handle) => handle.senderGeneration(),
        }),
      ).toBe(4)
      expect((await s.bobCrypto.unwrap({ bytes: live })).payload).toEqual(bytes)
      expect((await s.bobCrypto.unwrap({ bytes: retained })).payload).toEqual(bytes)
    },
  )
}

test('replaceHandle with a precondition forces a transaction and passes it the offered handle', async () => {
  const s = await setup()
  const next = await s.alice.registry.readHandle({
    groupID: s.groupID,
    fn: (handle) => handle.clone(),
  })
  const precondition = vi.fn(async (scope: MemoryScope, offered: GroupHandle) => {
    expect(s.alice.world.scopes.isTransactionBound(scope)).toBe(true)
    expect(offered).toBe(next)
    return true
  })
  expect(
    await s.alice.registry.replaceHandle({ groupID: s.groupID, handle: next, precondition }),
  ).toBe(true)
  expect(precondition).toHaveBeenCalledOnce()
})

test('a refusing precondition leaves the held handle and row untouched', async () => {
  const s = await setup()
  const previous = await s.stored()
  const held = await s.alice.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const next = held.clone()
  expect(
    await s.alice.registry.replaceHandle({
      groupID: s.groupID,
      handle: next,
      precondition: async () => false,
    }),
  ).toBe(false)
  expect(await s.stored()).toEqual(previous)
  expect(
    await s.alice.registry.readHandle({ groupID: s.groupID, fn: serializeGroupState }),
  ).toEqual(serializeGroupState(held))
})

test('a precondition inside a caller transaction runs on that transaction', async () => {
  const s = await setup()
  const next = await s.alice.registry.readHandle({
    groupID: s.groupID,
    fn: (handle) => handle.clone(),
  })
  const precondition = vi.fn(async () => true)
  await s.alice.world.scopes.withTransaction(s.alice.world.scopes.base, async (scope) => {
    await s.alice.registry.replaceHandle({ groupID: s.groupID, handle: next, scope, precondition })
    expect(precondition).toHaveBeenCalledExactlyOnceWith(scope, next)
  })
})

test('registry access forwards its precondition and refuses when it fails', async () => {
  const s = await setup()
  const precondition = async () => false
  const params = {
    registry: s.alice.registry,
    groupID: s.groupID,
    scope: s.alice.world.scopes.base,
    initialEpoch: 2,
    precondition: () => precondition,
  }
  const access = createRegistryHandleAccess(params)
  const next = await access.read((handle) => handle.clone())
  const guard = vi.fn(async () => {})
  await expect(access.replace({ next, guard })).rejects.toSatisfy((error) =>
    GroupStateErrors.isDirect(error, 'GROUP_STATE_PRECONDITION_REFUSED'),
  )
  const adoptHandle = vi.fn<NonNullable<RegistryHandleAccessParams<MemoryScope>['adoptHandle']>>(
    async () => {},
  )
  await createRegistryHandleAccess({ ...params, adoptHandle }).replace({ next, guard })
  expect(adoptHandle).toHaveBeenCalledExactlyOnceWith({
    handle: next,
    guard: expect.any(Function),
    precondition: expect.any(Function),
  })
  const forwarded = adoptHandle.mock.calls[0]?.[0]
  if (forwarded == null) throw new Error('Missing adoption')
  guard.mockClear()
  await forwarded.guard(next)
  expect(guard).toHaveBeenCalledExactlyOnceWith(next)
  expect(await forwarded.precondition?.(params.scope, next)).toBe(false)
})

test('settled waits for an open transaction intent', async () => {
  const s = await setup()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const transaction = s.alice.world.scopes.withTransaction(
    s.alice.world.scopes.base,
    async (scope) => {
      await s.alice.registry.withHandleReplacing({
        groupID: s.groupID,
        scope,
        fn: async (handle) => ({ result: undefined, updated: handle }),
      })
      entered.resolve()
      await release.promise
    },
  )
  await entered.promise
  const resolved = vi.fn()
  const settled = s.alice.registry.settled(s.groupID).then(resolved)
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(resolved).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await transaction
    await settled
  }
  expect(resolved).toHaveBeenCalledOnce()
})

test('refresh publishes a row changed outside the registry', async () => {
  const s = await setup()
  const previous = await s.stored()
  await buildRealCommit(s.group.real, { removes: 1 })
  const next = s.group.real.committer.handle
  const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
  expect(
    await store.save({
      groupID: s.groupID,
      serialized: serializeGroupState(next),
      stateVersion: previous.stateVersion + 1,
      expected: { epoch: previous.serialized.epoch, stateVersion: previous.stateVersion },
    }),
  ).toBe(true)
  expect(s.alice.registry.groupEpoch(s.groupID)).toBe(previous.serialized.epoch)
  await s.alice.registry.refresh(s.groupID)
  expect(s.alice.registry.groupEpoch(s.groupID)).toBe(Number(next.epoch))
})

test('settled and refresh on a group never loaded', async () => {
  const s = await setup()
  const count = s.alice.store.count('save')
  await s.alice.registry.settled('none')
  await s.alice.registry.refresh('none')
  expect(s.alice.registry.groupEpoch('none')).toBeNull()
  expect(s.alice.store.count('save')).toBe(count)
})

test('settled and refresh on a group whose row was deleted', async () => {
  const s = await setup()
  const state = await s.stored()
  const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
  expect(
    await store.delete({
      groupID: s.groupID,
      expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
    }),
  ).toBe(true)
  await s.alice.registry.settled(s.groupID)
  await s.alice.registry.refresh(s.groupID)
  await expect(s.alice.registry.readControlSnapshot(s.groupID)).rejects.toBeInstanceOf(
    MissingGroupMLSStateError,
  )
})

test('refresh after an external tombstone and same-epoch revival publishes the revived row', async () => {
  const s = await setup()
  const state = await s.stored()
  const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
  expect(
    await store.delete({
      groupID: s.groupID,
      expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
    }),
  ).toBe(true)
  await s.alice.registry.refresh(s.groupID)
  await expect(s.alice.registry.readControlSnapshot(s.groupID)).rejects.toBeInstanceOf(
    MissingGroupMLSStateError,
  )
  const revived = await s.group.real.members[0]?.handle.clone()
  if (revived == null) throw new Error('missing revived handle')
  await revived.advanceSenderGeneration({ target: 1 })
  const serialized = serializeGroupState(revived)
  expect(
    await store.save({
      groupID: s.groupID,
      serialized,
      stateVersion: state.stateVersion + 2,
      expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion + 1 },
    }),
  ).toBe(true)
  await s.alice.registry.refresh(s.groupID)
  expect(
    await s.alice.registry.readHandle({ groupID: s.groupID, fn: serializeGroupState }),
  ).toEqual(serialized)
  expect(s.alice.registry.groupEpoch(s.groupID)).toBe(serialized.epoch)
})

test('beforeWrap runs before every wrap', async () => {
  const s = await setup()
  const events: Array<string> = []
  const beforeWrap = vi.fn(async () => {
    events.push('beforeWrap')
  })
  s.alice.store.intercept('reserveSenderGenerations', (next) => async (params) => {
    events.push('reserve')
    return next(params)
  })
  const crypto = createRegistryGroupCrypto({
    registry: s.alice.registry,
    groupID: s.groupID,
    initialEpoch: 2,
    runtime,
    beforeWrap,
  })
  await crypto.wrap({ bytes })
  await crypto.wrap({ bytes })
  expect(beforeWrap).toHaveBeenCalledTimes(2)
  expect(events).toEqual(['beforeWrap', 'reserve', 'beforeWrap'])
})

test('a rejecting beforeWrap reserves and spends nothing', async () => {
  const s = await setup()
  const boom = new Error('boom')
  let refuse = true
  const beforeWrap = async () => {
    if (refuse) throw boom
  }
  const crypto = createRegistryGroupCrypto({
    registry: s.alice.registry,
    groupID: s.groupID,
    initialEpoch: 2,
    runtime,
    beforeWrap,
  })
  const generation = await s.alice.registry.readHandle({
    groupID: s.groupID,
    fn: (handle) => handle.senderGeneration(),
  })
  const count = s.alice.store.count('reserveSenderGenerations')
  await expect(crypto.wrap({ bytes })).rejects.toBe(boom)
  expect(s.alice.store.count('reserveSenderGenerations')).toBe(count)
  refuse = false
  await crypto.wrap({ bytes })
  expect(
    await s.alice.registry.readHandle({
      groupID: s.groupID,
      fn: (handle) => handle.senderGeneration(),
    }),
  ).toBe(generation + 1)
})

test('the durable open saves through saveOpened', async () => {
  const s = await setup()
  const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
  const crypto = createRegistryGroupCrypto({
    registry: s.alice.registry,
    groupID: s.groupID,
    initialEpoch: 2,
    runtime,
    pending: {
      scope: s.alice.world.scopes.base,
      list: () => store.listOpened(s.groupID),
      complete: (id) => store.completeOpened(s.groupID, id),
    },
  })
  const saves = s.alice.store.count('save')
  const frame = { id: 'opened', topicID: 'topic', protocol: 'chat', segment: 1, position: '1' }
  expect(
    (await crypto.unwrap({ bytes: await s.bobCrypto.wrap({ bytes }), frame })).payload,
  ).toEqual(bytes)
  expect(s.alice.store.count('saveOpened')).toBe(1)
  expect(s.alice.store.count('save') - saves).toBe(0)
  expect(await store.listOpened(s.groupID)).toMatchObject([{ frame }])
})

test('delete must preserve the store method receiver', async () => {
  const g = await createRegistryGroup({ id: 'review-store-receiver', size: 1, yield: false })
  const member = g.members[0]
  if (member == null) throw new Error('missing member')
  const { scopes } = member.world
  const original = scopes.store
  scopes.store = async (scope) => {
    const store = await original(scope)
    return {
      ...store,
      sentinel: true,
      async delete(this: { sentinel: boolean }, params: DeleteGroupStateParams) {
        if (this?.sentinel !== true) throw new Error('delete lost its receiver')
        return store.delete(params)
      },
    }
  }
  try {
    await expect(
      member.registry.deleteHandle({ groupID: g.groupID, scope: scopes.base }),
    ).resolves.toBeUndefined()
  } finally {
    scopes.store = original
    for (const entry of g.members) await entry.registry.dispose()
  }
})

test('registry access installs its ledger slot on the mutation working handle', async () => {
  const s = await setup()
  const entrySlot = createLedgerEntrySlot()
  const params = {
    registry: s.alice.registry,
    groupID: s.groupID,
    scope: s.alice.world.scopes.base,
    initialEpoch: 2,
    entrySlot,
  }
  const access = createRegistryHandleAccess(params)
  await access.mutate(async (working) => {
    expect(working.resolveLedgerEntries).toBe(entrySlot.resolve)
  })
})
