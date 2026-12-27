import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'

const topicID = 'topic:unanswered'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function fixture() {
  const hub = new FakeHub()
  const subscribe = hub.subscribe.bind(hub)
  const answers: Array<() => void> = []
  vi.spyOn(hub, 'subscribe').mockImplementation(async (params) => {
    await new Promise<void>((resolve) => answers.push(resolve))
    await subscribe(params)
  })
  const fetchTopic = vi.spyOn(hub, 'fetchTopic')
  const mux = createHubMux({ hub, localDID: 'bob', answerTimeoutMs: 10 })
  mux.start()
  return { mux, answers, fetchTopic, open: () => mux.onInbound({ topicID, listener: () => {} }) }
}

for (const waitsForProof of [false, true]) {
  test(`a read settles when its unanswered subscription is released (waits for a proof: ${waitsForProof})`, async () => {
    const f = fixture()
    const settled = vi.fn()
    const close = f.open()
    void f.mux.fetchTopic({ topicID, waitsForProof }).then(settled, settled)
    await vi.advanceTimersByTimeAsync(5)
    expect(settled).not.toHaveBeenCalled()
    close()
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    await f.mux.dispose()
  })

  test(`a read waits for the subscription that replaces its own (waits for a proof: ${waitsForProof})`, async () => {
    const f = fixture()
    const close = f.open()
    const settled = vi.fn()
    const read = f.mux.fetchTopic({ topicID, waitsForProof })
    void read.then(settled, settled)
    close()
    f.open()
    await vi.advanceTimersByTimeAsync(5)
    expect(settled).not.toHaveBeenCalled()
    expect(f.fetchTopic).not.toHaveBeenCalled()
    f.answers[1]?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(settled).toHaveBeenCalledOnce()
    await expect(read).resolves.toMatchObject({ messages: [] })
    await f.mux.dispose()
  })
}

test('a read stops waiting for an unanswered subscription when the mux is disposed', async () => {
  const f = fixture()
  f.open()
  const read = expect(f.mux.fetchTopic({ topicID })).rejects.toMatchObject({
    name: 'PeerDisposedError',
  })
  await f.mux.dispose()
  await read
  expect(vi.getTimerCount()).toBe(0)
})
