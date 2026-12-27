import type { HubChainInfoParams } from '@kumiai/hub-tunnel'
import { drainUntil } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { recoveryFlowFixture } from './fixtures/anchored-recovery-flow.js'
import { chainInfo, delegatedPeers } from './fixtures/delegated-recovery.js'
import { readOwedIntent, readRecoveryRecord } from './fixtures/recovery-record.js'
import { canSend, requiredSlot, storageError } from './fixtures/refused-recovery.js'

const owedEntry = 'role:carol=admin'

async function refusedPeers(distinctChildren = true) {
  const s = await delegatedPeers({ owed: [owedEntry], distinctChildren })
  const live = ({ nodes }: HubChainInfoParams) => {
    const head = [...s.accepted.values()].at(-1) ?? null
    return chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head, adoptedChild: null })),
    )
  }
  const offers = (count: number) => {
    for (let index = 0; index < count; index++) {
      s.lookups.push(live)
      s.publications.push(String(s.published.length + index + 1).padStart(3, '0'))
      s.verdicts.push('confirmed')
    }
  }
  const ended = () => s.events.filter(({ phase }) => phase === 'failed' || phase === 'succeeded')
  const pause = async ({ ms, attempts }: { ms: number; attempts: number }) => {
    const requested = s.requests.length
    await vi.advanceTimersByTimeAsync(ms - 1)
    await new Promise((resolve) => setImmediate(resolve))
    expect(s.requests).toHaveLength(requested)
    await vi.advanceTimersByTimeAsync(1)
    await drainUntil({
      done: () => ended().length >= attempts,
      description: `the end of attempt ${attempts}`,
    })
  }
  const record = () => readRecoveryRecord(s.alice.recoveryJournal.record())
  const intent = () => readOwedIntent(s.alice.recoveryJournal.intent())
  const needAnchorRecovery = async () => {
    const store = s.alice.anchorStore
    await s.alice.peer.dispose()
    const slot = requiredSlot(1)
    await store.save({ ...slot, proved: (await store.load())?.proved ?? null })
    return slot.pending
  }
  const refuseWithFailedSlot = async (applied: boolean) => {
    const store = s.alice.anchorStore
    const save = store.save.bind(store)
    const saves = vi.spyOn(store, 'save')
    const accept = s.alice.mls.applyRecovery
    s.alice.mls.applyRecovery = async (params) => {
      const pending = await accept(params)
      if (pending == null || 'renewalRequired' in pending) return pending
      return {
        ...pending,
        onAccepted: async () => {
          saves.mockImplementationOnce(async (slot) => {
            if (applied) await save(slot)
            throw new Error(storageError)
          })
          await pending.onAccepted()
        },
      }
    }
    s.alice.mls.refuseNextRecoveryAdopt()
    await expect(s.alice.peer.recover()).rejects.toThrow(storageError)
    expect((await store.load())?.pending == null).toBe(applied)
  }
  const expectAbandoned = async (count: number) => {
    expect(record()).toMatchObject({ abandoned: true, position: expect.any(String) })
    const identities = await s.alice.recoveryJournal.abandoned()
    expect(new Set(identities.map(({ identity }) => toB64U(identity))).size).toBe(count)
    expect(intent()?.awaitingBootstrap).toBeNull()
    expect(intent()?.owed).toEqual([owedEntry])
  }
  const expectSameMemory = async () => {
    const stored = intent()
    await s.alice.peer.releaseReenact([owedEntry])
    expect(intent()).toEqual({ ...stored, owed: [] })
  }
  return {
    s,
    offers,
    ended,
    pause,
    record,
    intent,
    needAnchorRecovery,
    refuseWithFailedSlot,
    expectAbandoned,
    expectSameMemory,
  }
}

describe('a final refusal with a hub anchor', { concurrent: false }, () => {
  test('a final refusal abandons the candidate and waits', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(2)
    const slot = await s.alice.anchorStore.load()
    s.alice.mls.refuseNextRecoveryAdopt()
    expect(await s.alice.peer.recover()).toEqual({ advanced: false, reenact: [owedEntry] })
    expect(f.ended()).toEqual([
      expect.objectContaining({ phase: 'failed', reason: 'unconfirmed', advisory: [] }),
    ])
    expect(s.requests).toHaveLength(1)
    expect(s.requestDiscards).toEqual(s.requests)
    expect(s.candidateDiscards[0]?.discard).toHaveBeenCalledTimes(1)
    expect(s.alice.mls.epoch()).toBe(1)
    expect(await s.alice.anchorStore.load()).toEqual(slot)
    expect(await canSend(s.alice)).toBe(true)
    await f.expectAbandoned(1)
    await f.pause({ ms: 1000, attempts: 2 })
    expect(f.ended().at(-1)?.phase).toBe('succeeded')
    expect(s.alice.mls.epoch()).toBe(2)
    expect(s.published).toHaveLength(2)
  })

  test.each([false, true])(
    'a failed mark is retried without the install, applied=%s',
    async (applied) => {
      const f = await refusedPeers()
      const { s } = f
      f.offers(2)
      const mark = s.alice.recoveryJournal.markAbandoned.bind(s.alice.recoveryJournal)
      vi.spyOn(s.alice.recoveryJournal, 'markAbandoned').mockImplementationOnce(async (params) => {
        if (applied) await mark(params)
        throw new Error(storageError)
      })
      s.alice.mls.refuseNextRecoveryAdopt()
      await expect(s.alice.peer.recover()).rejects.toThrow(storageError)
      const accept = vi.fn(s.candidate?.onAccepted)
      if (s.candidate != null) s.candidate.onAccepted = accept
      await s.alice.peer.replay()
      expect(accept).not.toHaveBeenCalled()
      await f.expectAbandoned(1)
      await f.expectSameMemory()
      expect(await canSend(s.alice)).toBe(true)
      expect(s.requests).toHaveLength(1)
      await f.pause({ ms: 1000, attempts: 2 })
      expect(f.ended().at(-1)?.phase).toBe('succeeded')
    },
  )

  test.each([
    { applied: false, readFails: false },
    { applied: true, readFails: false },
    { applied: false, readFails: true },
    { applied: true, readFails: true },
  ])(
    'the entries are the same in memory and in the journal after a failed write: applied=$applied readFails=$readFails',
    async ({ applied, readFails }) => {
      const f = await refusedPeers()
      const { s } = f
      f.offers(1)
      const journal = s.alice.recoveryJournal
      const put = journal.putIntent.bind(journal)
      const written = vi.spyOn(journal, 'putIntent')
      const accept = s.alice.mls.applyRecovery
      s.alice.mls.applyRecovery = async (params) => {
        const pending = await accept(params)
        if (pending == null || 'renewalRequired' in pending) return pending
        return {
          ...pending,
          onAccepted: async () => {
            written.mockImplementationOnce(async (bytes) => {
              if (applied) await put(bytes)
              throw new Error(storageError)
            })
            if (readFails)
              vi.spyOn(journal, 'getIntent').mockRejectedValueOnce(new Error('read failed'))
            await pending.onAccepted()
          },
        }
      }
      s.alice.mls.refuseNextRecoveryAdopt()
      await expect(s.alice.peer.recover()).rejects.toThrow(storageError)
      if (readFails) await expect(s.alice.peer.replay()).rejects.toThrow('read failed')
      await s.alice.peer.replay()
      await f.expectAbandoned(1)
      expect(s.requests).toHaveLength(1)
      await f.expectSameMemory()
    },
  )

  test('a refusal during resume schedules a new attempt', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(2)
    s.alice.mls.failNextRecoveryAdopt()
    s.alice.mls.refuseNextRecoveryAdopt()
    await expect(s.alice.peer.recover()).rejects.toThrow('acceptance window')
    expect(f.record()?.abandoned).toBe(false)
    await s.alice.peer.replay()
    await f.expectAbandoned(1)
    expect(await canSend(s.alice)).toBe(true)
    await f.pause({ ms: 1000, attempts: 2 })
    expect(f.ended().at(-1)?.phase).toBe('succeeded')
    expect(s.published).toHaveLength(2)
  })

  test('an attempt that sees the refusal at its start waits before it publishes again', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(2)
    s.alice.mls.failNextRecoveryAdopt()
    s.alice.mls.refuseNextRecoveryAdopt()
    await expect(s.alice.peer.recover()).rejects.toThrow('acceptance window')
    expect((await s.alice.peer.recover()).advanced).toBe(false)
    expect(s.requests).toHaveLength(1)
    await f.pause({ ms: 2000, attempts: 3 })
    expect(f.ended().at(-1)?.phase).toBe('succeeded')
  })

  test('three refusals, then a success, in one process', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(4)
    s.alice.mls.refuseNextRecoveryAdopt()
    await s.alice.peer.recover()
    await f.expectAbandoned(1)
    for (const { ms, attempts } of [
      { ms: 1000, attempts: 2 },
      { ms: 2000, attempts: 3 },
    ]) {
      s.alice.mls.refuseNextRecoveryAdopt()
      await f.pause({ ms, attempts })
      await f.expectAbandoned(attempts)
    }
    await f.pause({ ms: 4000, attempts: 4 })
    expect(f.ended().at(-1)?.phase).toBe('succeeded')
    expect(s.requests).toHaveLength(4)
    expect(new Set(s.published.map(({ publishID }) => publishID)).size).toBe(4)
    expect(f.intent()?.owed).toContain(owedEntry)
  })

  test.each([false, true])(
    'a restart after a slot write that failed adds no anchor recovery, applied=%s',
    async (applied) => {
      const f = await refusedPeers()
      const { s } = f
      f.offers(2)
      const store = s.alice.anchorStore
      await f.refuseWithFailedSlot(applied)
      const restartedAt = Date.now()
      await s.restart()
      await s.alice.peer.replay()
      expect((await store.load())?.pending).toBeUndefined()
      expect(await canSend(s.alice)).toBe(true)
      await f.expectAbandoned(1)
      expect(s.published).toHaveLength(1)
      await drainUntil({
        done: () => s.alice.mls.epoch() === 2,
        description: 'the attempt after the restart',
      })
      expect(Date.now()).toBe(restartedAt)
      expect(s.published).toHaveLength(2)
    },
  )

  test.each(['get', 'slot'] as const)(
    'a start with an ordinary pending rotation is tried again after a failed %s',
    async (step) => {
      const f = await refusedPeers()
      const { s } = f
      const { peer, anchorStore, recoveryJournal } = s.alice
      await peer.replay()
      const stored = await anchorStore.load()
      if (stored == null) throw new Error('Missing anchor slot')
      await peer.dispose()
      const pending = {
        epochBefore: 1,
        epochAfter: 2,
        rosterBefore: ['alice', 'bob'],
        admissionsBefore: [],
        forced: true,
        advance: 'ordinary-advance',
      }
      await anchorStore.save({ ...stored, pending })
      const fault =
        step === 'get' ? vi.spyOn(recoveryJournal, 'get') : vi.spyOn(anchorStore, 'save')
      fault.mockRejectedValueOnce(new Error(storageError))
      await s.restart()
      expect(await canSend(s.alice)).toBe(false)
      expect((await anchorStore.load())?.pending).toEqual(pending)
      await vi.advanceTimersByTimeAsync(2000)
      await drainUntil({
        done: async () => (await anchorStore.load())?.pending == null,
        description: 'the pending rotation is resolved',
      })
      await s.alice.peer.replay()
      expect(await canSend(s.alice)).toBe(true)
      expect(s.published).toHaveLength(0)
    },
  )

  test.each(['get', 'receipt', 'slot'] as const)(
    'a start that settles a refused recovery is tried again after a failed %s',
    async (step) => {
      const f = await refusedPeers()
      const { s } = f
      f.offers(2)
      const { anchorStore, recoveryJournal } = s.alice
      await f.refuseWithFailedSlot(false)
      const pending = (await anchorStore.load())?.pending
      expect(pending).toBeDefined()
      await s.alice.peer.dispose()
      if (step === 'get')
        vi.spyOn(recoveryJournal, 'get').mockRejectedValueOnce(new Error(storageError))
      if (step === 'slot')
        vi.spyOn(anchorStore, 'save').mockRejectedValueOnce(new Error(storageError))
      const { mls } = await s.restart()
      const readKey = vi.spyOn(mls, 'recoveryInstallState')
      if (step === 'receipt') readKey.mockRejectedValueOnce(new Error(storageError))
      expect(await canSend(s.alice)).toBe(false)
      expect((await anchorStore.load())?.pending).toEqual(pending)
      expect(f.record()?.abandoned).toBe(false)
      await vi.advanceTimersByTimeAsync(2000)
      await drainUntil({
        done: () => f.record()?.abandoned === true,
        description: 'the settled start',
      })
      await s.alice.peer.replay()
      expect((await anchorStore.load())?.pending).toBeUndefined()
      expect(await canSend(s.alice)).toBe(true)
      expect(s.published).toHaveLength(1)
      const settledAt = Date.now()
      await vi.advanceTimersByTimeAsync(999)
      await new Promise((resolve) => setImmediate(resolve))
      expect(s.published).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      await drainUntil({
        done: () => s.alice.mls.epoch() === 2,
        description: 'the attempt after the settled start',
      })
      expect(Date.now()).toBe(settledAt + 1000)
      expect(s.published).toHaveLength(2)
    },
  )

  test('a restart after a finished cleanup starts no attempt by itself', async () => {
    const f = await refusedPeers()
    const { s } = f
    s.alice.mls.refuseNextRecoveryAdopt()
    f.offers(2)
    await s.alice.peer.recover()
    await f.expectAbandoned(1)
    await s.restart()
    await s.alice.peer.replay()
    await vi.advanceTimersByTimeAsync(120_000)
    await s.alice.peer.replay()
    expect(s.published).toHaveLength(1)
    expect(s.alice.mls.epoch()).toBe(1)
    expect(await canSend(s.alice)).toBe(true)
    await f.expectAbandoned(1)
  })

  test('a start that settles a refused recovery keeps earlier abandoned publications', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(3)
    s.alice.mls.refuseNextRecoveryAdopt()
    await s.alice.peer.recover()
    await f.expectAbandoned(1)
    await f.refuseWithFailedSlot(false)
    await s.restart()
    await s.alice.peer.replay()
    await f.expectAbandoned(2)
  })

  test('an operation settles a start that failed before the next try', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(1)
    await f.refuseWithFailedSlot(false)
    await s.alice.peer.dispose()
    vi.spyOn(s.alice.recoveryJournal, 'get').mockRejectedValueOnce(new Error(storageError))
    await s.restart()
    expect(await canSend(s.alice)).toBe(false)
    expect((await s.alice.anchorStore.load())?.pending).toBeDefined()
    await s.alice.peer.replay()
    expect((await s.alice.anchorStore.load())?.pending).toBeUndefined()
    await f.expectAbandoned(1)
  })

  test('a needed anchor recovery runs after a start that failed once', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(1)
    const needed = await f.needAnchorRecovery()
    vi.spyOn(s.alice.recoveryJournal, 'get').mockRejectedValueOnce(new Error(storageError))
    await s.restart()
    expect(await canSend(s.alice)).toBe(false)
    expect((await s.alice.anchorStore.load())?.pending).toEqual(needed)
    await vi.advanceTimersByTimeAsync(2000)
    await drainUntil({
      done: async () => (await s.alice.anchorStore.load())?.pending == null,
      description: 'the needed recovery',
    })
    expect(s.alice.mls.epoch()).toBe(2)
    expect(s.published).toHaveLength(1)
  })

  test('an anchor recovery that was needed before stays needed, also after a restart', async () => {
    const f = await refusedPeers()
    const { s } = f
    f.offers(3)
    const needed = await f.needAnchorRecovery()
    for (const count of [1, 2]) {
      await s.restart()
      s.alice.mls.refuseNextRecoveryAdopt()
      await drainUntil({
        done: () => s.published.length === count && f.record()?.abandoned === true,
        description: `refusal ${count}`,
      })
      await s.alice.peer.replay()
      await f.expectAbandoned(count)
      expect(await canSend(s.alice)).toBe(false)
      expect((await s.alice.anchorStore.load())?.pending).toEqual(needed)
      expect(s.published).toHaveLength(count)
    }
    await vi.advanceTimersByTimeAsync(1000)
    await drainUntil({
      done: async () => (await s.alice.anchorStore.load())?.pending == null,
      description: 'the recovery that ends the need',
    })
    expect(s.alice.mls.epoch()).toBe(2)
    expect(s.published).toHaveLength(3)
  })

  test('a recovery that was installed before a crash ends an earlier need', async () => {
    const f = await refusedPeers(false)
    const { s } = f
    f.offers(1)
    const needed = await f.needAnchorRecovery()
    const failing = vi.spyOn(s.alice.anchorStore, 'save').mockRejectedValue(new Error(storageError))
    await s.restart()
    await drainUntil({ done: () => s.alice.mls.epoch() === 2, description: 'the install' })
    await s.alice.peer.dispose()
    failing.mockRestore()
    expect((await s.alice.anchorStore.load())?.pending).toEqual(needed)
    await s.restart()
    await s.alice.peer.replay()
    expect((await s.alice.anchorStore.load())?.pending).toBeUndefined()
    expect(s.alice.peer.anchorEpoch()).toBe(2)
    expect(f.record()).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    expect(await canSend(s.alice)).toBe(true)
    expect(s.published).toHaveLength(1)
  })

  test.each([
    { kind: 'renew', replay: true, inFlight: [] },
    { kind: 'ledger', replay: undefined, inFlight: ['pending entry'] },
    { kind: 'ledger', replay: false, inFlight: [] },
    { kind: 'invite', replay: false, inFlight: [] },
    { kind: 'remove', replay: false, inFlight: [] },
  ] as const)(
    'an anchored recovery keeps the entries of a pending commit by its kind and replay flag: $kind $replay',
    async ({ kind, replay, inFlight }) => {
      const f = await refusedPeers()
      const { s } = f
      f.offers(1)
      await f.needAnchorRecovery()
      await s.alice.journal.put({
        replay,
        publishID: 'pending-commit',
        expectedHead: null,
        epoch: 1,
        kind,
        tokens: [],
        bodies: ['pending entry'],
        commit: new Uint8Array([1]),
        journal: new Uint8Array([2]),
      })
      const intents = vi.spyOn(s.alice.recoveryJournal, 'putIntent')
      await s.restart()
      await drainUntil({
        done: () => s.alice.mls.epoch() === 2,
        description: 'the recovery that ends the need',
      })
      expect(intents).toHaveBeenCalled()
      const kept = new Set(
        intents.mock.calls.flatMap(
          ([bytes]) => readOwedIntent(bytes)?.awaitingBootstrap?.entries ?? [],
        ),
      )
      expect([...kept].filter((entry) => entry === 'pending entry')).toEqual(inFlight)
    },
  )

  test('the needs of the anchored group stay', async () => {
    const f = await recoveryFlowFixture()
    await f.proofs.proveInstalled()
    const proof = f.savedProof()
    const state = f.mls.snapshot()
    f.mls.refuseNextRecoveryAdopt()
    expect(await f.flow.attempt(f.candidate)).toBe(false)
    expect(f.flow.isAdopting()).toBe(false)
    expect(f.savedProof()).toEqual(proof)
    expect(f.mls.snapshot()).toEqual(state)
    expect(f.freshRequests).toEqual([])
    expect(f.order.slice(f.order.indexOf('durableAdopt'))).toEqual([
      'durableAdopt',
      'releaseAnchor',
      'markAbandoned',
      'retryLater',
    ])
    expect(readOwedIntent(f.journal.intent())).toEqual({
      owed: ['already-owed'],
      inFlight: [owedEntry],
      awaitingBootstrap: null,
    })
    expect(f.peerState.awaitingBootstrap).toBeNull()
    expect(f.peerState.inFlightEntries).toEqual([owedEntry])
  })

  test.each([false, true])(
    'the flow keeps its candidate until the mark is known, applied=%s',
    async (applied) => {
      const f = await recoveryFlowFixture()
      f.mls.refuseNextRecoveryAdopt()
      const mark = f.journal.markAbandoned.bind(f.journal)
      vi.spyOn(f.journal, 'markAbandoned').mockImplementationOnce(async (params) => {
        if (applied) await mark(params)
        throw new Error(storageError)
      })
      await expect(f.flow.attempt(f.candidate)).rejects.toThrow(storageError)
      expect(f.flow.isAdopting()).toBe(true)
      expect(f.order).not.toContain('retryLater')
      expect(await f.flow.resume()).toBe(false)
      expect(f.flow.isAdopting()).toBe(false)
      expect(f.adopted).toHaveBeenCalledTimes(1)
      expect(f.order.filter((step) => step === 'retryLater')).toHaveLength(1)
      expect(f.freshRequests).toEqual([])
      expect(await f.flow.resume()).toBe(false)
      expect(f.order.filter((step) => step === 'retryLater')).toHaveLength(1)
    },
  )

  test('authorised catch-up still works after a refusal', async () => {
    const f = await recoveryFlowFixture({ distinctBranches: true })
    const member = f.bob.restart()
    await f.proofs.proveInstalled()
    f.mls.refuseNextRecoveryAdopt()
    expect(await f.flow.attempt(f.candidate)).toBe(false)
    const winner = await f.publishMemberCommit(member)
    expect(await f.walker.walk()).toBe(true)
    expect(f.applied).toEqual([winner])
    expect(f.mls.snapshot().lineage).toBe(member.snapshot().lineage)
  })
})
