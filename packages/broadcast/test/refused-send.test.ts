import { expect, test, vi } from 'vitest'

import type { BroadcastBus } from '../src/bus.js'
import { BroadcastClient } from '../src/client.js'
import { createBroadcastResponder } from '../src/responder.js'
import { createBroadcastTransport, decodeFrame, encodeFrame } from '../src/transport.js'

const refusal = new Error('Sending is refused')

test.each(['publish', 'wrap'] as const)(
  'a send refused by %s rejects and later sends still go out',
  async (stage) => {
    const publish = vi.fn<BroadcastBus['publish']>()
    const wrap = vi.fn((bytes: Uint8Array) => bytes)
    const refusing = stage === 'publish' ? publish : wrap
    refusing.mockImplementationOnce(() => {
      throw refusal
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({
        topicID: 'group-topic',
        bus: { publish, subscribe: () => () => {} },
        wrap,
      }),
    })
    const refused = client.dispatch({ prc: 'chat/first' })
    const queued = client.dispatch({ prc: 'chat/second' })
    await expect(refused).rejects.toBe(refusal)
    await queued
    await client.dispatch({ prc: 'chat/third' })
    expect(
      publish.mock.calls.slice(-2).map(([{ payload }]) => decodeFrame(payload).payload.prc),
    ).toEqual(['chat/second', 'chat/third'])
    await client.dispose()
    await expect(client.dispatch({ prc: 'chat/late' })).rejects.toThrow()
  },
)

test('a responder answers later requests after one refused reply', async () => {
  let deliver: (payload: Uint8Array) => void = () => {}
  const publish = vi.fn<BroadcastBus['publish']>(() => {})
  publish.mockRejectedValueOnce(refusal)
  const responder = createBroadcastResponder({
    from: 'did:test:bob',
    requestHandlers: { 'chat/double': () => ({ doubled: true }) },
    transport: createBroadcastTransport({
      topicID: 'group-topic',
      bus: {
        publish,
        subscribe: ({ onMessage }) => {
          deliver = onMessage
          return () => {}
        },
      },
    }),
  })
  const request = (rid: string) =>
    deliver(
      encodeFrame({
        payload: { typ: 'ctrl', prc: 'chat/double', data: { kind: 'req', rid, prm: {} } },
      }),
    )
  request('first')
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1))
  request('second')
  await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(2))
  await responder.dispose()
})
