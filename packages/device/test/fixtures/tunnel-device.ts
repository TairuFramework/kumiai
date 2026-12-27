import type { TransportType } from '@enkaku/transport'
import { createRuntime } from '@sozai/runtime'
import { vi } from 'vitest'

import { createTunnelTopicOpener, type TunnelContext } from '../../src/tunnel-context.js'
import { createDeviceTunnelSlots } from '../../src/tunnel-limits.js'
import { openTunnelAttempt } from '../../src/tunnel-opener.js'
import type { TunnelDefinitions, TunnelServer } from '../../src/tunnel-types.js'
import {
  active,
  addMember,
  hubURL,
  type Protocols,
  type Setup,
  type SetupParams,
  setup,
} from './hub.js'
import { TUNNEL_PROTOCOL } from './tunnel-keys.js'
import { listenForTunnels } from './tunnel-listener.js'

export type TunnelDevice = Awaited<ReturnType<typeof startTunnelDevice>>
type Handle = Awaited<ReturnType<typeof addMember>>['handle']
type Served = { transport: TransportType<unknown, unknown>; dispose: () => Promise<void> }

export const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'done',
    (error: unknown) => error,
  )

function joinTunnels(f: Setup, did: string, handle: Handle) {
  const lease = f.hub.lease(hubURL)
  const topics = createTunnelTopicOpener({ hub: () => lease, localDID: did })
  const context: TunnelContext = {
    localDID: did,
    runtime: createRuntime(),
    slots: createDeviceTunnelSlots({ now: () => performance.now() }),
    hub: () => lease,
    isConnected: () => true,
    groupEpoch: () => Number(handle.epoch),
    readHandle: (fn) => fn(handle.clone()),
    openTopic: topics.open,
  }
  const attempts: Array<ReturnType<typeof openTunnelAttempt>> = []
  return {
    did,
    listen: () => listenForTunnels({ at: () => ({ did, context, handle: () => handle }) }, 0),
    open: (memberDID: string) => {
      const attempt = openTunnelAttempt({
        context,
        memberDID,
        protocol: TUNNEL_PROTOCOL,
        caughtUp: Promise.resolve(),
      })
      attempts.push(attempt)
      void attempt.transport.catch(() => {})
      return attempt
    },
    leave: async () => {
      for (const attempt of attempts) attempt.end({ error: new Error('left'), notify: false })
      await Promise.all(attempts.map((attempt) => attempt.finished))
      await topics.released()
      await lease.dispose()
    },
  }
}

export async function startTunnelDevice(
  definition: Partial<TunnelDefinitions<Protocols>[string]> = {},
  options: Pick<SetupParams, 'storage' | 'hooks' | 'servicesFor' | 'tunnels'> = {},
) {
  const served: Array<Served> = []
  const stopping = { wait: async (): Promise<void> => {} }
  const serve = vi.fn(
    ({ transport }: { transport: TransportType<unknown, unknown> }): TunnelServer => {
      const dispose = vi.fn(() => stopping.wait())
      served.push({ transport, dispose })
      return { dispose }
    },
  )
  const f = await setup({
    ...options,
    tunnels: { ...options.tunnels, [TUNNEL_PROTOCOL]: { serve, ...definition } },
  })
  const { device } = await f.open()
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await active(group)
  const { member, handle } = await addMember({ group, identity: f.identity })
  await active(group)
  const other = joinTunnels(f, member.id, handle)
  return { f, device, group, served, serve, stopping, other }
}
