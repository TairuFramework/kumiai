import { getScheduler } from '@sozai/runtime'
import { expect, vi } from 'vitest'

import type { DeviceProtocols } from '../../src/device-types.js'
import type { TunnelDefinitions } from '../../src/tunnel-types.js'
import { createGroupTunnels, type GroupTunnels } from '../../src/tunnels.js'
import { createServedTunnels, HOST_GROUP } from './tunnel-host.js'
import { TUNNEL_PROTOCOL } from './tunnel-keys.js'
import { createTunnelWorld } from './tunnel-world.js'
import { turns, until } from './turns.js'

export type TunnelNode = GroupTunnels & { state: { isMoving: boolean; refusal?: unknown } }
export type TunnelManagersParams = {
  size?: number
  hasHub?: boolean
  start?: boolean
  host?: TunnelDefinitions<DeviceProtocols>
  member?: TunnelDefinitions<DeviceProtocols>
}

export async function setupTunnelManagers({
  size,
  hasHub = true,
  start = true,
  host,
  member = { [TUNNEL_PROTOCOL]: {} },
}: TunnelManagersParams = {}) {
  const warn = vi.fn()
  const { getLogger } = await import('@sozai/log')
  const logger = getLogger(['tunnels', crypto.randomUUID()])
  vi.spyOn(logger, 'warn').mockImplementation(warn)
  const world = await createTunnelWorld({ size, logger })
  const { served, serve } = createServedTunnels()
  const nodes = Array.from({ length: (size ?? 1) + 1 }, (_, index): TunnelNode => {
    const { context, link, listeners, slots, did } = world.at(index)
    const state: TunnelNode['state'] = { isMoving: false }
    const tunnels = createGroupTunnels({
      groupID: 'tunnels',
      localDID: did,
      hasHub,
      slots,
      logger,
      runtime: context.runtime,
      scheduler: getScheduler(context.runtime),
      definitions: index === 0 ? (host ?? { [TUNNEL_PROTOCOL]: { serve } }) : member,
      group: () => HOST_GROUP,
      groupEpoch: context.groupEpoch,
      readHandle: context.readHandle,
      isMoving: () => state.isMoving,
      refusal: () => state.refusal,
    })
    listeners.add(tunnels)
    if (start) {
      tunnels.attach(link)
      tunnels.settled()
    }
    return { ...tunnels, state }
  })
  const node = (index: number) => {
    const found = nodes[index]
    if (found == null) throw new Error('Missing manager')
    return found
  }
  const listening = async (count = 1) =>
    until(() => world.hub.topics(world.at(0).did).length === count)
  if (start && hasHub && host == null) await listening()
  return {
    world,
    node,
    served,
    warn: warn as (...args: Array<unknown>) => unknown,
    listening,
    open: (index = 1, signal?: AbortSignal) =>
      node(index).open({ protocol: TUNNEL_PROTOCOL, memberDID: world.at(0).did, signal }),
    stop: async (error: Error = new Error('stopped')) => {
      await Promise.all(nodes.map((manager) => manager.close(error)))
      await Promise.all(nodes.map((manager) => manager.drained()))
      await turns(3)
      expect(world.hub.held()).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  }
}
