import { expect, test, vi } from 'vitest'

import { decodeFrame } from '../src/frame.js'
import { createHubTunnelTransport } from '../src/transport.js'
import { FakeHub } from './fixtures/fake-hub.js'

const options = {
  localDID: 'server',
  sessionID: 's',
  sendTopicID: 'out',
  receiveTopicID: 'in',
  reconnectTimeoutMs: 100,
}
const message = { header: {}, payload: { typ: 'result', rid: 'r' } }

test.each([false, true])('failed publish closes both ends (delivered=%s)', async (delivered) => {
  const hub = new FakeHub()
  const publish = hub.publish.bind(hub)
  const started = Promise.withResolvers<void>()
  const confirmation = Promise.withResolvers<never>()
  const attempts: Array<string> = []
  vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
    const { kind } = decodeFrame(params.payload)
    attempts.push(kind)
    if (kind === 'message') {
      if (delivered) await publish(params)
      started.resolve()
      return confirmation.promise
    }
    if (attempts.length === 2) throw new Error('offline')
    return publish(params)
  })
  const peer = createHubTunnelTransport({
    ...options,
    hub,
    localDID: 'client',
    sendTopicID: 'in',
    receiveTopicID: 'out',
  })
  const server = createHubTunnelTransport({ ...options, hub })
  const writing = server.write(message)
  await started.promise
  if (delivered) expect((await peer.read()).value).toEqual(message)
  confirmation.reject('TransportDisposed')
  await expect(writing).rejects.toBe('TransportDisposed')
  expect(hub.subscriberCount('server')).toBe(0)
  await expect(server.read()).rejects.toMatchObject({ cause: 'TransportDisposed', name: 'Error' })
  hub.simulateConnected()
  hub.simulateConnected()
  expect((await peer.read()).done).toBe(true)
  await server.dispose().catch(() => {})
  await peer.dispose()
  expect(attempts).toEqual(['message', 'session-end', 'session-end'])
})

test.each(['dispose', 'abort', 'expire'])('bounded end notification on %s', async (mode) => {
  vi.useFakeTimers()
  try {
    const hub = new FakeHub()
    const publish = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('offline'))
    const controller = new AbortController()
    const transport = createHubTunnelTransport({ ...options, hub, signal: controller.signal })
    if (mode === 'abort') controller.abort()
    await transport.dispose().catch(() => {})
    await vi.advanceTimersByTimeAsync(mode === 'expire' ? 100 : 0)
    hub.simulateConnected()
    hub.simulateConnected()
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).toHaveBeenCalledTimes(mode === 'expire' ? 1 : 2)
    expect(hub.events.listenerCount('status')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

test('encoding failure closes the reader with the original cause', async () => {
  const hub = new FakeHub()
  const server = createHubTunnelTransport({ ...options, hub })
  const cause = new Error('cannot encode')
  const write = server.write({
    toJSON() {
      throw cause
    },
  })
  await expect(write).rejects.toBe(cause)
  await expect(server.read()).rejects.toMatchObject({ cause })
  expect(hub.subscriberCount('server')).toBe(0)
  await server.dispose().catch(() => {})
})

test('recovery during successful end publish does not duplicate the notification', async () => {
  const hub = new FakeHub()
  const confirmation = Promise.withResolvers<{ sequenceID: string }>()
  const publish = vi.spyOn(hub, 'publish').mockReturnValue(confirmation.promise)
  const server = createHubTunnelTransport({ ...options, hub })
  await server.dispose()
  hub.simulateConnected()
  confirmation.resolve({ sequenceID: '1' })
  await confirmation.promise
  expect(hub.events.listenerCount('status')).toBe(0)
  expect(publish).toHaveBeenCalledTimes(1)
})

test.each([99, 100])('early reconnect with end rejection at %i ms', async (elapsed) => {
  vi.useFakeTimers()
  try {
    const hub = new FakeHub()
    const held = Promise.withResolvers<never>()
    const publish = vi
      .spyOn(hub, 'publish')
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue({ sequenceID: '2' })
    await createHubTunnelTransport({ ...options, hub }).dispose()
    hub.simulateConnected()
    await vi.advanceTimersByTimeAsync(elapsed)
    const expired = elapsed >= options.reconnectTimeoutMs
    expect(publish).toHaveBeenCalledTimes(1)
    expect(hub.events.listenerCount('status')).toBe(expired ? 0 : 1)
    expect(vi.getTimerCount()).toBe(expired ? 0 : 1)
    held.reject(new Error('offline'))
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).toHaveBeenCalledTimes(expired ? 1 : 2)
    hub.simulateConnected()
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).toHaveBeenCalledTimes(expired ? 1 : 2)
    expect(hub.events.listenerCount('status')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
