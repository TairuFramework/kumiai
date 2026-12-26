import {
  controlRecoveryClock,
  createMemoryRecoveryJournal,
  drainUntil,
  FakeHub,
  type MemoryRecoveryJournal,
} from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { expect, onTestFinished, vi } from 'vitest'

import type { AnchorSlot } from '../../src/anchor.js'
import type { JournalEntry } from '../../src/commit.js'
import type { PendingAppFrame } from '../../src/crypto.js'
import type { RecoveryEvent } from '../../src/peer.js'
import { encodeOwedIntent } from '../../src/recovery-record.js'
import { commitTopic } from '../../src/topic.js'
import { createMemoryAnchorStore } from './anchor.js'
import { createFakeCrypto } from './fake-crypto.js'
import { createMemoryCommitJournal } from './journal.js'
import { createMemoryGroupMLS, type MemoryGroupMLS } from './memory-group-mls.js'
import { makeMLSPeer, type TestPeer } from './peer.js'
import { readOwedIntent, readRecoveryRecord } from './recovery-record.js'

export const storageError = 'storage unavailable'
export const owedEntry = 'role:carol=admin'
export const flyingEntry = 'role:dave=admin'

export type StorageStep = 'slot' | 'putIntent' | 'get' | 'markAbandoned'
export type StorageFault = { step: StorageStep; applied: boolean }

export type RefusedRecoveryOptions = {
  epoch?: number
  responderEpoch?: number
  slot?: AnchorSlot
  commitEntry?: JournalEntry
  pendingFrame?: PendingAppFrame
}

type Stores = {
  recoveryJournal: MemoryRecoveryJournal
  anchorStore: ReturnType<typeof createMemoryAnchorStore>
  failAt: (fault: StorageFault) => void
}

function createStores(slot: AnchorSlot | undefined): Stores {
  let armed: StorageFault | undefined
  const call = async <TValue>(step: StorageStep, apply: () => Promise<TValue>): Promise<TValue> => {
    if (armed?.step !== step) return apply()
    const { applied } = armed
    armed = undefined
    if (applied) await apply()
    throw new Error(storageError)
  }
  const journal = createMemoryRecoveryJournal({
    intent: encodeOwedIntent({
      owed: [owedEntry],
      inFlight: [flyingEntry],
      awaitingBootstrap: null,
    }),
  })
  const anchors = createMemoryAnchorStore()
  if (slot != null) void anchors.save(slot)
  return {
    recoveryJournal: {
      ...journal,
      get: () => call('get', () => journal.get()),
      putIntent: (bytes) => call('putIntent', () => journal.putIntent(bytes)),
      markAbandoned: (params) => call('markAbandoned', () => journal.markAbandoned(params)),
    },
    anchorStore: {
      ...anchors,
      save: (next) => call('slot', () => anchors.save(next)),
    },
    failAt: (fault) => {
      armed = fault
    },
  }
}

function followRealTime(): () => Promise<void> {
  const startedAt = performance.now()
  let advancedMs = 0
  return async () => {
    const dueMs = Math.floor(performance.now() - startedAt) - advancedMs
    if (dueMs <= 0) return
    advancedMs += dueMs
    await vi.advanceTimersByTimeAsync(dueMs)
  }
}

export async function prepareRefusedRecovery(options: RefusedRecoveryOptions = {}) {
  controlRecoveryClock(5)
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0xc7)
  const recovery = { timeoutMs: 2000, deadlineMs: 20_000, getDelayMs: () => 0 }
  const peers: Array<TestPeer> = []
  onTestFinished(async () => {
    await Promise.all(peers.map(({ peer }) => peer.dispose()))
  })
  const members = ['alice', 'bob']
  const responder = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret,
    options: { members, recovery, epoch: options.responderEpoch },
  })
  peers.push(responder)
  await responder.peer.resync()

  const events: Array<RecoveryEvent> = []
  const accepts: Array<number> = []
  const stores = createStores(options.slot)
  const frames = options.pendingFrame == null ? [] : [options.pendingFrame]
  const crypto =
    options.pendingFrame == null
      ? undefined
      : createFakeCrypto({
          epoch: options.epoch ?? 1,
          localDID: 'bob',
          pending: {
            persistOpened: async () => {},
            list: async () => [...frames],
            complete: async (id) => {
              frames.splice(
                frames.findIndex(({ frame }) => frame.id === id),
                1,
              )
            },
          },
        })
  let onRefused: StorageFault | undefined
  const watch = (mls: MemoryGroupMLS): MemoryGroupMLS => {
    const apply = mls.applyRecovery.bind(mls)
    mls.applyRecovery = async (params) => {
      const pending = await apply(params)
      if (pending == null || 'renewalRequired' in pending) return pending
      const index = accepts.push(0) - 1
      return {
        ...pending,
        onAccepted: async () => {
          accepts[index] = (accepts[index] ?? 0) + 1
          try {
            await pending.onAccepted()
          } catch (error) {
            if (onRefused != null) stores.failAt(onRefused)
            onRefused = undefined
            throw error
          }
        },
      }
    }
    return mls
  }
  const start = (restartOf?: TestPeer, armed = false): TestPeer => {
    const mls =
      restartOf?.mls.restart({ onAdvance: (epoch) => restartOf.crypto.setEpoch(epoch) }) ??
      undefined
    const device = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        members,
        recovery,
        epoch: options.epoch,
        recoveryJournal: stores.recoveryJournal,
        anchorStore: stores.anchorStore,
        journal: restartOf?.journal ?? createMemoryCommitJournal({ slot: options.commitEntry }),
        onRecovery: (event) => {
          events.push(event)
        },
        ...(crypto == null ? {} : { crypto }),
        ...(restartOf == null ? {} : { restartOf }),
        ...(mls == null ? {} : { mls: watch(mls) }),
      },
    })
    if (mls == null) watch(device.mls)
    if (armed) device.mls.refuseNextRecoveryAdopt()
    peers.push(device)
    return device
  }
  const commits = () =>
    hub.published.filter(
      (message) => message.topicID === commitTopic(recoverySecret) && message.senderDID === 'bob',
    )
  const failures = () => events.filter((event) => event.phase === 'failed')
  const record = () => readRecoveryRecord(stores.recoveryJournal.record())
  const intent = () => readOwedIntent(stores.recoveryJournal.intent())
  return {
    hub,
    responder,
    events,
    accepts,
    frames,
    ...stores,
    failAfterRefusal: (fault: StorageFault) => {
      onRefused = fault
    },
    start,
    restart: async (previous: TestPeer) => {
      await previous.peer.dispose()
      return start(previous)
    },
    restartRefusing: async (previous: TestPeer) => {
      await previous.peer.dispose()
      return start(previous, true)
    },
    commits,
    failures,
    supersedeAll: () => {
      const seal = responder.mls.sealRecoveryVerdict.bind(responder.mls)
      vi.spyOn(responder.mls, 'sealRecoveryVerdict').mockImplementation(
        ({ request, verdict: { groupID, requestID, position, commitDigest } }) =>
          seal({
            request,
            verdict: { groupID, requestID, position, commitDigest, verdict: 'superseded' },
          }),
      )
    },
    silenceResponder: () => {
      const silenced = vi
        .spyOn(responder.mls, 'sealGroupInfo')
        .mockRejectedValue(new Error('no answer'))
      return () => silenced.mockRestore()
    },
    untilRecovered: (device: TestPeer) => {
      const advance = followRealTime()
      return drainUntil({
        done: async () => {
          await advance()
          return (
            events.at(-1)?.phase === 'succeeded' && device.mls.epoch() === responder.mls.epoch()
          )
        },
        description: 'a recovery succeeds',
      })
    },
    attempts: () => events.filter((event) => event.phase === 'started').length,
    settle: async <TValue>(attempt: Promise<TValue>): Promise<TValue> => {
      const advance = followRealTime()
      let settled = false
      const settle = () => {
        settled = true
      }
      void attempt.then(settle, settle)
      await drainUntil({
        done: async () => {
          if (!settled) await advance()
          return settled
        },
        description: 'the recovery attempt settles',
      })
      return attempt
    },
    record,
    intent,
    pause: async ({ ms, attempts }: { ms: number; attempts: number }) => {
      const started = () => events.filter((event) => event.phase === 'started').length
      const before = started()
      await vi.advanceTimersByTimeAsync(ms - 1)
      await new Promise((resolve) => setImmediate(resolve))
      expect(started()).toBe(before)
      await vi.advanceTimersByTimeAsync(1)
      await drainUntil({
        done: () => events.filter((event) => event.phase !== 'started').length >= attempts,
        description: `the end of attempt ${attempts}`,
      })
    },
    expectAbandoned: async (count: number) => {
      const stored = record()
      expect(stored).toMatchObject({ abandoned: true, position: expect.any(String) })
      const identities = await stores.recoveryJournal.abandoned()
      expect(new Set(identities.map(({ identity }) => toB64U(identity))).size).toBe(count)
      expect(identities).toContainEqual({
        position: stored?.position,
        identity: stored?.identity,
      })
      expect(intent()).toMatchObject({
        owed: [owedEntry],
        inFlight: [flyingEntry],
        awaitingBootstrap: null,
      })
    },
  }
}

export type RefusedRecovery = Awaited<ReturnType<typeof prepareRefusedRecovery>>

export async function canSend(device: TestPeer): Promise<boolean> {
  return device.peer
    .protocol('chat')
    .dispatch('chat/changed', { data: { text: 'after' } })
    .then(
      () => true,
      () => false,
    )
}

export function requiredSlot(epoch: number): AnchorSlot {
  return {
    anchor: { epoch, secret: new Uint8Array(32).fill(0x51) },
    proved: null,
    pending: {
      epochBefore: epoch + 4,
      epochAfter: epoch + 5,
      rosterBefore: ['alice', 'bob'],
      admissionsBefore: [],
      forced: true,
      advance: 'earlier-advance',
    },
  }
}

export function journalledCommit(epoch: number): JournalEntry {
  const author = createMemoryGroupMLS({ epoch, localDID: 'bob', members: ['alice', 'bob'] })
  const commit = author.buildCommit([])
  return {
    publishID: 'waiting-commit',
    expectedHead: null,
    epoch,
    commit,
    tokens: [],
    bodies: [],
    kind: 'ledger',
    journal: commit,
  }
}
