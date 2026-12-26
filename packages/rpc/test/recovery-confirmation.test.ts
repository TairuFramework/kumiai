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

test.each([false, true])(
  'a hanging judgement ends after one extra period with the best known result: %s',
  async (refused) => {
    vi.useFakeTimers()
    try {
      const gate = Promise.withResolvers<'authoritative'>()
      const pending = {
        epoch: 2,
        commit: new Uint8Array(),
        delegated: null,
        signRotation: async (): Promise<never> => {
          throw new Error('Unexpected signature')
        },
        markBindingUnusable: () => {},
        confirmationKey: async () => key,
        onAccepted: async () => {},
        judgeVerdict: vi
          .fn<() => Promise<'authoritative'>>()
          .mockResolvedValueOnce('authoritative')
          .mockImplementation(() => gate.promise),
        onDiscarded: vi.fn(),
      }
      if (!refused) pending.judgeVerdict.mockReset().mockImplementation(() => gate.promise)
      const binding = {
        groupID: 'hanging',
        requestID: 'request',
        position: 'position',
        commitDigest: 'digest',
      }
      const key = new Uint8Array(32).fill(9)
      const opened = {
        signer: 'alice',
        verdict: {
          ...binding,
          verdict: 'confirmed' as const,
          epoch: 2,
          tag: confirmationTag(key, binding.requestID),
        },
      }
      const port = {
        ...createMemoryGroupMLS({ groupID: 'hanging', localDID: 'bob', members: ['alice', 'bob'] }),
        openRecoveryVerdict: vi.fn(async ({ sealed }: { sealed: Uint8Array }) =>
          sealed[0] === 0
            ? {
                signer: 'alice',
                verdict: { ...binding, verdict: 'refused' as const, reason: 'policy' as const },
              }
            : opened,
        ),
      }
      const waiters = new Map<
        string,
        { receive: (sealed: Uint8Array) => void; dispose: () => void }
      >()
      const outcome = waitForRecoveryConfirmation({
        ...binding,
        pending,
        port,
        key,
        monotonicNow: () => Date.now(),
        deadline: Date.now() + 1000,
        timeoutMs: 100,
        send: async () => {},
        waiters,
      })
      let result: unknown
      void outcome.then((value) => {
        result = value
      })
      if (refused) {
        waiters.get('request')?.receive(new Uint8Array([0]))
        await vi.advanceTimersByTimeAsync(0)
      }
      waiters.get('request')?.receive(new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(0)
      waiters.get('request')?.receive(new Uint8Array([2]))
      await vi.advanceTimersByTimeAsync(1000)
      expect(result).toBeUndefined()
      await vi.advanceTimersByTimeAsync(100)
      expect(result).toEqual(
        refused
          ? { kind: 'refused', refusal: 'policy', responder: 'alice' }
          : { kind: 'unconfirmed', advisory: [], interrupted: true },
      )
      expect(waiters.size).toBe(0)
      expect(key).toEqual(new Uint8Array(32))
      expect(vi.getTimerCount()).toBe(0)
      expect(pending.onDiscarded).toHaveBeenCalledTimes(1)
      expect(pending.judgeVerdict).toHaveBeenCalledTimes(refused ? 2 : 1)
      gate.resolve('authoritative')
      await vi.advanceTimersByTimeAsync(0)
      expect(await outcome).toEqual(result)
      expect(pending.judgeVerdict).toHaveBeenCalledTimes(refused ? 2 : 1)
    } finally {
      vi.useRealTimers()
    }
  },
)

describe('confirmation deadline drain', () => {
  afterEach(() => vi.useRealTimers())

  async function fixture(phase: 'opening' | 'judging' = 'judging') {
    const groupID = 'drain'
    const alice = createMemoryGroupMLS({ groupID, localDID: 'alice', members: ['alice', 'bob'] })
    const bob = createMemoryGroupMLS({ groupID, localDID: 'bob', members: ['alice', 'bob'] })
    const requestID = 'drain-request'
    const request = await bob.createRecoveryRequest({ purpose: 'rejoin', requestID })
    const pending = await bob.applyRecovery({
      sealed: await alice.sealGroupInfo(request),
      requestID,
    })
    if (pending == null || 'renewalRequired' in pending) throw new Error('No pending recovery')
    const position = 'position'
    const commitDigest = 'digest'
    const key = await pending.confirmationKey({ position, commitDigest })
    const binding = { groupID, requestID, position, commitDigest }
    const verdicts = [
      { signer: 'alice', verdict: { ...binding, verdict: 'superseded' as const } },
      {
        signer: 'alice',
        verdict: {
          ...binding,
          verdict: 'confirmed' as const,
          epoch: pending.epoch,
          tag: confirmationTag(key, requestID),
        },
      },
    ]
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const judge = vi.spyOn(pending, 'judgeVerdict').mockImplementation(async (opened) => {
      if (phase === 'judging') await gates[opened === verdicts[0] ? 0 : 1]?.promise
      return 'authoritative'
    })
    const discard = vi.spyOn(pending, 'onDiscarded')
    const open = vi.fn(async ({ sealed }: { sealed: Uint8Array }) => {
      const index = sealed[0] ?? 0
      if (phase === 'opening') await gates[index]?.promise
      return verdicts[index] ?? null
    })
    const send = vi.fn(async () => {})
    const waiters = new Map<
      string,
      { receive: (sealed: Uint8Array) => void; dispose: () => void }
    >()
    vi.useFakeTimers()
    const outcome = waitForRecoveryConfirmation({
      ...binding,
      port: { ...bob, openRecoveryVerdict: open },
      pending,
      key,
      monotonicNow: () => Date.now(),
      deadline: Date.now() + 1000,
      timeoutMs: 100,
      send,
      waiters,
    })
    const waiter = waiters.get(requestID)
    if (waiter == null) throw new Error('No confirmation waiter')
    const result = vi.fn()
    void outcome.then(result)
    return {
      pending,
      key,
      gates,
      judge,
      discard,
      open,
      send,
      waiters,
      waiter,
      outcome,
      result,
      position,
    }
  }

  test.each(['opening', 'judging'] as const)(
    'a slow confirmation finishes during the extra period: %s',
    async (phase) => {
      const f = await fixture(phase)
      f.waiter.receive(new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(1050)
      expect(f.result).not.toHaveBeenCalled()
      const asks = f.send.mock.calls.length
      f.gates[1]?.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(await f.outcome).toEqual({
        kind: 'confirmed',
        position: f.position,
        epoch: f.pending.epoch,
      })
      expect(f.send).toHaveBeenCalledTimes(asks)
      expect(f.discard).not.toHaveBeenCalled()
      expect(f.waiters.size).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(f.key).toEqual(new Uint8Array(32))
    },
  )

  test('a verdict arriving after the deadline is ignored and requests stop', async () => {
    const f = await fixture()
    f.waiter.receive(new Uint8Array([0]))
    await vi.advanceTimersByTimeAsync(1000)
    const asks = f.send.mock.calls.length
    f.waiter.receive(new Uint8Array([1]))
    f.gates[1]?.resolve()
    f.gates[0]?.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(await f.outcome).toEqual({ kind: 'superseded' })
    expect(f.open).toHaveBeenCalledTimes(1)
    expect(f.send).toHaveBeenCalledTimes(asks)
    expect(f.discard).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  test.each(['opening', 'judging'] as const)(
    'a confirmation taking longer than the extra period is interrupted: %s',
    async (phase) => {
      const f = await fixture(phase)
      f.waiter.receive(new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(1099)
      expect(f.result).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(await f.outcome).toEqual({ kind: 'unconfirmed', advisory: [], interrupted: true })
      expect(f.discard).toHaveBeenCalledTimes(1)
      expect(f.waiters.size).toBe(0)
      expect(f.key).toEqual(new Uint8Array(32))
      expect(vi.getTimerCount()).toBe(0)
      f.gates[1]?.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.result).toHaveBeenCalledTimes(1)
    },
  )

  test('two slow verdicts share one extra period in receive order', async () => {
    const f = await fixture()
    f.waiter.receive(new Uint8Array([0]))
    f.waiter.receive(new Uint8Array([1]))
    await vi.advanceTimersByTimeAsync(1050)
    expect(f.open).toHaveBeenCalledTimes(1)
    f.gates[0]?.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.open).toHaveBeenCalledTimes(2)
    expect(f.judge.mock.calls.map(([opened]) => opened.verdict.verdict)).toEqual([
      'superseded',
      'confirmed',
    ])
    await vi.advanceTimersByTimeAsync(50)
    expect(f.result).toHaveBeenCalledWith({ kind: 'superseded' })
    expect(await f.outcome).toEqual({ kind: 'superseded' })
    expect(f.discard).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    f.gates[1]?.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.result).toHaveBeenCalledTimes(1)
  })

  test('disposal during the extra period ends the wait and clears every timer', async () => {
    const f = await fixture()
    f.waiter.receive(new Uint8Array([1]))
    await vi.advanceTimersByTimeAsync(1050)
    expect(f.result).not.toHaveBeenCalled()
    f.waiter.dispose()
    expect(await f.outcome).toEqual({ kind: 'disposed' })
    expect(f.waiters.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(f.key).toEqual(new Uint8Array(32))
    f.gates[1]?.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.result).toHaveBeenCalledTimes(1)
  })

  test('the receive deadline holds even before its timer runs', async () => {
    const f = await fixture()
    vi.setSystemTime(Date.now() + 1000)
    f.waiter.receive(new Uint8Array([1]))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.open).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await f.outcome).toEqual({ kind: 'unconfirmed', advisory: [] })
    expect(f.send).toHaveBeenCalledTimes(1)
  })

  test.each(['opening', 'judging'] as const)(
    'completion beyond the extra period is ignored before its timer runs: %s',
    async (phase) => {
      const f = await fixture(phase)
      f.waiter.receive(new Uint8Array([1]))
      await vi.advanceTimersByTimeAsync(0)
      vi.setSystemTime(Date.now() + 1100)
      f.gates[1]?.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(await f.outcome).toEqual({ kind: 'unconfirmed', advisory: [], interrupted: true })
      expect(f.discard).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  test('the deadline finishes immediately when no verdict is outstanding', async () => {
    const f = await fixture()
    await vi.advanceTimersByTimeAsync(1000)
    expect(await f.outcome).toEqual({ kind: 'unconfirmed', advisory: [] })
    expect(f.discard).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
