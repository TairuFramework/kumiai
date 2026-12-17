import { afterEach, describe, expect, test, vi } from 'vitest'

import type { RecoveryVerdict } from '../src/crypto.js'
import {
  confirmationTag,
  createRecoveryCache,
  waitForRecoveryConfirmation,
} from '../src/recovery-confirmation.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

describe('recovery ordering', { concurrent: false }, () => {
  afterEach(() => vi.useRealTimers())

  test('outcome caches evict oldest records at the cap and release secrets on expiry', async () => {
    vi.useFakeTimers()
    const release = vi.fn((value: Uint8Array) => value.fill(0))
    let time = 0
    const cache = createRecoveryCache(release, () => time)
    const first = new Uint8Array([1])
    cache.set({ key: '0', value: first, expiresAt: 100 })
    for (let index = 1; index <= 1024; index++)
      cache.set({ key: String(index), value: new Uint8Array([1]), expiresAt: 100 })
    expect(cache.get('0')).toBeUndefined()
    expect(first).toEqual(new Uint8Array([0]))
    expect(cache.get('1024')).toBeDefined()
    time = 100
    await vi.advanceTimersByTimeAsync(100)
    expect(cache.get('1024')).toBeUndefined()
    expect(release).toHaveBeenCalledTimes(1025)
    expect(vi.getTimerCount()).toBe(0)
  })

  test.each([false, true])(
    'superseded outranks refusal during one settle round, and confirmation wins immediately: %s',
    async (confirm) => {
      const options = { members: ['alice', 'bob'], groupID: 'precedence' }
      const alice = createMemoryGroupMLS({ ...options, localDID: 'alice' })
      const bob = createMemoryGroupMLS({ ...options, localDID: 'bob' })
      const requestID = 'precedence-ask'
      const request = await bob.createRecoveryRequest({ purpose: 'rejoin', requestID })
      const pending = await bob.applyRecovery({
        sealed: await alice.sealGroupInfo(request),
        requestID,
      })
      if (pending == null || 'renewalRequired' in pending) throw new Error('No pending recovery')
      const position = 'position'
      const commitDigest = 'digest'
      const key = await pending.confirmationKey({ position, commitDigest })
      const tag = confirmationTag(key, requestID)
      vi.useFakeTimers()
      const waiters = new Map<
        string,
        { receive: (sealed: Uint8Array) => void; dispose: () => void }
      >()
      const send = vi.fn(async () => {})
      const outcome = waitForRecoveryConfirmation({
        port: bob,
        pending,
        groupID: 'precedence',
        requestID,
        position,
        commitDigest,
        key,
        monotonicNow: () => 0,
        deadline: 1000,
        timeoutMs: 100,
        send,
        waiters,
      })
      const receive = async (value: RecoveryVerdict) => {
        const sealed = await alice.sealRecoveryVerdict({ request, verdict: value })
        waiters.get(requestID)?.receive(sealed)
        await vi.advanceTimersByTimeAsync(0)
      }
      const binding = { groupID: 'precedence', requestID, position, commitDigest }
      await receive({ ...binding, verdict: 'refused', reason: 'floor' })
      await vi.advanceTimersByTimeAsync(20)
      await receive({ ...binding, verdict: 'superseded' })
      if (confirm) {
        await receive({ ...binding, verdict: 'confirmed', epoch: pending.epoch, tag })
        expect(await outcome).toEqual({ kind: 'confirmed', position, epoch: pending.epoch })
        expect(vi.getTimerCount()).toBe(0)
      } else {
        await vi.advanceTimersByTimeAsync(80)
        expect(await outcome).toEqual({ kind: 'superseded' })
      }
      expect(waiters.size).toBe(0)
      expect(send).toHaveBeenCalledTimes(2)
      expect(key).toEqual(new Uint8Array(32))
    },
  )

  test.each(['settle', 'deadline'] as const)(
    'a confirmation received before the %s timer wins even when opening it is slow',
    async (timer) => {
      const options = { members: ['alice', 'bob'], groupID: 'slow-open' }
      const alice = createMemoryGroupMLS({ ...options, localDID: 'alice' })
      const bob = createMemoryGroupMLS({ ...options, localDID: 'bob' })
      const requestID = 'slow-open-ask'
      const request = await bob.createRecoveryRequest({ purpose: 'rejoin', requestID })
      const pending = await bob.applyRecovery({
        sealed: await alice.sealGroupInfo(request),
        requestID,
      })
      if (pending == null || 'renewalRequired' in pending) throw new Error('No pending recovery')
      const position = 'position'
      const commitDigest = 'digest'
      const key = await pending.confirmationKey({ position, commitDigest })
      const tag = confirmationTag(key, requestID)
      const binding = { groupID: 'slow-open', requestID, position, commitDigest }
      const refused = await alice.sealRecoveryVerdict({
        request,
        verdict: { ...binding, verdict: 'refused', reason: 'floor' },
      })
      const confirmed = await alice.sealRecoveryVerdict({
        request,
        verdict: { ...binding, verdict: 'confirmed', epoch: pending.epoch, tag },
      })
      const opened = Promise.withResolvers<void>()
      vi.useFakeTimers()
      const waiters = new Map<
        string,
        { receive: (sealed: Uint8Array) => void; dispose: () => void }
      >()
      const outcome = waitForRecoveryConfirmation({
        port: {
          ...bob,
          openRecoveryVerdict: async (params) => {
            if (params.sealed === confirmed) await opened.promise
            return bob.openRecoveryVerdict(params)
          },
        },
        pending,
        groupID: 'slow-open',
        requestID,
        position,
        commitDigest,
        key,
        monotonicNow: () => 0,
        deadline: 1000,
        timeoutMs: 100,
        send: async () => {},
        waiters,
      })
      if (timer === 'settle') {
        waiters.get(requestID)?.receive(refused)
        await vi.advanceTimersByTimeAsync(0)
      }
      waiters.get(requestID)?.receive(confirmed)
      await vi.advanceTimersByTimeAsync(timer === 'settle' ? 100 : 1000)
      opened.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(await outcome).toEqual({ kind: 'confirmed', position, epoch: pending.epoch })
      expect(waiters.size).toBe(0)
    },
  )
})

test('injected clock expires cached secrets without advancing global time', () => {
  let monotonicTime = 100
  const secret = new Uint8Array([7])
  const cache = createRecoveryCache<Uint8Array>(
    (key) => key.fill(0),
    () => monotonicTime,
  )
  try {
    cache.set({ key: 'clock', value: secret, expiresAt: 200 })
    expect(cache.get('clock')?.value).toBe(secret)
    monotonicTime = 201
    expect(cache.get('clock')).toBeUndefined()
    expect(secret).toEqual(new Uint8Array([0]))
  } finally {
    cache.clear()
  }
})
