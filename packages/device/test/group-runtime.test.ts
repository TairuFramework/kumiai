import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HubClientErrors } from '@kumiai/hub-client'
import { type GroupPeer, PeerErrors } from '@kumiai/rpc'
import { getErrorDetails } from '@sozai/error'
import { getLogger } from '@sozai/log'
import { createRuntime, getScheduler } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { DeviceErrors } from '../src/error-registry.js'
import { createGroupRuntime } from '../src/group-runtime.js'
import { groupHealth } from '../src/health.js'
import { createLocalLogHub } from '../src/local-log-hub.js'
import { isRetryableSettlementError } from '../src/settlement-retry.js'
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
      throw new AggregateError([new Error('epoch failed'), new Error('mux failed')])
    })
    const drained = vi.fn(async () => {})
    const peer: GroupPeer<Record<string, never>> = {
      protocol: () => {
        throw new Error('No protocols')
      },
      dropAppFrame: async () => {},
      retryAppDelivery: async () => {},
      commit: async () => ({}),
      catchUpCommits: async () => 'current',
      replay: async () => ({}),
      releaseReenact: async () => {},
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
      scheduler: getScheduler(createRuntime()),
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
        ? expect(stopping).rejects.toMatchObject({
            reason: 'SHUTDOWN_FAILED',
            message: 'Group shutdown failed',
            errors: [
              expect.objectContaining({ message: 'epoch failed' }),
              expect.objectContaining({ message: 'mux failed' }),
            ],
          })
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
    catchUpCommits: async () => 'current',
    replay: async () => {
      entered.resolve()
      await release.promise
      return {}
    },
    releaseReenact: async () => {},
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
    scheduler: getScheduler(createRuntime()),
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
    catchUpCommits: async () => 'current',
    replay: async () => {
      if (++attempts <= 2) throw new Error('network')
      if (attempts === 3) throw new Error('another network error')
      return {}
    },
    releaseReenact: async () => {},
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
    scheduler: getScheduler(createRuntime()),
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
    scheduler: getScheduler(createRuntime()),
    hubURL: 'https://offline.invalid',
    source: async () => ({ hub, logSource: 'loopback:deadline' }),
    build: async () => ({
      protocol: () => {
        throw new Error('No protocols')
      },
      dropAppFrame: async () => {},
      retryAppDelivery: async () => {},
      commit: async () => ({}),
      catchUpCommits: async () => 'current',
      replay: async () => {
        entered.resolve()
        await release.promise
        return {}
      },
      releaseReenact: async () => {},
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
      reason: 'HUB_UNAVAILABLE',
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

test('settlement that keeps reaching the commit deadline is reported until it succeeds', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'stalled')).localLog })
  const logger = getLogger('runtime-stalled')
  const warnings = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  const errors = vi.spyOn(logger, 'error').mockImplementation(() => {})
  const failures: Array<Error> = []
  const passes: Array<Error | undefined> = []
  const runtime = createGroupRuntime<Record<string, never>>({
    scheduler: getScheduler(createRuntime()),
    groupID: 'stalled',
    logger,
    retry: isRetryableSettlementError,
    source: async () => ({ hub, logSource: 'loopback:stalled' }),
    settle: async () => {
      const failure = failures.shift()
      passes.push(failure)
      if (failure != null) throw failure
    },
    build: async () => ({
      protocol: () => {
        throw new Error('No protocols')
      },
      dropAppFrame: async () => {},
      retryAppDelivery: async () => {},
      commit: async () => ({}),
      replay: async () => ({}),
      releaseReenact: async () => {},
      recover: async () => ({ advanced: false, reenact: [] }),
      catchUpCommits: async () => 'current',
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
  const blocked = () => {
    const { running, settled, error } = runtime.status()
    return groupHealth({
      local: true,
      hub: 'none',
      activation: 'active',
      running,
      settled,
      settlementError: error,
      recovery: { recovery: 'idle', refused: false },
    }).blocked
  }
  const deadline = () => PeerErrors.create('COMMIT_DEADLINE')
  const nextPass = async () => {
    const count = passes.length
    const before = Date.now()
    await vi.advanceTimersToNextTimerAsync()
    expect(Date.now() - before).toBeLessThanOrEqual(20_000)
    expect(passes).toHaveLength(count + 1)
    return passes[count]
  }
  const stalled = (cause: unknown) => ({
    reason: 'settlement',
    error: expect.objectContaining({
      reason: 'SETTLEMENT_STALLED',
      category: 'unavailable',
      cause,
    }),
  })
  vi.useFakeTimers()
  try {
    failures.push(deadline(), deadline(), HubClientErrors.create('HUB_UNREACHABLE'))
    failures.push(deadline(), deadline(), deadline(), deadline())
    await runtime.start()
    expect(blocked()).toEqual({ reason: 'settlement', error: passes[0] })
    for (let pass = 0; pass < 4; pass++) {
      const failure = await nextPass()
      expect(blocked()).toEqual({ reason: 'settlement', error: failure })
    }
    expect(errors).not.toHaveBeenCalled()
    const third = await nextPass()
    expect(blocked()).toEqual(stalled(third))
    expect(errors).toHaveBeenCalledExactlyOnceWith('Group settlement is stalled', {
      groupID: 'stalled',
      error: third,
    })
    const fourth = await nextPass()
    expect(blocked()).toEqual(stalled(fourth))
    expect(errors).toHaveBeenCalledOnce()
    await nextPass()
    expect(blocked()).toBeNull()
    expect(await runtime.commit(async () => 'done')).toBe('done')
    failures.push(deadline())
    runtime.reconcile()
    await vi.advanceTimersByTimeAsync(0)
    expect(blocked()).toEqual({ reason: 'settlement', error: passes.at(-1) })
  } finally {
    vi.useRealTimers()
    warnings.mockRestore()
    errors.mockRestore()
    await runtime.stop()
  }
})

for (const operation of ['commit', 'dispatch', 'rejoin'] as const) {
  test(`shutdown releases ${operation} while the hub cannot answer within five seconds`, async () => {
    const storage = await createMemoryDeviceWorld().open()
    const hub = createLocalLogHub({
      store: (await storage.group(storage.base, operation)).localLog,
    })
    const pending = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const runtime = createGroupRuntime<Record<string, never>>({
      scheduler: getScheduler(createRuntime()),
      hubURL: 'https://offline.invalid',
      source: async () => ({ hub, logSource: `loopback:${operation}` }),
      build: async () => ({
        protocol: () => {
          throw new Error('No protocols')
        },
        dropAppFrame: async () => {},
        retryAppDelivery: async () => {},
        commit: async () => ({}),
        catchUpCommits: async () => 'current',
        replay: async () => {
          if (operation === 'rejoin') {
            entered.resolve()
            await pending.promise
          }
          return {}
        },
        releaseReenact: async () => {},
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
    scheduler: getScheduler(createRuntime()),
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
        catchUpCommits: async () => 'current',
        replay: async () => ({}),
        releaseReenact: async () => {},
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

test('a call still waiting for the peer is refused, and only a started call is interrupted', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'waiting')).localLog })
  const release = Promise.withResolvers<void>()
  const refusal = DeviceErrors.create('HUB_CHANGING', {})
  const interrupted = DeviceErrors.create('HUB_CHANGE_INTERRUPTED', {})
  const runtime = createGroupRuntime<Record<string, never>>({
    scheduler: getScheduler(createRuntime()),
    hubURL: 'https://hub.invalid',
    source: async () => {
      await release.promise
      return { hub, logSource: 'loopback:waiting' }
    },
    build: async () => {
      throw new Error('not reached')
    },
  })
  const starting = runtime.start().catch(() => {})
  const call = vi.fn(async () => {})
  const waiting = [runtime.run(call), runtime.commit(call)].map((work) =>
    work.catch((error: unknown) => error),
  )
  const stopping = runtime.stop(interrupted, { refusal })
  release.resolve()
  expect(await Promise.all(waiting)).toEqual([refusal, refusal])
  expect(call).not.toHaveBeenCalled()
  await Promise.all([starting, stopping])
  await expect(runtime.run(call)).rejects.toBe(refusal)
})

test('a group that failed with an unknown outcome refuses new calls as unavailable', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'ended')).localLog })
  const runtime = createGroupRuntime<Record<string, never>>({
    scheduler: getScheduler(createRuntime()),
    source: async () => ({ hub, logSource: 'loopback:ended' }),
    build: async () => {
      throw new Error('not reached')
    },
  })
  const failure = DeviceErrors.create('HUB_RECEIVE_ENDED', {})
  await runtime.stop(failure)
  expect(runtime.status().error).toBe(failure)
  const error = await runtime.run(async () => {}).catch((error: unknown) => error)
  expect(getErrorDetails(error)).toMatchObject({ category: 'unavailable' })
  expect(error).toMatchObject({ cause: failure })
})

test('a settlement retry is work of the given scheduler until the group stops', async () => {
  const scheduler = getScheduler(createRuntime())
  const storage = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await storage.group(storage.base, 'pending')).localLog })
  const runtime = createGroupRuntime<Record<string, never>>({
    scheduler,
    source: async () => ({ hub, logSource: 'loopback:pending' }),
    retry: () => true,
    settle: async () => {
      throw new Error('network')
    },
    build: async () => ({
      protocol: () => {
        throw new Error('No protocols')
      },
      dropAppFrame: async () => {},
      retryAppDelivery: async () => {},
      commit: async () => ({}),
      catchUpCommits: async () => 'current',
      replay: async () => ({}),
      releaseReenact: async () => {},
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
  await runtime.start()
  expect(scheduler.pending()).toMatchObject([{ name: 'group settlement retry', kind: 'alarm' }])
  await runtime.stop()
  expect(scheduler.pending()).toEqual([])
})
