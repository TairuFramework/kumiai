import { decodeMessage } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { createHTTPHubClient } from '@kumiai/hub-client'
import { expect, test } from 'vitest'

import { discoverHubSource } from '../src/hub-source.js'

async function fixture(verifyReply = true) {
  const server = randomIdentity()
  const client = await createHTTPHubClient({
    identity: randomIdentity(),
    serverID: server.id,
    verifyReply,
    fetch: async (_input, init) => {
      const message = decodeMessage<{ payload: { rid: string; jti: string } }>(
        JSON.parse(String(init?.body)),
      )
      return Response.json(
        await server.signToken({
          payload: {
            typ: 'result',
            rid: message.payload.rid,
            req: message.payload.jti,
            val: { storeID: 'store' },
          },
        }),
      )
    },
  })('https://hub.example/rpc')
  return client
}

test('authenticated discovery returns the canonical log source and disposes its client', async () => {
  const client = await fixture()
  expect(
    await discoverHubSource({ hubURL: 'https://hub.example', connect: async () => client }),
  ).toEqual({ hubURL: 'https://hub.example/', hubStoreID: 'store', logSource: 'hub:store' })
  expect(client.signal.aborted).toBe(true)
})

test('unauthenticated discovery is refused and disposes its client', async () => {
  const client = await fixture(false)
  await expect(
    discoverHubSource({ hubURL: 'https://hub.example', connect: async () => client }),
  ).rejects.toThrow('Authenticated')
  expect(client.signal.aborted).toBe(true)
})

test('a connection arriving after abort is disposed', async () => {
  const client = await fixture()
  const controller = new AbortController()
  const delayed = Promise.withResolvers<typeof client>()
  const started = Promise.withResolvers<void>()
  const discovery = discoverHubSource({
    hubURL: 'https://hub.example',
    signal: controller.signal,
    connect: async () => {
      started.resolve()
      return delayed.promise
    },
  })
  await started.promise
  controller.abort(new Error('stopped'))
  await expect(discovery).rejects.toThrow('stopped')
  delayed.resolve(client)
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  expect(client.signal.aborted).toBe(true)
})
