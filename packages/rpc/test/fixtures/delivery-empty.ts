import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { vi } from 'vitest'

import { createAppLane } from '../../src/app-lane.js'
import { createHubMux } from '../../src/hub-mux.js'
import * as execution from '../../src/record-delivery-executor.js'
import { APP_TOPIC_LABEL } from '../../src/topic.js'
import { createMemoryAppCursorStore } from './app-cursor.js'
import { testAppLaneParams } from './app-lane.js'
import { DurableFakeHub } from './durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fake-crypto.js'
import { chat } from './peer.js'

export async function createEmptyDeliveryFixture() {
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
        groupKey: { groupID: 'empty', incarnation: 1 },
        mux,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob' }),
        appliedEpoch: () => 1,
        localDID: 'bob',
        protocols: { chat },
        retentionSeconds: 60,
        appCursorStore: createMemoryAppCursorStore(),
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'empty',
      }),
    )
    const input = capture.mock.calls[0]?.[0]
    if (!input) throw new Error('Missing executor construction')
    const executor: execution.DeliveryExecutor = capture.mock.results[0]?.value
    const finish: execution.FinishChanges = changes.mock.results[0]?.value
    return {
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
