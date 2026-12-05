import type { GroupHandleRegistry, MLSEncryptorRegistry } from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { defer } from '@sozai/async'
import { expect, expectTypeOf, test } from 'vitest'

import { createRegistryGroup } from './fixtures/registry-world.js'

test('a seeded group reads back through the registry and persists a mutation', async () => {
  const group = await createRegistryGroup({ id: 'smoke', size: 2 })
  const [alice] = group.members
  if (alice == null) throw new Error('Missing group member')
  expect(alice.registry.groupEpoch(group.groupID)).toBe(Number(group.real.committer.handle.epoch))
  const epoch = await alice.registry.readHandle({
    groupID: group.groupID,
    fn: (handle) => Number(handle.epoch),
  })
  expect(epoch).toBe(alice.registry.groupEpoch(group.groupID))
  const savesBefore = alice.store.count('save')
  await alice.registry.withHandle({ groupID: group.groupID, fn: async () => undefined })
  expect(alice.store.count('save')).toBe(savesBefore + 1)
})

test('the registry satisfies the encryptor registry contract', () => {
  expectTypeOf<GroupHandleRegistry<MemoryScope>>().toExtend<MLSEncryptorRegistry>()
})

test('save hooks run around the write in the requested transaction', async () => {
  const calls: Array<string> = []
  const group = await createRegistryGroup({
    id: 'save-hooks',
    size: 1,
    registry: {
      hooks: {
        saveNeedsTransaction: (scope, info) => {
          expect(scope.kind).toBe('base')
          expect(info).toMatchObject({
            groupID: 'save-hooks',
            stateVersion: 1,
            epochAdvanced: false,
            ledgerChanged: false,
          })
          expect(info.handle).toBeDefined()
          calls.push('needs-transaction')
          return true
        },
        beforeSave: async (scope) => {
          expect(scope.kind).toBe('transaction')
          calls.push('before')
        },
        afterSave: async (scope) => {
          expect(scope.kind).toBe('transaction')
          calls.push('after')
        },
      },
    },
  })
  const alice = group.members[0]
  if (alice == null) throw new Error('Missing group member')
  alice.store.intercept('save', (next, scope) => async (params) => {
    expect(scope.kind).toBe('transaction')
    calls.push('save')
    return next(params)
  })
  await alice.registry.withHandle({ groupID: group.groupID, fn: async () => undefined })
  expect(calls).toEqual(['needs-transaction', 'before', 'save', 'after'])
  expect(
    await (await alice.world.scopes.store(alice.world.scopes.base)).get(group.groupID),
  ).toMatchObject({ stateVersion: 1 })
})

test('seed and delete hooks run in their saving scope', async () => {
  const calls: Array<string> = []
  const group = await createRegistryGroup({
    id: 'seed-delete-hooks',
    size: 1,
    registry: {
      hooks: {
        beforeSeedSave: async (scope, info) => {
          expect(scope.kind).toBe('transaction')
          expect(info.groupID).toBe('seed-delete-hooks')
          calls.push('before-seed')
        },
        afterSeedSave: async (scope, info) => {
          expect(scope.kind).toBe('transaction')
          expect(info.previous()).toBeNull()
          calls.push('after-seed')
        },
        beforeDelete: async (scope, info) => {
          expect(scope.kind).toBe('transaction')
          expect(info.handle.groupID).toBe(info.groupID)
          calls.push('before-delete')
        },
      },
    },
  })
  const alice = group.members[0]
  if (alice == null) throw new Error('Missing group member')
  alice.store.intercept('delete', (next) => async (params) => {
    calls.push('delete')
    return next(params)
  })
  await alice.registry.deleteHandle({ groupID: group.groupID, scope: alice.world.scopes.base })
  expect(calls).toEqual(['before-seed', 'after-seed', 'before-delete', 'delete'])
  expect(
    await (await alice.world.scopes.store(alice.world.scopes.base)).get(group.groupID),
  ).toBeUndefined()
})

test('replacement checks its precondition after the guard inside a transaction', async () => {
  const group = await createRegistryGroup({ id: 'replacement-precondition', size: 1 })
  const alice = group.members[0]
  if (alice == null) throw new Error('Missing group member')
  const handle = await alice.registry.readHandle({ groupID: group.groupID, fn: (handle) => handle })
  const calls: Array<string> = []
  const saves = alice.store.count('save')
  expect(
    await alice.registry.replaceHandle({
      groupID: group.groupID,
      handle,
      guard: async () => {
        calls.push('guard')
      },
      precondition: async (scope, next) => {
        expect(scope.kind).toBe('transaction')
        expect(next).toBe(handle)
        calls.push('precondition')
        return false
      },
    }),
  ).toBe(false)
  expect(calls).toEqual(['guard', 'precondition'])
  expect(alice.store.count('save')).toBe(saves)
})

test('settled waits for an active write and refresh reads persisted state', async () => {
  const group = await createRegistryGroup({ id: 'settled-refresh', size: 1 })
  const alice = group.members[0]
  if (alice == null) throw new Error('Missing group member')
  const started = defer<void>()
  const release = defer<void>()
  const mutation = alice.registry.withHandle({
    groupID: group.groupID,
    fn: async () => {
      started.resolve()
      await release.promise
    },
  })
  await started.promise
  let settled = false
  const waiting = alice.registry.settled(group.groupID).then(() => {
    settled = true
  })
  try {
    await Promise.resolve()
    expect(settled).toBe(false)
  } finally {
    release.resolve()
  }
  await mutation
  await waiting
  expect(settled).toBe(true)
  const reads = alice.store.count('get')
  await alice.registry.refresh(group.groupID)
  expect(alice.store.count('get')).toBe(reads + 1)
})
