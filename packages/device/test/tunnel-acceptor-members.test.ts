import { toB64 } from '@sozai/codec'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { DeviceProtocols } from '../src/device-types.js'
import type { TunnelAcceptParams } from '../src/tunnel-types.js'
import { createServedTunnels, setupTunnelHost } from './fixtures/tunnel-host.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { pass, turns, until, useFakeClock } from './fixtures/turns.js'

const members = vi.hoisted(() => ({ realDID: '' }))
vi.mock('@kumiai/mls', async (importOriginal) => {
  const original = await importOriginal<typeof import('@kumiai/mls')>()
  return {
    ...original,
    checkTunnelPeer: async () => 'current' as const,
    readTunnelOpen: async (params: Parameters<typeof original.readTunnelOpen>[0]) => {
      const request = await original.readTunnelOpen({ ...params, senderDID: members.realDID })
      return { ...request, peer: { ...request.peer, did: params.senderDID } }
    },
  }
})

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
})

test('fifty members that open at once all get through while accept takes a second', async () => {
  const { served, serve } = createServedTunnels()
  const accept = vi.fn(
    (_params: TunnelAcceptParams<DeviceProtocols>) =>
      new Promise<boolean>((resolve) => setTimeout(resolve, 1000, true)),
  )
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  members.realDID = f.world.at(1).did
  const [incoming] = f.world.hub.topics(f.did)
  const dids = new Map<string, string>()
  let isArriving = false
  f.world.hub.route = (message) => {
    if (message.topicID !== incoming) return [message]
    const key = toB64(message.payload)
    const senderDID = dids.get(key) ?? `did:example:member${dids.size}`
    dids.set(key, senderDID)
    return isArriving ? [{ ...message, senderDID }] : []
  }
  const knocks: Array<Awaited<ReturnType<typeof f.knock>>> = []
  for (let index = 0; index < 50; index++) knocks.push(await f.knock(1))
  isArriving = true
  const unanswered = () => knocks.filter((knock) => knock.answers.length === 0)
  for (let second = 0; second < 10; second++) {
    if (second % 2 === 0) await Promise.all(unanswered().map((knock) => knock.send()))
    await turns(100)
    await pass(1000)
  }
  expect(unanswered()).toEqual([])
  await Promise.all(knocks.map((knock) => knock.connect()))
  await until(() => served.length === 50)
  expect(new Set(served.map(({ memberDID }) => memberDID)).size).toBe(50)
  expect(accept).toHaveBeenCalledTimes(50)
  await f.stop()
}, 60_000)
