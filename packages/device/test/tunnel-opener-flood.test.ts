import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { openTunnelAttempt } from '../src/tunnel-opener.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { listenForTunnels } from './fixtures/tunnel-listener.js'
import { createTunnelWorld } from './fixtures/tunnel-world.js'
import { turns, until, useFakeClock } from './fixtures/turns.js'

const reading = vi.hoisted(() => ({ calls: 0, gate: Promise.withResolvers<void>() }))
vi.mock('@kumiai/mls', async (importOriginal) => {
  const original = await importOriginal<typeof import('@kumiai/mls')>()
  return {
    ...original,
    openTunnel: async (params: Parameters<typeof original.openTunnel>[0]) => {
      const opening = await original.openTunnel(params)
      return {
        ...opening,
        readAnswer: async (message: Uint8Array) => {
          reading.calls++
          await reading.gate.promise
          return opening.readAnswer(message)
        },
      }
    },
  }
})

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
})

test('at most 8 answers wait while one is read, and a later one still counts', async () => {
  const world = await createTunnelWorld({})
  const bob = world.at(1)
  const listener = await listenForTunnels(world, 1)
  const attempt = openTunnelAttempt({
    context: world.at(0).context,
    memberDID: bob.did,
    protocol: TUNNEL_PROTOCOL,
    caughtUp: Promise.resolve(),
  })
  await until(() => listener.received.length === 1)
  const [received] = listener.received
  if (received == null) throw new Error('Missing request')
  world.hub.route = () => []
  const { answer } = await received.accept()
  world.hub.route = (message) => [message]
  const send = (payload: Uint8Array) => listener.send(received.request.answerTopicID, payload)
  for (let index = 0; index < 200; index++) await send(new Uint8Array(64).fill(index))
  await send(answer)
  await turns(20)
  expect(reading.calls).toBe(1)
  reading.gate.resolve()
  await turns(20)
  expect(reading.calls).toBe(9)
  await send(answer)
  await (await attempt.transport).dispose()
  await attempt.finished
  await listener.close()
  await turns(3)
  expect(world.hub.held()).toBe(0)
})
