import {
  createMemoryGroupStateWorld,
  type MemoryGroupStateStore,
  MemoryLockTimeoutError,
  type MemoryScope,
} from '@kumiai/mls-rpc-testing'
import {
  type ConformanceGroupStateScopes,
  testGroupStateScopesConformance,
  testGroupStateStoreConformance,
} from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, describe, expect, expectTypeOf, test } from 'vitest'

import type { GroupStateScopes } from '../src/group-state-scopes.js'

testGroupStateScopesConformance({
  label: 'memory world',
  createScopes: () => createMemoryGroupStateWorld().scopes,
  listOpened: (store, groupID) => store.listOpened(groupID),
  concurrentBaseReads: true,
  concurrentTransactions: true,
})
testGroupStateStoreConformance({
  label: 'memory world, base scope',
  createStore: () => {
    const { scopes } = createMemoryGroupStateWorld()
    return scopes.store(scopes.base)
  },
  listOpened: (store, groupID) => store.listOpened(groupID),
})

describe('transaction store conformance', () => {
  const pending: Array<{ release: () => void; transaction: Promise<void> }> = []
  afterEach(async () => {
    for (const entry of pending.splice(0)) {
      entry.release()
      await entry.transaction
    }
  })
  testGroupStateStoreConformance({
    label: 'memory world, transaction scope',
    createStore: async () => {
      const { scopes } = createMemoryGroupStateWorld()
      const ready = defer<MemoryGroupStateStore>()
      const release = defer<void>()
      const transaction = scopes.withTransaction(scopes.base, async (tx) => {
        ready.resolve(await scopes.store(tx))
        await release.promise
      })
      pending.push({ release: () => release.resolve(), transaction })
      return ready.promise
    },
    listOpened: (store, groupID) => store.listOpened(groupID),
  })
})

test('the conformance scopes shape and the port accept each other', () => {
  expectTypeOf<GroupStateScopes<MemoryScope>>().toExtend<ConformanceGroupStateScopes<MemoryScope>>()
  expectTypeOf<ConformanceGroupStateScopes<MemoryScope>>().toExtend<GroupStateScopes<MemoryScope>>()
})

test('a write that waits past lockTimeoutMs rejects with MemoryLockTimeoutError', async () => {
  const { scopes } = createMemoryGroupStateWorld({ lockTimeoutMs: 20 })
  const base = await scopes.store(scopes.base)
  const serialized = {
    capabilityTokens: '[]',
    capabilityTokenHistory: '[]',
    mlsState: new Uint8Array([1]),
    credential: '{}',
    epoch: 1,
    ledgerEntries: '[]',
  }
  await scopes.withTransaction(scopes.base, async (tx) => {
    await (await scopes.store(tx)).save({
      groupID: 'g',
      serialized,
      stateVersion: 0,
      expected: null,
    })
    await expect(
      base.save({
        groupID: 'g',
        serialized,
        stateVersion: 1,
        expected: { epoch: 1, stateVersion: 0 },
      }),
    ).rejects.toBeInstanceOf(MemoryLockTimeoutError)
  })
  expect(await base.get('g')).toMatchObject({ serialized, stateVersion: 0 })
})
