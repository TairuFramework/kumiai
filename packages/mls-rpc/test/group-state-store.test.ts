import { createMemoryGroupStateStore } from '@kumiai/mls-rpc-testing'
import {
  type ConformanceGroupStateStore,
  testGroupStateStoreConformance,
} from '@kumiai/rpc-conformance'
import { expect, expectTypeOf, test } from 'vitest'

import type { GroupStateStore } from '../src/index.js'

testGroupStateStoreConformance({
  label: 'memory double',
  createStore: () => createMemoryGroupStateStore(),
  listOpened: (store, groupID) => store.listOpened(groupID),
})

test('the conformance shape and the port accept each other', () => {
  expectTypeOf<GroupStateStore>().toExtend<ConformanceGroupStateStore>()
  expectTypeOf<ConformanceGroupStateStore>().toExtend<GroupStateStore>()
})

test('opened records are copied and completion is scoped to the group', async () => {
  const store = createMemoryGroupStateStore()
  const serialized = {
    capabilityTokens: '[]',
    capabilityTokenHistory: '[]',
    mlsState: new Uint8Array([1]),
    credential: '{}',
    epoch: 1,
    ledgerEntries: '[]',
  }
  const record = {
    frame: { id: 'f1', topicID: 'topic', protocol: 'protocol', segment: 0, position: '1' },
    payload: new Uint8Array([1]),
    senderDID: 'did:key:sender',
  }
  for (const groupID of ['g', 'h']) {
    await store.save({ groupID, serialized, stateVersion: 0, expected: null })
    await store.saveOpened({
      groupID,
      serialized,
      stateVersion: 1,
      expected: { epoch: 1, stateVersion: 0 },
      record,
    })
  }
  record.payload[0] = 9
  record.frame.topicID = 'changed'
  const opened = await store.listOpened('g')
  expect(opened).toMatchObject([{ payload: new Uint8Array([1]), frame: { topicID: 'topic' } }])
  const first = opened[0]
  if (first == null) throw new Error('Expected an opened record')
  first.payload[0] = 8
  first.frame.topicID = 'changed again'
  expect(await store.listOpened('g')).toMatchObject([
    { payload: new Uint8Array([1]), frame: { topicID: 'topic' } },
  ])
  await store.completeOpened('g', 'missing')
  expect(await store.listOpened('g')).toHaveLength(1)
  await store.completeOpened('g', 'f1')
  expect(await store.listOpened('g')).toEqual([])
  expect(await store.listOpened('h')).toHaveLength(1)
  expect(await createMemoryGroupStateStore().listOpened('h')).toEqual([])
})
