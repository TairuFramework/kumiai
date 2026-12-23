import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { GroupPeer } from '@kumiai/rpc'
import { getLogger } from '@sozai/log'
import { expect, test, vi } from 'vitest'

import { createGroupRuntime } from '../src/group-runtime.js'
import { createLocalLogHub } from '../src/local-log-hub.js'
import type { GroupTunnels } from '../src/tunnels.js'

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
      leaveLog: async () => {
        throw new Error('The log is open')
      },
      resync: async () => {},
      anchorEpoch: () => 0,
      reauthorize: () => {},
      dispose,
      drained,
      isActivated: () => true,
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

test('messages use a built peer while replay is blocked and commits await settlement', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'replay')).localLog })
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const peer: GroupPeer<Record<string, never>> = {
    protocol: () => {
      throw new Error('No protocols')
    },
    dropAppFrame: async () => {},
    retryAppDelivery: async () => {},
    commit: async () => ({}),
    replay: async () => {
      entered.resolve()
      await release.promise
      return {}
    },
    recover: async () => ({ advanced: false, reenact: [] }),
    leaveLog: async () => {
      throw new Error('The log is open')
    },
    resync: async () => {},
    anchorEpoch: () => 0,
    reauthorize: () => {},
    dispose: async () => {},
    drained: async () => {},
    isActivated: () => true,
    reconcileAdoptions: async () => ({ state: 'ready', pending: 0 }),
  }
  const runtime = createGroupRuntime({
    source: async () => ({ hub, logSource: 'loopback:replay' }),
    build: async () => peer,
  })
  const start = runtime.start()
  await entered.promise
  expect(await runtime.run(async () => 'message')).toBe('message')
  let committed = false
  const commit = runtime.commit(async () => {
    committed = true
  })
  await Promise.resolve()
  expect(committed).toBe(false)
  release.resolve()
  await start
  await commit
  expect(committed).toBe(true)
  await runtime.stop()
})

test('a commit waiting on a failed replay is released by its retry', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'retry')).localLog })
  let attempts = 0
  const logger = getLogger('runtime-retry')
  const warnings = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  const peer: GroupPeer<Record<string, never>> = {
    protocol: () => {
      throw new Error('No protocols')
    },
    dropAppFrame: async () => {},
    retryAppDelivery: async () => {},
    commit: async () => ({}),
    replay: async () => {
      if (++attempts <= 2) throw new Error('network')
      if (attempts === 3) throw new Error('another network error')
      return {}
    },
    recover: async () => ({ advanced: false, reenact: [] }),
    leaveLog: async () => {
      throw new Error('The log is open')
    },
    resync: async () => {},
    anchorEpoch: () => 0,
    reauthorize: () => {},
    dispose: async () => {},
    drained: async () => {},
    isActivated: () => true,
    reconcileAdoptions: async () => ({ state: 'ready', pending: 0 }),
  }
  const runtime = createGroupRuntime({
    source: async () => ({ hub, logSource: 'loopback:retry' }),
    build: async () => peer,
    logger,
    retry: () => true,
  })
  await runtime.start()
  const commit = runtime.commit(async () => 'committed')
  expect(await commit).toBe('committed')
  expect(attempts).toBe(4)
  expect(warnings).toHaveBeenCalledTimes(2)
  attempts = 0
  runtime.reconcile()
  expect(await runtime.commit(async () => 'committed again')).toBe('committed again')
  expect(warnings).toHaveBeenCalledTimes(4)
  warnings.mockRestore()
  await runtime.stop()
}, 30_000)

test('commit settlement has a deadline without cancelling replay', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'deadline')).localLog })
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const runtime = createGroupRuntime<Record<string, never>>({
    hubURL: 'https://offline.invalid',
    source: async () => ({ hub, logSource: 'loopback:deadline' }),
    build: async () => ({
      protocol: () => {
        throw new Error('No protocols')
      },
      dropAppFrame: async () => {},
      retryAppDelivery: async () => {},
      commit: async () => ({}),
      replay: async () => {
        entered.resolve()
        await release.promise
        return {}
      },
      recover: async () => ({ advanced: false, reenact: [] }),
      leaveLog: async () => {
        throw new Error('The log is open')
      },
      resync: async () => {},
      anchorEpoch: () => 0,
      reauthorize: () => {},
      dispose: async () => {},
      drained: async () => {},
      isActivated: () => true,
      reconcileAdoptions: async () => ({ state: 'ready', pending: 0 }),
    }),
  })
  const starting = runtime.start()
  await entered.promise
  vi.useFakeTimers()
  try {
    const result = expect(runtime.commit(async () => 'done')).rejects.toMatchObject({
      name: 'HubUnavailableError',
    })
    await vi.advanceTimersByTimeAsync(30_001)
    await result
    release.resolve()
    await starting
    expect(await runtime.commit(async () => 'done')).toBe('done')
  } finally {
    release.resolve()
    vi.useRealTimers()
    await runtime.stop()
  }
}, 30_000)

for (const operation of ['commit', 'dispatch', 'rejoin'] as const) {
  test(`shutdown releases ${operation} while the hub cannot answer within five seconds`, async () => {
    const storage = await createMemoryDeviceWorld().open()
    const hub = createLocalLogHub({
      store: (await storage.group(storage.base, operation)).localLog,
    })
    const pending = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const runtime = createGroupRuntime<Record<string, never>>({
      hubURL: 'https://offline.invalid',
      source: async () => ({ hub, logSource: `loopback:${operation}` }),
      build: async () => ({
        protocol: () => {
          throw new Error('No protocols')
        },
        dropAppFrame: async () => {},
        retryAppDelivery: async () => {},
        commit: async () => ({}),
        replay: async () => {
          if (operation === 'rejoin') {
            entered.resolve()
            await pending.promise
          }
          return {}
        },
        recover: async () => ({ advanced: false, reenact: [] }),
        leaveLog: async () => {
          throw new Error('The log is open')
        },
        resync: async () => {},
        anchorEpoch: () => 0,
        reauthorize: () => {},
        dispose: async () => {
          pending.resolve()
        },
        drained: async () => {},
        isActivated: () => true,
        reconcileAdoptions: async () => ({ state: 'ready', pending: 0 }),
      }),
    })
    const started = runtime.start().catch(() => {})
    const action = async () => {
      entered.resolve()
      await pending.promise
    }
    const running =
      operation === 'rejoin'
        ? started
        : operation === 'commit'
          ? runtime.commit(action)
          : runtime.run(action)
    const result = running.catch(() => {})
    await entered.promise
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        runtime.stop(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Shutdown exceeded five seconds')), 5_000)
        }),
      ])
      await result
      await started
    } finally {
      clearTimeout(timer)
      pending.resolve()
      await runtime.stop()
    }
  }, 30_000)
}

async function runtimeWithTunnels() {
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'tunnels')).localLog })
  const order: Array<string> = []
  const closed = Promise.withResolvers<void>()
  const drained = Promise.withResolvers<void>()
  const warn = vi.fn()
  const logger = getLogger(['runtime-tunnels'])
  vi.spyOn(logger, 'warn').mockImplementation(warn)
  const runtime = createGroupRuntime<Record<string, never>>({
    logger,
    source: async () => ({ hub, logSource: 'loopback:tunnels' }),
    build: async () => {
      order.push('build')
      return {
        protocol: () => {
          throw new Error('No protocols')
        },
        dropAppFrame: async () => {},
        retryAppDelivery: async () => {},
        commit: async () => ({}),
        replay: async () => ({}),
        recover: async () => ({ advanced: false, reenact: [] }),
        leaveLog: async () => {
          throw new Error('The log is open')
        },
        resync: async () => {},
        anchorEpoch: () => 0,
        reauthorize: () => {},
        dispose: async () => {
          order.push('peer')
        },
        drained: async () => {},
        isActivated: () => true,
        reconcileAdoptions: async () => ({ state: 'ready' as const, pending: 0 }),
      }
    },
    stopped: async () => {
      order.push('stopped')
    },
  })
  const unused = () => {
    throw new Error('Unexpected call')
  }
  const tunnels: GroupTunnels = {
    attach: (attached) => {
      expect(attached).toBe(hub)
      order.push('attach')
    },
    settled: unused,
    moving: unused,
    epochChanged: unused,
    displaced: unused,
    refresh: unused,
    open: unused,
    close: vi.fn(async () => {
      order.push('close')
      await closed.promise
    }),
    drained: async () => {
      await closed.promise
      order.push('drained')
      await drained.promise
    },
  }
  runtime.tunnels = tunnels
  return { runtime, tunnels, order, closed, drained, warn }
}

test('tunnels close first and the hub is kept until they are drained', async () => {
  const f = await runtimeWithTunnels()
  await f.runtime.start()
  expect(f.order).toEqual(['build', 'attach'])
  const error = new Error('stopped')
  const stopping = f.runtime.stop(error)
  expect(f.tunnels.close).toHaveBeenCalledExactlyOnceWith(error)
  await vi.waitFor(() => expect(f.order).toEqual(['build', 'attach', 'close', 'peer']))
  f.closed.resolve()
  await vi.waitFor(() => expect(f.order.at(-1)).toBe('drained'))
  f.drained.resolve()
  await stopping
  expect(f.order).toEqual(['build', 'attach', 'close', 'peer', 'drained', 'stopped'])
})

test('a stop that waits for tunnels says so after 5 s', async () => {
  vi.useFakeTimers()
  try {
    const f = await runtimeWithTunnels()
    await f.runtime.start()
    const stopping = f.runtime.stop()
    await vi.advanceTimersByTimeAsync(4999)
    const waits = () =>
      f.warn.mock.calls.filter(([message]) => message === 'Group shutdown waits for tunnels')
    expect(waits()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(waits()).toHaveLength(1)
    f.closed.resolve()
    f.drained.resolve()
    await stopping
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
