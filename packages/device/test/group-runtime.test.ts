import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { GroupPeer } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { createGroupRuntime } from '../src/group-runtime.js'
import { createLocalLogHub } from '../src/local-log-hub.js'

for (const stage of ['source', 'build'] as const) {
  test(`shutdown during ${stage} drains a late peer even if disposal fails`, async () => {
    const storage = await createMemoryDeviceWorld().open()
    const hub = createLocalLogHub({
      store: (await storage.group(storage.base, 'runtime')).localLog,
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const dispose = vi.fn(async () => {
      throw new Error('dispose failed')
    })
    const drained = vi.fn(async () => {})
    const peer: GroupPeer<Record<string, never>> = {
      protocol: () => {
        throw new Error('No protocols')
      },
      dropAppFrame: async () => {},
      retryAppDelivery: async () => {},
      commit: async () => ({}),
      replay: async () => ({}),
      recover: async () => ({ advanced: false, reenact: [] }),
      resync: async () => {},
      anchorEpoch: () => 0,
      reauthorize: () => {},
      dispose,
      drained,
      reconcileAdoptions: async () => ({ state: 'ready', pending: 0 }),
    }
    const runtime = createGroupRuntime<Record<string, never>>({
      source: async () => {
        if (stage === 'source') {
          entered.resolve()
          await release.promise
        }
        return { hub, logSource: 'loopback:runtime' }
      },
      build: async () => {
        entered.resolve()
        await release.promise
        return peer
      },
    })
    const starting = expect(runtime.start()).rejects.toThrow('disposed')
    await entered.promise
    const stopping = runtime.stop()
    const stopped =
      stage === 'build'
        ? expect(stopping).rejects.toThrow('shutdown failed')
        : expect(stopping).resolves.toBeUndefined()
    release.resolve()
    await starting
    await stopped
    expect(dispose).toHaveBeenCalledTimes(stage === 'build' ? 1 : 0)
    expect(drained).toHaveBeenCalledTimes(stage === 'build' ? 1 : 0)
    await expect(runtime.run(async () => {})).rejects.toThrow('disposed')
  })
}
