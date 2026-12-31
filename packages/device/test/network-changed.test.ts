import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { HubLikeEvent, ReconnectingDeviceHub } from '@kumiai/hub-client'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { EventEmitter } from '@sozai/event'
import { createRuntime, getScheduler } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { createDevice } from '../src/device.js'
import * as groupPeerModule from '../src/group-peer.js'
import * as connectionsModule from '../src/hub-connections.js'
import { createDeviceHubConnections } from '../src/hub-connections.js'
import { checkHubConnection, createHubRegistry } from '../src/index.js'
import { createLocalLogHub } from '../src/local-log-hub.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

async function fixture(connected = true) {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await randomDeviceIdentity()
  const hubURL = 'https://hub.example/'
  await (await storage.device(storage.base)).hubs.setServerDID({
    hubURL,
    expected: null,
    serverDID: identity.id,
  })
  const info = vi.fn(async () => ({ storeID: 'store' }))
  const hub: ReconnectingDeviceHub = {
    ...createLocalLogHub({ store: (await storage.group(storage.base, 'network')).localLog }),
    info,
    connected,
    reconnect: vi.fn(async () => true),
    retryNow: vi.fn(async () => true),
    pinStoreID: () => {},
    dispose: vi.fn(async () => {}),
  }
  const registry = createHubRegistry({ create: () => hub })
  const params = {
    storage,
    identity,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
    hubs: registry,
  }
  const connections = createDeviceHubConnections(params)
  const first = await connections.acquire({
    user: {},
    hubURL,
    signal: new AbortController().signal,
  })
  cleanup.push(() => connections.dispose())
  return { params, connections, first, hub, info, registry, hubURL }
}

test('a healthy connection keeps calls in flight', async () => {
  const f = await fixture()
  const held = Promise.withResolvers<void>()
  f.hub.publish = vi.fn(async () => {
    await held.promise
    return { sequenceID: 'one' }
  })
  const publish = f.hub.publish({
    senderDID: f.params.identity.id,
    topicID: 'topic',
    payload: new Uint8Array(),
  })
  await f.connections.networkChanged(new AbortController().signal)
  expect(f.hub.reconnect).not.toHaveBeenCalled()
  held.resolve()
  await expect(publish).resolves.toEqual({ sequenceID: 'one' })
  expect(f.hub.publish).toHaveBeenCalledOnce()
})

test('two leases of a disconnected hub share one immediate retry', async () => {
  const f = await fixture(false)
  const other = createDeviceHubConnections(f.params)
  cleanup.push(() => other.dispose())
  const second = await other.acquire({
    user: {},
    hubURL: f.hubURL,
    signal: new AbortController().signal,
  })
  await Promise.all([
    checkHubConnection(f.first, new AbortController().signal),
    checkHubConnection(second, new AbortController().signal),
  ])
  expect(f.hub.retryNow).toHaveBeenCalledOnce()
  expect(f.info).not.toHaveBeenCalled()
})

test('dead open hubs are checked together and replaced after three seconds', async () => {
  const f = await fixture()
  vi.useFakeTimers()
  f.info.mockImplementation(() => new Promise(() => {}))
  const other = { ...f.hub, reconnect: vi.fn(async () => true) }
  const owner = new AbortController()
  const checks = Promise.all([
    checkHubConnection(f.hub, owner.signal),
    checkHubConnection(other, owner.signal),
  ])
  await vi.advanceTimersByTimeAsync(3000)
  await checks
  expect(f.hub.reconnect).toHaveBeenCalledOnce()
  expect(other.reconnect).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

test('devices sharing a registry check and reconnect once when one caller stops', async () => {
  const f = await fixture()
  const second = createDeviceHubConnections(f.params)
  cleanup.push(() => second.dispose())
  await second.acquire({
    user: {},
    hubURL: f.hubURL,
    signal: new AbortController().signal,
  })
  vi.useFakeTimers()
  f.info.mockImplementation(() => new Promise(() => {}))
  const owner = new AbortController()
  const first = f.connections.networkChanged(owner.signal)
  await vi.advanceTimersByTimeAsync(1000)
  const other = second.networkChanged(new AbortController().signal)
  owner.abort()
  await vi.advanceTimersByTimeAsync(2000)
  await Promise.all([first, other])
  expect(f.info).toHaveBeenCalledOnce()
  expect(f.hub.reconnect).toHaveBeenCalledOnce()
})

test('a closed hub is retried without waiting for its answer', async () => {
  const f = await fixture(false)
  f.hub.retryNow = vi.fn(() => new Promise<boolean>(() => {}))
  await f.connections.networkChanged(new AbortController().signal)
  expect(f.hub.retryNow).toHaveBeenCalledOnce()
  expect(f.info).not.toHaveBeenCalled()
})

test('overlapping platform events share one run with one follow-up within five seconds', async () => {
  const f = await fixture()
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const device = await createDevice(f.params)
  cleanup.push(() => device.dispose())
  vi.useFakeTimers()
  f.info.mockImplementation(() => new Promise(() => {}))
  const changed = vi.spyOn(f.connections, 'networkChanged')
  const first = device.networkChanged()
  expect(device.networkChanged()).toBe(first)
  await vi.advanceTimersByTimeAsync(5000)
  await first
  expect(f.info).toHaveBeenCalledTimes(2)
  const owner = changed.mock.calls[1]?.[0]
  expect(owner?.aborted).toBe(false)
  await device.dispose()
  expect(owner?.aborted).toBe(true)
  await device.networkChanged()
  expect(f.info).toHaveBeenCalledTimes(2)
})

test('an event during the follow-up check is checked by a new run', async () => {
  const f = await fixture()
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const device = await createDevice(f.params)
  cleanup.push(() => device.dispose())
  const replies: Array<() => void> = []
  f.info.mockImplementation(
    () => new Promise((resolve) => replies.push(() => resolve({ storeID: 'store' }))),
  )
  const run = device.networkChanged()
  void device.networkChanged()
  await expect.poll(() => replies.length).toBe(1)
  replies[0]?.()
  await expect.poll(() => replies.length).toBe(2)
  void device.networkChanged()
  replies[1]?.()
  await run
  await expect.poll(() => replies.length).toBe(3)
  replies[2]?.()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(replies).toHaveLength(3)
})

test('disposal during a platform event prevents replacement', async () => {
  const f = await fixture()
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const device = await createDevice(f.params)
  vi.useFakeTimers()
  f.info.mockImplementation(() => new Promise(() => {}))
  const check = device.networkChanged()
  await device.dispose()
  await check
  await vi.advanceTimersByTimeAsync(3000)
  expect(f.hub.reconnect).not.toHaveBeenCalled()
})

test('failed groups restart once per event and forgotten groups stay forgotten', async () => {
  const f = await fixture()
  const handlers = vi.fn(() => {
    throw new Error('permanent handler failure')
  })
  const device = await createDevice({ ...f.params, handlers })
  cleanup.push(() => device.dispose())
  await device.createGroup({ groupID: 'failed' })
  await expect.poll(() => device.failedGroups().length).toBe(1)
  const attempts = handlers.mock.calls.length
  await Promise.all([device.networkChanged(), device.retryHubs()])
  await expect.poll(() => handlers.mock.calls.length).toBe(attempts + 1)
  await expect.poll(() => device.failedGroups().length).toBe(1)
  await device.forget('failed')
  await device.networkChanged()
  expect(handlers).toHaveBeenCalledTimes(attempts + 1)
})

test('network events finish when restart storage never answers', async () => {
  const f = await fixture()
  let hold = false
  const held = Promise.withResolvers<void>()
  const device = await createDevice({
    ...f.params,
    handlers: () => {
      throw new Error('failed')
    },
    storage: {
      ...f.params.storage,
      device: async (scope) => {
        if (hold) await held.promise
        return f.params.storage.device(scope)
      },
    },
  })
  cleanup.push(() => device.dispose())
  await device.createGroup()
  await expect.poll(() => device.failedGroups().length).toBe(1)
  hold = true
  try {
    await device.networkChanged()
    const closed = Promise.withResolvers<void>()
    const closing = device.dispose().then(() => closed.resolve())
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        closed.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Disposal held by restart storage')), 500)
        }),
      ])
      await closing
    } finally {
      clearTimeout(timer)
    }
  } finally {
    hold = false
    held.resolve()
  }
})

test('disposal cancels a network retry when a closed hub never answers', async () => {
  const f = await fixture(false)
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  f.hub.retryNow = vi.fn(() => new Promise<boolean>(() => {}))
  const device = await createDevice(f.params)
  cleanup.push(() => device.dispose())
  const retry = device.retryHubs().catch(() => {})
  await device.networkChanged()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      device.dispose(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Disposal held by hub retry')), 500)
      }),
    ])
    await retry
  } finally {
    clearTimeout(timer)
  }
})

test('retryHubs called while another retry runs restarts a group that failed in between', async () => {
  const f = await fixture(false)
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const held = Promise.withResolvers<boolean>()
  const retryNow = vi.fn(() => held.promise)
  f.hub.retryNow = retryNow
  let broken = true
  const handlers = vi.fn(() => {
    if (broken) throw new Error('not ready')
    return {}
  })
  const device = await createDevice({ ...f.params, handlers })
  cleanup.push(() => device.dispose())
  const first = device.retryHubs()
  await expect.poll(() => retryNow.mock.calls.length).toBe(1)
  const later: Array<Promise<void>> = []
  device.events.on('groupFailed', () => {
    broken = false
    later.push(device.retryHubs(), device.retryHubs())
  })
  await device.createGroup({ groupID: 'late' })
  await expect.poll(() => later.length).toBe(2)
  const attempts = handlers.mock.calls.length
  held.resolve(true)
  await Promise.all([first, ...later])
  expect(device.failedGroups()).toEqual([])
  await expect.poll(() => handlers.mock.calls.length).toBe(attempts + 1)
  expect(retryNow).toHaveBeenCalledTimes(2)
  expect(later).toHaveLength(2)
})

test('groups that fail every time come to rest although a listener always calls retryHubs', async () => {
  const f = await fixture()
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const retryNow = vi.fn(async () => true)
  f.hub.retryNow = retryNow
  let attempts = 0
  const handlers = vi.fn(() => {
    if (++attempts > 200) return {}
    throw new Error('permanent handler failure')
  })
  const device = await createDevice({ ...f.params, handlers })
  cleanup.push(() => device.dispose())
  await device.createGroup({ groupID: 'first' })
  await device.createGroup({ groupID: 'second' })
  await expect.poll(() => device.failedGroups().length).toBe(2)
  const retries: Array<Promise<void>> = []
  device.events.on('groupFailed', () => {
    retries.push(device.retryHubs())
  })
  const failed = attempts
  for (const pass of [1, 2]) {
    await device.retryHubs()
    await Promise.all(retries)
    await new Promise((resolve) => setImmediate(resolve))
    expect(attempts).toBe(failed + 2 * pass)
    expect(retries).toHaveLength(2 * pass)
    expect(retryNow).toHaveBeenCalledTimes(pass)
  }
  expect(device.failedGroups()).toHaveLength(2)
})

test('retries of the hubs never overlap while one hands over to the next', async () => {
  const f = await fixture(false)
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const held = Promise.withResolvers<void>()
  let running = 0
  let most = 0
  const calls: Array<Promise<void>> = []
  const callAtEveryTurn = async () => {
    for (let turn = 0; turn < 50; turn++) {
      calls.push(device.retryHubs())
      await Promise.resolve()
    }
  }
  const retry = vi.spyOn(f.connections, 'retry').mockImplementation(async () => {
    most = Math.max(most, ++running)
    if (retry.mock.calls.length === 1) await held.promise
    else await new Promise((resolve) => setImmediate(resolve))
    running--
    if (retry.mock.calls.length === 1) void callAtEveryTurn()
  })
  let broken = true
  const handlers = vi.fn(() => {
    if (broken) throw new Error('not ready')
    return {}
  })
  const device = await createDevice({ ...f.params, handlers })
  cleanup.push(() => device.dispose())
  const first = device.retryHubs()
  await expect.poll(() => running).toBe(1)
  await device.createGroup({ groupID: 'late' })
  await expect.poll(() => device.failedGroups().length).toBe(1)
  broken = false
  const second = device.retryHubs()
  held.resolve()
  await Promise.all([first, second])
  await Promise.all(calls)
  expect(calls).toHaveLength(50)
  expect(most).toBe(1)
  expect(device.failedGroups()).toEqual([])
})

test('a run of retries ends when two groups take long to fail and a listener always calls retryHubs', async () => {
  const f = await fixture()
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const starts = { first: 0, second: 0 }
  const delays = { first: 0, second: 3000 }
  const buildPeer = groupPeerModule.buildDeviceGroupPeer
  vi.spyOn(groupPeerModule, 'buildDeviceGroupPeer').mockImplementation(async (params) => {
    const { id } = params.group
    if (id !== 'first' && id !== 'second') return await buildPeer(params)
    const delay = starts[id]++ === 0 ? delays[id] : 6000
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
    throw new Error('permanent start failure')
  })
  const device = await createDevice(f.params)
  cleanup.push(() => device.dispose())
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await device.createGroup({ groupID: 'first' })
  for (let turn = 0; turn < 200 && device.failedGroups().length === 0; turn++)
    await new Promise((resolve) => setImmediate(resolve))
  expect(device.failedGroups()).toHaveLength(1)
  void device.createGroup({ groupID: 'second' })
  for (let turn = 0; turn < 200 && starts.second === 0; turn++)
    await new Promise((resolve) => setImmediate(resolve))
  let ended = 0
  let startsAtEnd: typeof starts | undefined
  const callsDuringRun: Array<Promise<void>> = []
  device.events.on('groupFailed', () => {
    if (startsAtEnd == null)
      callsDuringRun.push(
        device.retryHubs().then(
          () => void ended++,
          () => {},
        ),
      )
  })
  const run = device.retryHubs().then(() => {
    startsAtEnd = { ...starts }
  })
  run.catch(() => {})
  for (let second = 0; second < 60 && startsAtEnd == null; second++) {
    await vi.advanceTimersByTimeAsync(1000)
    await new Promise((resolve) => setImmediate(resolve))
  }
  await vi.advanceTimersByTimeAsync(10_000)
  expect(startsAtEnd).toEqual({ first: 2, second: 2 })
  expect(callsDuringRun).toHaveLength(2)
  await new Promise((resolve) => setImmediate(resolve))
  expect(ended).toBe(2)
})

test('the limits of a network check and of restarts are work of the runtime scheduler', async () => {
  const f = await fixture()
  vi.spyOn(connectionsModule, 'createDeviceHubConnections').mockReturnValue(f.connections)
  const held = Promise.withResolvers<void>()
  let starts = 0
  vi.spyOn(groupPeerModule, 'buildDeviceGroupPeer').mockImplementation(async () => {
    if (++starts > 1) await held.promise
    throw new Error('permanent start failure')
  })
  const device = await createDevice(f.params)
  cleanup.push(() => device.dispose())
  const scheduler = getScheduler(f.params.runtime)
  const names = () => scheduler.pending().map(({ name, scope }) => [...scope, name].join('/'))
  f.info.mockImplementation(() => new Promise(() => {}))
  const changed = device.networkChanged()
  expect(names()).toEqual(['runtime/device/network check limit'])
  f.info.mockRejectedValue(new Error('offline'))
  await device.createGroup({ groupID: 'failing' })
  await expect.poll(() => device.failedGroups()).toHaveLength(1)
  const retried = device.retryHubs().catch(() => {})
  await expect.poll(names).toContain('runtime/device/group restart limit')
  const disposing = device.dispose()
  held.resolve()
  await Promise.all([changed, retried, disposing])
  expect(names()).toEqual([])
})

test('every status of a hub connection is reported, whoever opened it', async () => {
  const f = await fixture()
  const events = new EventEmitter<{ status: HubLikeEvent }>()
  const connections = createDeviceHubConnections({
    ...f.params,
    hubs: createHubRegistry({ create: () => ({ ...f.hub, events }) }),
  })
  cleanup.push(() => connections.dispose())
  const reported: Array<unknown> = []
  connections.events.on('status', (event) => {
    reported.push(event)
  })
  const input = { hubURL: f.hubURL, signal: new AbortController().signal }
  await connections.acquire({ ...input, user: {} })
  await connections.acquire({ ...input, user: {} })
  await events.emit('status', { type: 'connected' })
  expect(reported).toEqual([{ hubURL: f.hubURL, status: { type: 'connected' } }])
})
