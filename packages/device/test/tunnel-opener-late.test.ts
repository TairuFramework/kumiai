import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { openTunnelAttempt } from '../src/tunnel-opener.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { listenForTunnels } from './fixtures/tunnel-listener.js'
import { createTunnelWorld } from './fixtures/tunnel-world.js'
import { pass, turns, until, useFakeClock } from './fixtures/turns.js'

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
})

test('an opening that the hub confirms after a restart does not end the later session', async () => {
  const world = await createTunnelWorld({})
  const [alice, bob] = [world.at(0), world.at(1)]
  const listener = await listenForTunnels(world, 1)
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const renewed = Promise.withResolvers<void>()
  let started = 0
  world.hub.beforePublish = async ({ senderDID }) => {
    if (senderDID === alice.did && ++started === 2) await renewed.promise
  }
  let published = 0
  world.hub.afterPublish = async ({ senderDID }) => {
    if (senderDID === alice.did) await gates[published++]?.promise
  }
  const attempt = openTunnelAttempt({
    context: alice.context,
    memberDID: bob.did,
    protocol: TUNNEL_PROTOCOL,
    caughtUp: Promise.resolve(),
  })
  alice.listeners.add(attempt)
  await until(() => listener.received.length === 1)
  await world.commit()
  await listener.renew()
  renewed.resolve()
  await until(() => listener.received.length === 2)
  const accepted = await listener.received[1]?.accept()
  const transport = await attempt.transport
  gates[1]?.resolve()
  await turns(10)
  await transport.write('ready')
  expect((await accepted?.session.transport.read())?.value).toBe('ready')
  await accepted?.session.transport.write('answer')
  expect((await transport.read()).value).toBe('answer')
  gates[0]?.resolve()
  await pass(10_000)
  await transport.write('still here')
  expect((await accepted?.session.transport.read())?.value).toBe('still here')
  await transport.dispose()
  await attempt.finished
  await listener.close()
  await turns(3)
  expect(world.hub.held()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})
