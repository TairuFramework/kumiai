import { deriveChainID, deriveNodeID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { defer } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import { createRuntime, getScheduler } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import type { HubGroupIdentity } from '../src/hub-activation.js'
import { createInstalledNodeWatcher } from '../src/node-status.js'
import { adoptionGenesis } from './fixtures/adoption-genesis.js'

function fixture() {
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey
  const chainBytes = deriveChainID(genesisKey)
  const node = (seed: number) =>
    toB64U(
      deriveNodeID({
        chainID: chainBytes,
        publicKey: hubKeyPairFromSeed(new Uint8Array(32).fill(seed)).publicKey,
      }),
    )
  const identity: HubGroupIdentity = {
    anchor: { genesisKey, initialControllerKey: null },
    chainID: toB64U(chainBytes),
    commitTag: 'commit',
    commitTopicID: 'commit-topic',
    rendezvousTag: 'rendezvous',
    rendezvousTopicID: 'rendezvous-topic',
  }
  const g = node(2)
  const p = node(3)
  const q = node(4)
  const a = node(6)
  const edges = new Map([
    [p, g],
    [q, g],
    [a, p],
  ])
  const adoptions = new Map([[p, a]])
  let superseded = false
  let failure = false
  let unknown = false
  let active = 0
  let maxConcurrentLookups = 0
  let barrier: Promise<void> | undefined
  const info = vi.fn(async ({ nodes = [] }: { nodes?: Array<string> }) => {
    active++
    maxConcurrentLookups = Math.max(maxConcurrentLookups, active)
    try {
      await barrier
      if (failure) throw new Error('temporary lookup failure')
      return {
        genesis: adoptionGenesis(),
        controllerKey: null,
        controllerIndex: 0,
        controllerSeq: 0,
        handovers: [],
        nodes: nodes.map((nodeID): ChainNodeStatus => {
          let cursor = nodeID
          let dead = false
          while (edges.has(cursor)) {
            const parent = edges.get(cursor)
            if (parent == null) throw new Error('missing parent')
            const winner = adoptions.get(parent)
            if (winner != null && winner !== cursor) dead = true
            cursor = parent
          }
          return {
            nodeID,
            state: unknown ? null : dead ? 'dead' : superseded ? 'superseded' : 'live',
            adoptedChild: superseded ? node(7) : null,
            head: null,
          }
        }),
      }
    } finally {
      active--
    }
  })
  const chain: HubChainCapability = {
    audience: 'did:key:hub',
    info,
    async register() {
      throw new Error('unexpected register')
    },
    async bind() {
      throw new Error('unexpected bind')
    },
    async prove() {
      throw new Error('unexpected prove')
    },
    async control() {
      throw new Error('unexpected control')
    },
  }
  let current: HubChainCapability | undefined = chain
  const notices: Array<ChainNodeStatus> = []
  const errors: Array<unknown> = []
  const controller = new AbortController()
  const watcher = createInstalledNodeWatcher({
    scheduler: getScheduler(createRuntime()),
    chain: () => current,
    identity,
    signal: controller.signal,
    onStatus: (status) => notices.push(status),
  })
  watcher.events.on('checkFailed', ({ error }) => {
    errors.push(error)
  })
  const position = {
    audience: chain.audience,
    chainID: identity.chainID,
    nodeID: a,
    epoch: 2,
    root: false,
  }
  return {
    watcher,
    position,
    notices,
    errors,
    info,
    controller,
    maxConcurrent: () => maxConcurrentLookups,
    adopt: () => adoptions.set(g, q),
    unknown: (value: boolean) => {
      unknown = value
    },
    changeAudience: () => {
      chain.audience = 'did:key:other'
    },
    supersede: () => {
      superseded = true
    },
    fail: (value: boolean) => {
      failure = value
    },
    hold: () => {
      const held = defer<void>()
      barrier = held.promise
      return () => {
        barrier = undefined
        held.resolve()
      }
    },
    changeHub: () => {
      current = { ...chain }
    },
  }
}

afterEach(() => vi.useRealTimers())

test('idle descendants detect silent ancestor adoption', async () => {
  vi.useFakeTimers()
  for (const superseded of [false, true]) {
    const f = fixture()
    if (superseded) f.supersede()
    f.watcher.replace(f.position)
    await f.watcher.drained()
    const delays = [
      2000, 4000, 8000, 16000, 60000, 120000, 240000, 480000, 960000, 1920000, 3600000, 3600000,
    ]
    let calls = f.info.mock.calls.length
    const observed: Array<number> = []
    for (const delay of delays) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(f.info).toHaveBeenCalledTimes(calls)
      await vi.advanceTimersByTimeAsync(1)
      expect(f.info).toHaveBeenCalledTimes(++calls)
      observed.push(delay)
    }
    expect(observed).toEqual(delays)
    expect(f.notices.every((status) => status.state === (superseded ? 'superseded' : 'live'))).toBe(
      true,
    )
    f.adopt()
    if (superseded) {
      f.fail(true)
      await vi.advanceTimersByTimeAsync(3600000)
      expect(f.errors).toHaveLength(1)
      expect(f.notices.filter((status) => status.state === 'dead')).toHaveLength(0)
      f.fail(false)
    }
    await vi.advanceTimersByTimeAsync(3600000)
    const deadNotices = f.notices.filter((status) => status.state === 'dead')
    expect(deadNotices).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
    f.watcher.dispose()
  }
})

test('watcher coalesces triggers and has no root timer', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const release = f.hold()
  f.watcher.replace(f.position)
  for (let i = 0; i < 10; i++) f.watcher.trigger()
  release()
  await f.watcher.drained()
  expect(f.maxConcurrent()).toBe(1)
  expect(f.info.mock.calls.length).toBeLessThanOrEqual(2)
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(2000)
  for (let i = 0; i < 5; i++) {
    f.watcher.trigger()
    await f.watcher.drained()
    const calls = f.info.mock.calls.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(f.info).toHaveBeenCalledTimes(calls + 1)
    expect(vi.getTimerCount()).toBe(1)
  }
  f.watcher.replace({ ...f.position, root: true })
  await f.watcher.drained()
  expect(vi.getTimerCount()).toBe(0)
  await expect(f.watcher.check()).resolves.toMatchObject({ state: 'live' })
  expect(vi.getTimerCount()).toBe(0)
  f.watcher.dispose()
})

test('stale watcher results have no effects', async () => {
  vi.useFakeTimers()
  for (const invalidate of ['dispose', 'hub', 'handle', 'abort', 'audience', 'late failure']) {
    const f = fixture()
    const release = f.hold()
    f.watcher.replace(f.position)
    let drained = false
    const pending = f.watcher.drained().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    if (invalidate === 'dispose') f.watcher.dispose()
    if (invalidate === 'hub') f.changeHub()
    if (invalidate === 'abort') f.controller.abort()
    if (invalidate === 'audience') f.changeAudience()
    if (invalidate === 'late failure') {
      f.fail(true)
      f.watcher.dispose()
    }
    if (invalidate === 'handle') f.watcher.replace({ ...f.position })
    expect(f.info).toHaveBeenCalledTimes(1)
    release()
    await pending
    const notices = f.notices.length - (invalidate === 'handle' ? 1 : 0)
    const gateChanges = f.errors.length
    const newOldTimers = vi.getTimerCount() - (invalidate === 'handle' ? 1 : 0)
    expect({ notices, gateChanges, newOldTimers }).toEqual({
      notices: 0,
      gateChanges: 0,
      newOldTimers: 0,
    })
    expect(f.info).toHaveBeenCalledTimes(invalidate === 'handle' ? 2 : 1)
    expect(f.maxConcurrent()).toBe(1)
    f.watcher.dispose()
  }
})

test('unknown status and failed checks preserve timer progression until a timer fires', async () => {
  vi.useFakeTimers()
  const f = fixture()
  f.unknown(true)
  f.watcher.replace(f.position)
  await f.watcher.drained()
  expect(f.notices.at(-1)?.state).toBeNull()
  await vi.advanceTimersByTimeAsync(1000)
  await f.watcher.check()
  const calls = f.info.mock.calls.length
  await vi.advanceTimersByTimeAsync(1999)
  expect(f.info).toHaveBeenCalledTimes(calls)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.info).toHaveBeenCalledTimes(calls + 1)
  f.fail(true)
  await expect(f.watcher.check()).rejects.toThrow('temporary lookup failure')
  expect(f.errors).toHaveLength(1)
  f.fail(false)
  await vi.advanceTimersByTimeAsync(3999)
  expect(f.info).toHaveBeenCalledTimes(calls + 2)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.info).toHaveBeenCalledTimes(calls + 3)
  f.unknown(false)
  f.watcher.trigger()
  await f.watcher.drained()
  expect(f.notices.at(-1)?.state).toBe('live')
  f.watcher.dispose()
})

test('dead status stops checks until handle replacement', async () => {
  vi.useFakeTimers()
  const f = fixture()
  f.adopt()
  f.watcher.replace(f.position)
  await f.watcher.drained()
  expect(f.notices.map((status) => status.state)).toEqual(['dead'])
  const calls = f.info.mock.calls.length
  f.watcher.trigger()
  await expect(f.watcher.check()).rejects.toThrow()
  await vi.advanceTimersByTimeAsync(3600000)
  expect(f.info).toHaveBeenCalledTimes(calls)
  expect(f.notices).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
  f.watcher.replace({ ...f.position })
  await f.watcher.drained()
  expect(f.info).toHaveBeenCalledTimes(calls + 1)
  f.watcher.dispose()
})
