import { createMemorySourceWireAuthority } from '@kumiai/rpc-conformance'
import { afterEach, expect, test, vi } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'
import { FakeHub } from './fixtures/fake-hub.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test('subscription retry refuses a source revoked during its backoff', async () => {
  vi.useFakeTimers()
  const source = createMemorySourceWireAuthority({ groupID: 'retry-source', incarnation: 1 })
  const hub = new FakeHub()
  const subscribe = vi.spyOn(hub, 'subscribe').mockRejectedValue(new Error('Hub unavailable'))
  const mux = createHubMux({
    hub,
    sourceWire: source.gate,
    localDID: 'local',
    subscribeRetryDelaysMs: [100],
    onSubscribeFailed: () => {},
  })
  try {
    mux.retainTopic('topic')
    await vi.advanceTimersByTimeAsync(0)
    expect(subscribe, 'live source reaches the hub before backoff').toHaveBeenCalledTimes(1)
    source.revoke(new Error('Source closed'))
    subscribe.mockClear()
    await vi.advanceTimersByTimeAsync(100)
    expect(subscribe, 'backoff cannot renew source authority').not.toHaveBeenCalled()
  } finally {
    await mux.dispose()
  }
})
