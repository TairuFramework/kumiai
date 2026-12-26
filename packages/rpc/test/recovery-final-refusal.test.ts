import { drainUntil } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { asLogPosition } from '../src/cursor.js'
import { recoveryIdentity } from '../src/recovery-record.js'
import {
  canSend,
  journalledCommit,
  owedEntry,
  prepareRefusedRecovery,
  type RefusedRecovery,
  requiredSlot,
  type StorageFault,
  storageError,
} from './fixtures/refused-recovery.js'

const faults: Array<StorageFault> = (['slot', 'putIntent', 'markAbandoned'] as const).flatMap(
  (step) => [
    { step, applied: false },
    { step, applied: true },
  ],
)

const epochs = [
  { name: 'the current epoch', epoch: 2, isBehind: false },
  { name: 'a later epoch', epoch: 1, isBehind: true },
]

async function expectRequired(s: RefusedRecovery, device: ReturnType<RefusedRecovery['start']>) {
  expect(await canSend(device)).toBe(false)
  await expect(
    device.peer.commit({
      build: async () => {
        throw new Error('build reached')
      },
    }),
  ).rejects.toThrow('app anchor requires confirmed recovery')
  expect((await s.anchorStore.load())?.pending).toEqual(requiredSlot(1).pending)
}

describe('a final refusal without a hub anchor', { concurrent: false }, () => {
  test('a final refusal ends the attempt', async () => {
    const s = await prepareRefusedRecovery()
    const device = s.start()
    await device.peer.resync()
    const anchor = await s.anchorStore.load()
    const discard = vi.spyOn(device.mls, 'discardRecoveryRequest')
    device.mls.refuseNextRecoveryAdopt()
    expect(await device.peer.recover()).toEqual({ advanced: false, reenact: [owedEntry] })
    expect(s.failures()).toEqual([expect.objectContaining({ reason: 'unconfirmed', advisory: [] })])
    expect(s.accepts).toEqual([1])
    expect(device.mls.epoch()).toBe(1)
    await s.expectAbandoned(1)
    expect(await s.anchorStore.load()).toEqual(anchor)
    expect(discard).toHaveBeenCalledWith(s.record()?.attempt.requestID)
    expect(await canSend(device)).toBe(true)
    await device.peer.replay()
    expect(s.accepts).toEqual([1])
    await s.pause({ ms: 1000, attempts: 2 })
    expect(s.accepts).toEqual([1, 1])
    expect(device.mls.epoch()).toBe(s.responder.mls.epoch())
  })

  test('the next lane operation runs', async () => {
    const topicID = 'topic-of-an-old-protocol'
    const position = asLogPosition('000000000001')
    const s = await prepareRefusedRecovery({
      epoch: 2,
      pendingFrame: {
        frame: { id: 'old-frame', protocol: 'old', segment: 1, topicID, position },
        payload: new Uint8Array(),
        senderDID: 'alice',
      },
    })
    const device = s.start()
    device.mls.refuseNextRecoveryAdopt()
    await device.peer.recover()
    await device.peer.replay()
    await device.peer.dropAppFrame({ topicID, position })
    expect(s.frames).toEqual([])
    await device.peer.resync()
    expect(await canSend(device)).toBe(true)
    expect(s.accepts).toEqual([1])
  })

  test('a waiting commit and an anchor recovery that was needed before stay', async () => {
    const commitEntry = journalledCommit(1)
    const s = await prepareRefusedRecovery({ slot: requiredSlot(1), commitEntry })
    let device = s.start(undefined, true)
    await drainUntil({
      done: () => s.failures().length === 1,
      description: 'the refused recovery',
    })
    expect(s.accepts).toEqual([1])
    await s.expectAbandoned(1)
    expect(device.journal.slot()).toEqual(commitEntry)
    await expectRequired(s, device)
    for (const round of [2, 3]) {
      device = await s.restartRefusing(device)
      await drainUntil({
        done: () => s.failures().length === round,
        description: `the refused recovery of start ${round}`,
      })
      expect(device.journal.slot()).toEqual(commitEntry)
      await expectRequired(s, device)
    }
    await s.pause({ ms: 1000, attempts: 4 })
    expect(s.events.at(-1)?.phase).toBe('succeeded')
    expect((await s.anchorStore.load())?.pending).toBeUndefined()
    expect(await canSend(device)).toBe(true)
  })

  test.each([false, true])(
    'an anchor recovery that was needed before ends with a recovery that was installed before a crash: later=%s',
    async (later) => {
      const s = await prepareRefusedRecovery({ slot: requiredSlot(1), epoch: later ? 1 : 2 })
      const device = s.start(undefined, true)
      await drainUntil({ done: () => s.failures().length === 1, description: 'the refusal' })
      s.failAt({ step: 'slot', applied: false })
      await vi.advanceTimersByTimeAsync(1000)
      await drainUntil({ done: () => s.failures().length === 2, description: 'the lost capture' })
      const installed = s.responder.mls.epoch()
      expect(device.mls.epoch()).toBe(installed)
      expect((await s.anchorStore.load())?.pending).toEqual(requiredSlot(1).pending)
      const restarted = await s.restart(device)
      await restarted.peer.replay()
      expect((await s.anchorStore.load())?.pending).toBeUndefined()
      expect(restarted.peer.anchorEpoch()).toBe(installed)
      expect(await canSend(restarted)).toBe(true)
      expect(s.commits()).toHaveLength(2)
    },
  )

  describe.each(epochs)('at $name', ({ epoch, isBehind }) => {
    test('a refusal adds no anchor recovery, also after a restart', async () => {
      const s = await prepareRefusedRecovery({ epoch })
      const device = s.start()
      device.mls.refuseNextRecoveryAdopt()
      await device.peer.recover()
      expect((await s.anchorStore.load())?.pending).toBeUndefined()
      expect(await canSend(device)).toBe(true)
      const started = s.attempts()
      s.silenceResponder()
      const restarted = await s.restart(device)
      await s.settle(restarted.peer.replay())
      expect(await canSend(restarted)).toBe(true)
      if (!isBehind) {
        await vi.advanceTimersByTimeAsync(120_000)
        await restarted.peer.replay()
        expect(s.attempts()).toBe(started)
      }
      await s.expectAbandoned(1)
    })

    test.each(faults)(
      'the next operation finishes a cleanup that failed at $step, applied=$applied',
      async (fault) => {
        const s = await prepareRefusedRecovery({ epoch })
        const device = s.start()
        device.mls.refuseNextRecoveryAdopt()
        s.failAfterRefusal(fault)
        await expect(device.peer.recover()).rejects.toThrow(storageError)
        await device.peer.replay()
        expect(s.accepts).toEqual([1])
        expect((await s.anchorStore.load())?.pending).toBeUndefined()
        expect(await canSend(device)).toBe(true)
        await s.expectAbandoned(1)
        await s.pause({ ms: 1000, attempts: 2 })
        expect(s.accepts).toEqual([1, 1])
      },
    )

    test.each(faults)(
      'a restart finishes a cleanup that ended at $step, applied=$applied',
      async (fault) => {
        const s = await prepareRefusedRecovery({ epoch })
        const device = s.start()
        device.mls.refuseNextRecoveryAdopt()
        s.failAfterRefusal(fault)
        await expect(device.peer.recover()).rejects.toThrow(storageError)
        const started = s.attempts()
        const restoreResponder = s.silenceResponder()
        const restarted = await s.restart(device)
        await s.settle(restarted.peer.replay())
        expect((await s.anchorStore.load())?.pending).toBeUndefined()
        expect(await canSend(restarted)).toBe(true)
        if (!isBehind) expect(s.attempts()).toBe(started)
        await s.expectAbandoned(1)
        expect(s.commits()).toHaveLength(1)
        expect(s.accepts).toEqual([1])
        restoreResponder()
        void restarted.peer.recover().catch(() => {})
        await s.untilRecovered(restarted)
        expect(s.commits()).toHaveLength(2)
      },
    )

    test('a start that cannot read the recovery journal keeps the pending anchor and tries again', async () => {
      const s = await prepareRefusedRecovery({ epoch })
      const device = s.start()
      device.mls.refuseNextRecoveryAdopt()
      s.failAfterRefusal({ step: 'slot', applied: false })
      await expect(device.peer.recover()).rejects.toThrow(storageError)
      const pending = (await s.anchorStore.load())?.pending
      expect(pending).toBeDefined()
      await device.peer.dispose()
      s.failAt({ step: 'get', applied: false })
      s.silenceResponder()
      const restarted = s.start(device)
      await expect(restarted.peer.replay()).rejects.toThrow(storageError)
      expect((await s.anchorStore.load())?.pending).toEqual(pending)
      expect(s.record()?.abandoned).toBe(false)
      await vi.advanceTimersByTimeAsync(1000)
      await s.settle(restarted.peer.replay())
      expect((await s.anchorStore.load())?.pending).toBeUndefined()
      expect(await canSend(restarted)).toBe(true)
      await s.expectAbandoned(1)
    })
  })

  test('a recovery installed at the current epoch is finished after a crash', async () => {
    const s = await prepareRefusedRecovery({ epoch: 2 })
    const device = s.start()
    const read = device.mls.recoveryInstallState.bind(device.mls)
    let stopped = false
    device.mls.recoveryInstallState = async (query) => {
      if (stopped) throw new Error('stopped after the install')
      return read(query)
    }
    const apply = device.mls.applyRecovery.bind(device.mls)
    device.mls.applyRecovery = async (params) => {
      const pending = await apply(params)
      if (pending == null || 'renewalRequired' in pending) return pending
      return {
        ...pending,
        onAccepted: async () => {
          await pending.onAccepted()
          stopped = true
          throw new Error('stopped after the install')
        },
      }
    }
    await expect(device.peer.recover()).rejects.toThrow('stopped after the install')
    expect((await s.anchorStore.load())?.pending).toMatchObject({ epochBefore: 2, epochAfter: 2 })
    const started = s.attempts()
    const restarted = await s.restart(device)
    await restarted.peer.replay()
    expect(s.record()).toBeNull()
    expect((await s.anchorStore.load())?.pending).toBeUndefined()
    expect(await canSend(restarted)).toBe(true)
    expect(s.attempts()).toBe(started)
    expect(s.commits()).toHaveLength(1)
  })

  test('a refusal in a later lane operation sets a timer', async () => {
    const s = await prepareRefusedRecovery()
    const device = s.start()
    device.mls.failNextRecoveryAdopt()
    device.mls.refuseNextRecoveryAdopt()
    await expect(device.peer.recover()).rejects.toThrow('acceptance window')
    expect(s.accepts).toEqual([1])
    await device.peer.replay()
    expect(s.accepts).toEqual([2])
    await s.expectAbandoned(1)
    expect(await canSend(device)).toBe(true)
    await s.pause({ ms: 1000, attempts: 2 })
    expect(s.accepts).toEqual([2, 1])
    expect(s.commits()).toHaveLength(2)
  })

  test('an attempt that sees the refusal at its start waits before it publishes again', async () => {
    const s = await prepareRefusedRecovery({ epoch: 2 })
    const device = s.start()
    device.mls.failNextRecoveryAdopt()
    device.mls.refuseNextRecoveryAdopt()
    await expect(device.peer.recover()).rejects.toThrow('acceptance window')
    expect((await device.peer.recover()).advanced).toBe(false)
    expect(s.accepts).toEqual([2])
    expect(s.commits()).toHaveLength(1)
    await s.pause({ ms: 2000, attempts: 3 })
    expect(s.accepts).toEqual([2, 1])
  })

  test('three refusals, then a success, in one process', async () => {
    const s = await prepareRefusedRecovery()
    const device = s.start()
    device.mls.refuseNextRecoveryAdopt()
    await device.peer.recover()
    for (const { ms, attempts } of [
      { ms: 1000, attempts: 2 },
      { ms: 2000, attempts: 3 },
    ]) {
      device.mls.refuseNextRecoveryAdopt()
      await s.pause({ ms, attempts })
      await s.expectAbandoned(attempts)
    }
    await s.pause({ ms: 4000, attempts: 4 })
    expect(s.accepts).toEqual([1, 1, 1, 1])
    expect(s.commits()).toHaveLength(4)
    expect(
      new Set(s.commits().map((commit) => toB64U(recoveryIdentity(commit.payload)))).size,
    ).toBe(4)
    expect(s.events.at(-1)?.phase).toBe('succeeded')
    expect(s.intent()).toMatchObject({
      owed: expect.arrayContaining([owedEntry]),
      awaitingBootstrap: null,
    })
    expect(s.intent()?.owed).toHaveLength(2)
    expect(device.mls.epoch()).toBe(s.responder.mls.epoch())
  })

  test('a refusal does not use up the fresh publication', async () => {
    const s = await prepareRefusedRecovery()
    const device = s.start()
    device.mls.refuseNextRecoveryAdopt()
    await device.peer.recover()
    s.supersedeAll()
    expect((await s.settle(device.peer.recover())).advanced).toBe(false)
    expect(s.commits()).toHaveLength(3)
    expect((await s.settle(device.peer.recover())).advanced).toBe(false)
    expect(s.commits()).toHaveLength(3)
    expect(s.accepts).toEqual([1, 0, 0])
  })

  test('a recovery after a refusal and a success still has its fresh publication', async () => {
    const s = await prepareRefusedRecovery()
    const device = s.start()
    device.mls.refuseNextRecoveryAdopt()
    await device.peer.recover()
    expect((await device.peer.recover()).advanced).toBe(true)
    expect(s.commits()).toHaveLength(2)
    s.supersedeAll()
    expect((await s.settle(device.peer.recover())).advanced).toBe(false)
    expect(s.commits()).toHaveLength(4)
  })

  test('a temporary failure is retried with the same candidate', async () => {
    const s = await prepareRefusedRecovery()
    const device = s.start()
    device.mls.failNextRecoveryAdopt()
    await expect(device.peer.recover()).rejects.toThrow('acceptance window')
    expect(s.record()?.abandoned).toBe(false)
    await device.peer.replay()
    expect(s.accepts).toEqual([2])
    expect(s.commits()).toHaveLength(1)
    expect(device.mls.epoch()).toBe(s.responder.mls.epoch())
  })
})
