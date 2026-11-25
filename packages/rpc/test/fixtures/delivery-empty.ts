import { createMemorySourceWire, type DeliveryAdapterFixture } from '@kumiai/rpc-conformance'
import { expect, vi } from 'vitest'

import { createAppLane } from '../../src/app-lane.js'
import type { PendingAppFrame } from '../../src/crypto.js'
import { createHubMux } from '../../src/hub-mux.js'
import * as execution from '../../src/record-delivery-executor.js'
import { APP_TOPIC_LABEL } from '../../src/topic.js'
import { createMemoryAppCursorStore } from './app-cursor.js'
import { testAppLaneParams } from './app-lane.js'
import { DurableFakeHub } from './durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fake-crypto.js'
import { chat } from './peer.js'

export async function createEmptyDeliveryFixture(durable = false, opened = false) {
  let listCalls = 0
  const rows = new Map<string, PendingAppFrame>()
  let handler = async (_record: PendingAppFrame) => {}
  const key = { groupID: 'empty', incarnation: 1 }
  const complete = async (id: string) => {
    rows.delete(id)
  }
  const mux = createHubMux({
    hub: new DurableFakeHub(),
    sourceWire: createMemorySourceWire(),
    localDID: 'bob',
    onReceiveEnded() {},
  })
  const capture = vi.spyOn(execution, 'createDeliveryExecutor')
  const changes = vi.spyOn(execution, 'createFinishChanges')
  try {
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: key,
        mux,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pendingKey: key,
          pending: durable
            ? {
                list: async () => {
                  listCalls++
                  return [...rows.values()]
                },
                complete,
                persistOpened: async (_state, record) => {
                  rows.set(record.frame.id, record)
                },
              }
            : undefined,
        }),
        claimOpened: opened
          ? async (_record, work) => {
              await work()
              return true
            }
          : undefined,
        deliver: (record) => handler(record),
        appliedEpoch: () => 1,
        localDID: 'bob',
        protocols: { chat },
        retentionSeconds: 60,
        appCursorStore: createMemoryAppCursorStore(),
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'empty',
      }),
    )
    expect(capture).toHaveBeenCalledTimes(1)
    const input = capture.mock.calls[0]?.[0]
    if (!input) throw new Error('Missing executor construction')
    const executor: execution.DeliveryExecutor = capture.mock.results[0]?.value
    const finish: execution.FinishChanges = changes.mock.results[0]?.value
    return {
      key,
      listCalls: () => listCalls,
      plant: async (records: Array<PendingAppFrame>) => {
        for (const record of records) rows.set(record.frame.id, record)
      },
      complete,
      remove: complete,
      cover: async () => {},
      setHandler: (next: typeof handler) => {
        handler = next
      },
      owner: input.owner,
      adapter: input.adapter,
      executor,
      changed: finish.changed,
      close: async () => {
        executor.stopAdmission()
        lane.dispose()
        mux.dispose()
      },
    }
  } finally {
    capture.mockRestore()
    changes.mockRestore()
  }
}

export async function createDurableAppLaneDeliveryFixture(): Promise<DeliveryAdapterFixture> {
  return createEmptyDeliveryFixture(true)
}
