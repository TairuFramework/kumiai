import { controlRecoveryClock, createMemoryRecoveryJournal, drainUntil } from '@kumiai/rpc-testing'
import { defineErrors } from '@sozai/error'
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'

import type { PendingAppFrame } from '../src/crypto.js'
import * as unroutedModule from '../src/directed.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent } from '../src/peer.js'
import { decodeOwedIntent, encodeOwedIntent } from '../src/recovery-record.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import {
  adoptJournalledBlob,
  buildLedgerCommit,
  buildRemoveCommit,
  type MakeMLSPeerOptions,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'

const StorageErrors = defineErrors('ST', { CONNECTION_DOWN: 'unavailable' })
const recoverySecret = new Uint8Array(32).fill(0x5d)
const members = ['alice', 'bob', 'carol', 'dave']
const owedEntry = 'role:carol=admin'
const READS = /^(get|getIntent|getCommitCursor|list|load|abandoned)$/
const MLS_READS = ['readEpoch', 'isLedgerComplete', 'getLedger'] as const

type Repeat = 'none' | 'same read' | 'next read'

function createFaults(losesReplies = false) {
  let position = 0
  let repeat: Repeat = 'none'
  let failing: string | undefined
  let failures = 0
  let ports = 0
  const check = (read: string): void => {
    const again =
      failures === 1 && (repeat === 'next read' || (repeat === 'same read' && read === failing))
    if (!again && (position === 0 || --position > 0)) return
    failing = read
    failures++
    if (failures > 1) repeat = 'none'
    throw StorageErrors.create('CONNECTION_DOWN')
  }
  const wrap = <Port extends object>(port: Port): Port => {
    const portID = ++ports
    return new Proxy(port, {
      get: (target, key, receiver) => {
        const value: unknown = Reflect.get(target, key, receiver)
        if (typeof value !== 'function' || READS.test(String(key)) === losesReplies) return value
        return async (...args: Array<unknown>) => {
          if (!losesReplies) check(`${portID}.${String(key)}`)
          const result: unknown = await Reflect.apply(value, target, args)
          if (losesReplies) check(`${portID}.${String(key)}`)
          return result
        }
      },
    })
  }
  return {
    wrap,
    wrapMLS: (mls: TestPeer['mls']): void => {
      if (losesReplies) return
      for (const name of MLS_READS) {
        const read: () => unknown = mls[name].bind(mls)
        vi.spyOn(mls, name).mockImplementation((async () => {
          check(`mls.${name}`)
          return await read()
        }) as never)
      }
    },
    failAt: (at: number, repeats: Repeat): void => {
      position = at
      repeat = repeats
      failures = 0
    },
    failures: () => failures,
  }
}

const isAppMessage = ({ topicID }: { topicID: string }) =>
  topicID ===
  protocolTopic({
    secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
    epoch: 1,
    protocol: 'chat',
  })

const awaitingIntent = () =>
  encodeOwedIntent({
    owed: [],
    awaitingBootstrap: {
      publishID: 'rejoin-commit',
      attemptID: 'rejoin',
      trigger: 'automatic',
      entries: [owedEntry],
    },
  })

function durableCrypto(wrap: <Port extends object>(port: Port) => Port = (port) => port) {
  const rows = new Map<string, PendingAppFrame>()
  return createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    pending: wrap({
      persistOpened: async (_state, record) => void rows.set(record.frame.id, record),
      list: async () => [...rows.values()],
      complete: async (id) => void rows.delete(id),
    }),
  })
}

async function advanceUntil(done: () => boolean, description: string) {
  let seconds = 0
  await drainUntil({
    description,
    done: async () => {
      if (done()) return true
      if (++seconds > 600) throw new Error(`Never reached: ${description}`)
      await vi.advanceTimersByTimeAsync(1000)
      return false
    },
  })
}

type ExpectAnswerParams = { from: TestPeer; at?: string }
async function expectAnswer({ from, at = 'at the end' }: ExpectAnswerParams) {
  const client = await from.peer.protocol('chat').to('bob')
  let answer: unknown
  void client.request('chat/echo', { param: { n: 1 } }).then(
    (value) => {
      answer = value
    },
    () => {},
  )
  await advanceUntil(() => answer != null, `the answer ${at}`)
  expect(answer).toEqual({ n: 1 })
}

type OpenParams = { hub: DurableFakeHub; options: MakeMLSPeerOptions }
function open({ hub, options }: OpenParams) {
  const events: Array<RecoveryEvent> = []
  const seen: Array<unknown> = []
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: {
      members,
      onRecovery: (event) => void events.push(event),
      handlers: {
        'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data),
        'chat/echo': ({ param }: { param: unknown }) => param,
      },
      ...options,
    },
  })
  onTestFinished(() => bob.peer.dispose())
  return { bob, events, seen }
}

describe('a pass over the group that fails', () => {
  beforeEach(() => {
    controlRecoveryClock()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
  })

  const cases = [false, true].flatMap((lost) =>
    (['none', 'same read', 'next read'] as const).flatMap((repeat) =>
      [false, true].flatMap((pending) =>
        [false, true].flatMap((missesCommit) =>
          [false, true].map((commits) => ({ lost, repeat, pending, missesCommit, commits })),
        ),
      ),
    ),
  )
  test.each(cases)(
    'ends complete at every step: lost reply $lost, repeat $repeat, pending $pending, missed commit $missesCommit, host commit $commits',
    async ({ lost, repeat, pending, missesCommit, commits }) => {
      let position = 0
      let reached = true
      while (reached) {
        position++
        const at = `at step ${position}`
        const hub = new DurableFakeHub()
        const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { members } })
        await alice.peer.replay()
        await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'missed' } })
        await advanceUntil(() => hub.published.some(isAppMessage), 'the missed message')
        if (missesCommit)
          await alice.peer.commit({
            build: buildRemoveCommit({ member: alice, victimDID: 'carol' }),
          })
        const faults = createFaults(lost)
        const recoveryJournal = createMemoryRecoveryJournal()
        await recoveryJournal.putIntent(awaitingIntent())
        faults.failAt(position, repeat)
        const { bob, events, seen } = open({
          hub,
          options: {
            anchorStore: faults.wrap(createMemoryAnchorStore()),
            journal: faults.wrap(createMemoryCommitJournal()),
            recoveryJournal: faults.wrap(recoveryJournal),
            appOutbox: faults.wrap(createMemoryAppOutbox()),
            appCursorStore: faults.wrap(createMemoryAppCursorStore()),
            ...(pending ? { crypto: durableCrypto(faults.wrap) } : {}),
          },
        })
        faults.wrapMLS(bob.mls)
        if (commits) {
          for (let turn = 0; turn < 200 && faults.failures() === 0; turn++)
            await vi.advanceTimersByTimeAsync(0)
          let settled = false
          void bob.peer
            .commit({ build: buildRemoveCommit({ member: bob, victimDID: 'dave' }) })
            .catch(() => {})
            .then(() => {
              settled = true
            })
          await advanceUntil(() => settled, `the host commit ${at}`)
        }
        const bootstrapped = () => events.filter((event) => event.phase === 'bootstrapped')
        await advanceUntil(() => seen.length > 0, `the message ${at}`)
        await advanceUntil(() => bootstrapped().length > 0, `the bootstrap ${at}`)
        await advanceUntil(() => bob.mls.epoch() === alice.mls.epoch(), `the epoch ${at}`)
        await advanceUntil(() => vi.getTimerCount() === 0, `the end of the timers ${at}`)
        await vi.advanceTimersByTimeAsync(300_000)
        const deliveries = lost ? seen.slice(0, 1) : seen
        expect(new Set(seen.map((value) => JSON.stringify(value))).size, at).toBe(1)
        expect(deliveries, at).toEqual([{ text: 'missed' }])
        expect(bootstrapped(), at).toEqual([expect.objectContaining({ attemptID: 'rejoin' })])
        expect(bob.mls.epoch(), at).toBeGreaterThanOrEqual(missesCommit ? 2 : 1)
        const intent = await recoveryJournal.getIntent()
        expect(intent && decodeOwedIntent(intent), at).toEqual({
          owed: [owedEntry],
          awaitingBootstrap: null,
        })
        expect(vi.getTimerCount(), at).toBe(0)
        await expectAnswer({ from: alice, at })
        reached = faults.failures() > 0
        await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
      }
      expect(position).toBeGreaterThan(lost ? 1 : 10)
    },
    120_000,
  )

  test('a second pass of the start that works does not leave the bootstrap open', async () => {
    const journal = createMemoryCommitJournal()
    const recoveryJournal = createMemoryRecoveryJournal()
    await recoveryJournal.putIntent(awaitingIntent())
    const get = journal.get.bind(journal)
    vi.spyOn(journal, 'get')
      .mockImplementationOnce(get)
      .mockRejectedValueOnce(StorageErrors.create('CONNECTION_DOWN'))
    const { events } = open({
      hub: new DurableFakeHub(),
      options: { crypto: durableCrypto(), journal, recoveryJournal },
    })
    await advanceUntil(() => events.length > 0, 'the bootstrap')
    expect(events).toEqual([expect.objectContaining({ phase: 'bootstrapped' })])
  })

  test('bootstrapped is sent once when the write that finishes the bootstrap loses its reply', async () => {
    const recoveryJournal = createMemoryRecoveryJournal()
    await recoveryJournal.putIntent(awaitingIntent())
    const put = recoveryJournal.putIntent.bind(recoveryJournal)
    vi.spyOn(recoveryJournal, 'putIntent').mockImplementationOnce(async (intent) => {
      await put(intent)
      throw StorageErrors.create('CONNECTION_DOWN')
    })
    const { events } = open({ hub: new DurableFakeHub(), options: { recoveryJournal } })
    await advanceUntil(() => events.length > 0, 'the bootstrap')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(events).toEqual([
      expect.objectContaining({ phase: 'bootstrapped', attemptID: 'rejoin' }),
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  test('a cursor retry stays when a host commit and the read after it fail too', async () => {
    const hub = new DurableFakeHub()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { members } })
    onTestFinished(() => alice.peer.dispose())
    await alice.peer.replay()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'missed' } })
    await advanceUntil(() => hub.published.some(isAppMessage), 'the missed message')
    const store = createMemoryAppCursorStore()
    const load = vi.spyOn(store, 'load').mockRejectedValue(StorageErrors.create('CONNECTION_DOWN'))
    const { bob, seen } = open({ hub, options: { appCursorStore: store } })
    await bob.peer.replay()
    const reads = load.mock.calls.length
    const readEpoch = bob.mls.readEpoch.bind(bob.mls)
    const epochRead = vi.spyOn(bob.mls, 'readEpoch').mockImplementation(async () => {
      if (load.mock.calls.length > reads) throw StorageErrors.create('CONNECTION_DOWN')
      return await readEpoch()
    })
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) }),
    ).rejects.toMatchObject({ category: 'unavailable' })
    expect(load.mock.calls.length).toBeGreaterThan(reads)
    load.mockRestore()
    epochRead.mockRestore()
    await advanceUntil(() => seen.length > 0, 'the missed message')
    expect(seen).toEqual([{ text: 'missed' }])
  })

  test('a peer whose new epoch could not be set up receives again after the retry', async () => {
    const hub = new DurableFakeHub()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { members } })
    onTestFinished(() => alice.peer.dispose())
    const changes: Array<unknown> = []
    const { bob } = open({
      hub,
      options: {
        handlers: { 'chat/changed': (ctx: { data: unknown }) => void changes.push(ctx.data) },
      },
    })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const original = unroutedModule.createUnroutedTagResponder
    const setUp = vi.spyOn(unroutedModule, 'createUnroutedTagResponder')
    let failures = 0
    setUp.mockImplementation((params) => {
      if (params.localDID === 'bob' && failures++ === 0)
        throw StorageErrors.create('CONNECTION_DOWN')
      return original(params)
    })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await advanceUntil(() => failures > 0, 'the failed setup')
    setUp.mockRestore()
    await vi.advanceTimersByTimeAsync(10_000)
    await alice.peer.protocol('chat').dispatch('chat/changed', { data: { text: 'after' } })
    await advanceUntil(() => changes.length > 0, 'the event')
    expect(changes).toEqual([{ text: 'after' }])
  })

  test('a peer answers on its new topics when the end of its own commit loses its reply', async () => {
    const hub = new DurableFakeHub()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { members } })
    onTestFinished(() => alice.peer.dispose())
    const journal = createMemoryCommitJournal()
    const { bob } = open({ hub, options: { journal } })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const clear = journal.clear.bind(journal)
    vi.spyOn(journal, 'clear').mockImplementationOnce(async (params) => {
      await clear(params)
      throw StorageErrors.create('CONNECTION_DOWN')
    })
    await expect(
      bob.peer.commit({ build: buildRemoveCommit({ member: bob, victimDID: 'carol' }) }),
    ).rejects.toMatchObject({ category: 'outcomeUnknown' })
    await advanceUntil(() => alice.mls.epoch() === 2, 'the epoch of the other member')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(vi.getTimerCount()).toBe(0)
    await expectAnswer({ from: alice })
  })

  test('a peer answers on its new topics when a replay that adopts its commit fails', async () => {
    const hub = new DurableFakeHub()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { members } })
    onTestFinished(() => alice.peer.dispose())
    const journal = createMemoryCommitJournal()
    const { bob } = open({
      hub,
      options: { journal, adoptJournalled: (blob) => adoptJournalledBlob(bob.mls, blob) },
    })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const publish = hub.publish.bind(hub)
    let lost = 0
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      const result = await publish(params)
      if (
        lost === 0 &&
        params.senderDID === 'bob' &&
        params.topicID === commitTopic(recoverySecret)
      ) {
        lost++
        throw StorageErrors.create('CONNECTION_DOWN')
      }
      return result
    })
    await expect(
      bob.peer.commit({ build: buildRemoveCommit({ member: bob, victimDID: 'carol' }) }),
    ).rejects.toMatchObject({ category: 'outcomeUnknown' })
    expect(lost).toBe(1)
    const clear = journal.clear.bind(journal)
    const cleared = vi.spyOn(journal, 'clear').mockImplementationOnce(async (params) => {
      await clear(params)
      throw StorageErrors.create('CONNECTION_DOWN')
    })
    await bob.peer.replay().catch(() => {})
    await advanceUntil(() => bob.mls.epoch() === 2, 'the adopted commit')
    expect(cleared).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)
    await expectAnswer({ from: alice })
  })

  test('a peer answers on its new topics when two reads fail after it applied a commit', async () => {
    const hub = new DurableFakeHub()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { members } })
    onTestFinished(() => alice.peer.dispose())
    const store = createMemoryAppCursorStore()
    const { bob } = open({ hub, options: { appCursorStore: store } })
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const readEpoch = bob.mls.readEpoch.bind(bob.mls)
    const load = store.load.bind(store)
    let failures = 0
    vi.spyOn(store, 'load').mockImplementation(async (...args) => {
      if (failures === 0 && (await readEpoch()) === 2) {
        failures = 1
        throw StorageErrors.create('CONNECTION_DOWN')
      }
      return await load(...args)
    })
    vi.spyOn(bob.mls, 'readEpoch').mockImplementation(async () => {
      if (failures === 1) {
        failures = 2
        throw StorageErrors.create('CONNECTION_DOWN')
      }
      return await readEpoch()
    })
    await alice.peer.commit({ build: buildRemoveCommit({ member: alice, victimDID: 'carol' }) })
    await advanceUntil(() => failures === 2, 'both failed reads')
    await vi.advanceTimersByTimeAsync(10_000)
    await expectAnswer({ from: alice })
  })

  test.each(['delivery', 'replay'] as const)(
    'a %s that waits for the ledger does not add a request to the retry',
    async (kind) => {
      const hub = new DurableFakeHub()
      const recovery = { timeoutMs: 4000, deadlineMs: 4000 }
      const { bob } = open({ hub, options: { recovery } })
      await bob.peer.replay()
      vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
      const requests = () =>
        hub.published.filter(
          ({ topicID, payload }) =>
            topicID === rendezvousTopic(recoverySecret) &&
            decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.ledgerRequest,
        ).length
      const deliver = () =>
        hub.publish({
          senderDID: 'alice',
          topicID: commitTopic(recoverySecret),
          retain: 'log',
          payload: new Uint8Array([0xff]),
        })
      const times: Array<number> = []
      const watch = async (tenths: number) => {
        for (let tenth = 0; tenth < tenths; tenth++) {
          await vi.advanceTimersByTimeAsync(100)
          for (let last = times.length; last < requests(); last++) times.push(elapsed / 10)
          elapsed++
        }
      }
      let elapsed = 0
      await deliver()
      await watch(45)
      expect(times).toHaveLength(1)
      if (kind === 'delivery') await deliver()
      else void bob.peer.replay()
      await watch(600)
      expect(times.length).toBeGreaterThan(4)
      const gaps = times.slice(2).map((time, index) => time - (times[index + 1] ?? 0))
      for (const gap of gaps) expect(gap).toBeGreaterThan(recovery.timeoutMs / 1000 + 0.85)
    },
  )

  test('an incomplete ledger is asked for once per retry although a read failed too', async () => {
    const hub = new DurableFakeHub()
    const journal = createMemoryCommitJournal()
    const recovery = { timeoutMs: 4000, deadlineMs: 4000 }
    const { bob } = open({ hub, options: { journal, recovery } })
    vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
    const requests = () =>
      hub.published.filter(
        ({ topicID, payload }) =>
          topicID === rendezvousTopic(recoverySecret) &&
          decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.ledgerRequest,
      ).length
    let started = false
    void bob.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { text: 'started' } })
      .then(() => {
        started = true
      })
    for (let step = 0; step < 100 && !started; step++) await vi.advanceTimersByTimeAsync(100)
    expect(started).toBe(true)
    const read = vi
      .spyOn(journal, 'get')
      .mockRejectedValueOnce(StorageErrors.create('CONNECTION_DOWN'))
    await hub.publish({
      senderDID: 'alice',
      topicID: commitTopic(recoverySecret),
      retain: 'log',
      payload: new Uint8Array([0xff]),
    })
    await drainUntil({ done: () => read.mock.calls.length > 0, description: 'the failed read' })
    const times: Array<number> = []
    let last = requests()
    for (let tenth = 0; tenth < 2000; tenth++) {
      await vi.advanceTimersByTimeAsync(100)
      for (; last < requests(); last++) times.push(tenth / 10)
    }
    expect(times.length).toBeGreaterThan(3)
    const gaps = times.slice(1).map((time, index) => time - (times[index] ?? 0))
    for (const gap of gaps) expect(gap).toBeGreaterThan(recovery.timeoutMs / 1000 + 0.85)
  })
})
