import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { LogHub } from '@kumiai/hub-tunnel'
import {
  controlRecoveryClock,
  createMemoryRecoveryJournal,
  drainUntil,
  FakeHub,
} from '@kumiai/rpc-testing'
import { fromUTF, toUTF } from '@sozai/codec'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { JournalEntry } from '../src/commit.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { HubActivationError, LogClosedError } from '../src/errors.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent } from '../src/peer.js'
import {
  decodeRecoveryConfirmRequest,
  encodeRecoveryRequest,
  encodeRecoveryVerdict,
} from '../src/recovery.js'
import { encodeOwedIntent } from '../src/recovery-record.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, type FakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import {
  createMemoryGroupMLS,
  memoryEntryID,
  memoryLedgerHead,
  sealMemoryRecoveryVerdict,
} from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import {
  buildLedgerCommit,
  type MakeMLSPeerOptions,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'
import { readOwedIntent, readRecoveryRecord } from './fixtures/recovery-record.js'
import { deferred } from './fixtures/single-connection-host.js'
import { prepareUnconfirmedRecovery } from './fixtures/unconfirmed-recovery.js'

const secret = new Uint8Array(32).fill(0x6c)
const members = ['alice', 'bob', 'carol']
const recovery = { timeoutMs: 120, getDelayMs: () => 5, deadlineMs: 600 }
const CLOSING = 'hub=other'
const commits = commitTopic(secret)
const rendezvous = rendezvousTopic(secret)
const chatTopic = (epoch: number) =>
  protocolTopic({
    secret: fakeEpochSecret({ epoch, label: APP_TOPIC_LABEL }),
    epoch,
    protocol: 'chat',
  })

type Gate = { closed: boolean }
type MemberParams = {
  hub: LogHub
  did?: string
  options?: MakeMLSPeerOptions
  open?: boolean
}
type Member = TestPeer & { gate: Gate; events: Array<RecoveryEvent> }

function member({ hub, did = 'alice', options = {}, open = false }: MemberParams): Member {
  const gate: Gate = { closed: false }
  const events: Array<RecoveryEvent> = []
  const created: TestPeer = makeMLSPeer({
    hub,
    localDID: did,
    recoverySecret: secret,
    options: {
      members,
      recovery,
      onRecovery: (event) => {
        events.push(event)
      },
      ...(open ? {} : { isLogClosed: () => gate.closed || created.mls.fold().has('hub') }),
      ...options,
    },
  })
  onTestFinished(() => created.peer.dispose())
  return { ...created, gate, events }
}

function labelOf(params: { topicID: string; payload?: Uint8Array }): string {
  if (params.topicID === commits) return 'commit'
  if (params.topicID !== rendezvous) return 'app'
  if (params.payload == null) return 'rendezvous'
  const { kind } = decodeHandshakeFrame(params.payload)
  const name = Object.entries(HANDSHAKE_KIND).find(([, value]) => value === kind)?.[0]
  return name ?? 'rendezvous'
}

type Watch = { calls: () => Array<string>; count: (call: string) => number; reset: () => void }

function watch(hub: FakeHub, did = 'alice'): Watch {
  let calls: Array<string> = []
  const publish = hub.publish.bind(hub)
  const fetch = hub.fetchTopic.bind(hub)
  vi.spyOn(hub, 'publish').mockImplementation((params) => {
    if (params.senderDID === did) calls.push(`publish:${labelOf(params)}`)
    return publish(params)
  })
  vi.spyOn(hub, 'fetchTopic').mockImplementation((params) => {
    if (params.subscriberDID === did) calls.push(`fetch:${labelOf(params)}`)
    return fetch(params)
  })
  return {
    calls: () => [...calls],
    count: (call) => calls.filter((entry) => entry === call).length,
    reset: () => {
      calls = []
    },
  }
}

const closingCommit = (hub: FakeHub, epoch = 1, ledgerBefore: Array<string> = []) =>
  publishCommit({
    hub,
    senderDID: 'bob',
    recoverySecret: secret,
    epoch,
    ledgerBefore,
    entries: [CLOSING],
  })

const senders = new WeakMap<FakeHub, FakeCrypto>()

const posted = async (hub: FakeHub, text: string) => {
  const topicID = chatTopic(1)
  const sender = senders.get(hub) ?? createFakeCrypto({ epoch: 1, localDID: 'bob' })
  senders.set(hub, sender)
  return hub.publish({
    senderDID: 'bob',
    topicID,
    retain: 'log',
    payload: await sender.wrap({
      bytes: fromUTF(
        JSON.stringify({ v: 2, payload: { typ: 'event', prc: 'chat/posted', data: { text } } }),
      ),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    }),
  })
}

function incompleteMLS(tokens: Array<string>, crypto = createFakeCrypto({ localDID: 'alice' })) {
  const base = createMemoryGroupMLS({
    recoverySecret: secret,
    epoch: 1,
    localDID: 'alice',
    members,
  })
  const mls = createMemoryGroupMLS({
    restore: { ...base.snapshot(), ledgerHead: memoryLedgerHead(tokens.map(memoryEntryID)) },
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  return { crypto, mls }
}

function completeMLS(tokens: Array<string>, did = 'bob') {
  const crypto = createFakeCrypto({ localDID: did })
  const base = createMemoryGroupMLS({ recoverySecret: secret, epoch: 1, localDID: did, members })
  const ids = tokens.map(memoryEntryID)
  const mls = createMemoryGroupMLS({
    restore: {
      ...base.snapshot(),
      ledger: ids,
      ledgerHead: memoryLedgerHead(ids),
      bodies: tokens.map((token) => [memoryEntryID(token), token]),
    },
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  return { crypto, mls }
}

async function anchorAwaitingRecovery() {
  const anchorStore = createMemoryAnchorStore()
  await anchorStore.save({
    anchor: { secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }), epoch: 1 },
    proved: null,
    pending: { epochBefore: 90, epochAfter: 91, rosterBefore: [], forced: false, advance: 'x' },
  })
  return anchorStore
}

type JournalSlotParams = { epoch: number; accepted?: boolean; tokens?: Array<string> }

function journalSlot({
  epoch,
  accepted = false,
  tokens = ['role:carol=admin'],
}: JournalSlotParams) {
  const mls = createMemoryGroupMLS({ recoverySecret: secret, epoch, localDID: 'alice', members })
  const commit = mls.buildCommit(tokens)
  const slot: JournalEntry = {
    publishID: 'own-attempt',
    expectedHead: null,
    epoch,
    commit,
    tokens: [],
    bodies: tokens,
    kind: 'ledger',
    journal: commit,
    ...(accepted ? { acceptedAs: '000000000009' } : {}),
  }
  return slot
}

async function settled(promise: Promise<unknown>): Promise<unknown> {
  let done = false
  const outcome = promise.then(
    (value) => value,
    (error: unknown) => error,
  )
  void outcome.then(() => {
    done = true
  })
  await drainUntil({ done: () => done, description: 'promise settled' })
  return outcome
}

const closedFailures = (events: Array<RecoveryEvent>) =>
  events.filter((event) => event.phase === 'failed' && event.reason === 'log-closed')
const failures = (events: Array<RecoveryEvent>) => events.filter(({ phase }) => phase === 'failed')
const closeNow = async (target: Member) => {
  target.gate.closed = true
  await target.peer.resync()
}

describe('the commit walk of a closed log', { concurrent: false }, () => {
  test('stops at the closing commit, inside the page and before the next one', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const { sequenceID } = await closingCommit(hub)
    for (const epoch of [2, 3])
      await publishCommit({ hub, senderDID: 'bob', recoverySecret: secret, epoch })
    for (let index = 0; index < 100; index += 1)
      await hub.publish({
        senderDID: 'bob',
        topicID: commits,
        payload: new Uint8Array([0]),
        retain: 'log',
      })
    const calls = watch(hub)
    const alice = member({ hub })
    await alice.peer.resync()
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.seen()).toBe(1)
    expect((await alice.appOutbox.getCommitCursor())?.position).toBe(sequenceID)
    expect(calls.count('fetch:commit')).toBe(1)
    await publishCommit({ hub, senderDID: 'bob', recoverySecret: secret, epoch: 2 })
    await alice.peer.resync()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(alice.mls.epoch()).toBe(2)
    expect(calls.count('fetch:commit')).toBe(1)
    expect(alice.peer.anchorEpoch()).toBe(1)
  })

  test('reads no further page when the last commit of a full page closed the log', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    for (let index = 0; index < 99; index += 1)
      await hub.publish({
        senderDID: 'bob',
        topicID: commits,
        payload: new Uint8Array([0]),
        retain: 'log',
      })
    await closingCommit(hub)
    await publishCommit({ hub, senderDID: 'bob', recoverySecret: secret, epoch: 2 })
    const calls = watch(hub)
    const alice = member({ hub })
    await alice.peer.resync()
    expect(alice.mls.epoch()).toBe(2)
    expect(calls.count('fetch:commit')).toBe(1)
  })
})

describe('an own commit on a closed log', { concurrent: false }, () => {
  test('is refused before its build', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    await closingCommit(hub)
    const calls = watch(hub)
    const alice = member({ hub, options: { anchorStore: await anchorAwaitingRecovery() } })
    alice.gate.closed = true
    const onBuild = vi.fn()
    await expect(
      alice.peer.commit({
        build: buildLedgerCommit({ member: alice, tokens: [], options: { onBuild } }),
      }),
    ).rejects.toMatchObject({ name: 'LogClosedError', code: 'KM06', reason: 'LOG_CLOSED' })
    await alice.peer.resync()
    await expect(
      alice.peer.commit({
        build: buildLedgerCommit({ member: alice, tokens: [], options: { onBuild } }),
      }),
    ).rejects.toBeInstanceOf(LogClosedError)
    expect(onBuild).not.toHaveBeenCalled()
    expect(calls.calls()).toEqual([])
  })

  test('is refused when its ledger check closes the log', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const alice = member({ hub })
    await alice.peer.resync()
    const calls = watch(hub)
    const complete = alice.mls.isLedgerComplete.bind(alice.mls)
    vi.spyOn(alice.mls, 'isLedgerComplete').mockImplementation(async () => {
      alice.gate.closed = true
      return complete()
    })
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) }),
    ).rejects.toBeInstanceOf(LogClosedError)
    expect(calls.calls()).toEqual([])
  })

  test('is discarded without a journal write when the log closes during its build', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const alice = member({ hub })
    await alice.peer.resync()
    const calls = watch(hub)
    const onDiscarded = vi.fn()
    const build = buildLedgerCommit({
      member: alice,
      tokens: ['role:carol=admin'],
      options: {
        onBuild: () => {
          alice.gate.closed = true
        },
      },
    })
    await expect(
      alice.peer.commit({ build: async () => ({ ...(await build()), onDiscarded }) }),
    ).rejects.toBeInstanceOf(LogClosedError)
    expect(alice.journal.puts()).toBe(0)
    expect(calls.count('publish:commit')).toBe(0)
    expect(onDiscarded).toHaveBeenCalledTimes(1)
  })

  test('is refused after it lost the head race against the closing commit', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const alice = member({ hub })
    await alice.peer.resync()
    const publish = hub.publish.bind(hub)
    let closing: { sequenceID: string } | undefined
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && params.topicID === commits)
        closing ??= await closingCommit(hub)
      return publish(params)
    })
    const clear = vi.spyOn(alice.journal, 'clear')
    const onBuild = vi.fn()
    await expect(
      alice.peer.commit({
        build: buildLedgerCommit({ member: alice, tokens: [], options: { onBuild } }),
      }),
    ).rejects.toBeInstanceOf(LogClosedError)
    expect(onBuild).toHaveBeenCalledTimes(1)
    expect(clear.mock.calls.map(([params]) => params.outcome)).toEqual(['rebuilding'])
    expect(alice.mls.epoch()).toBe(2)
    expect((await alice.appOutbox.getCommitCursor())?.position).toBe(closing?.sequenceID)
  })

  test('finishes when it closes the log itself', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const alice = member({ hub })
    await alice.peer.resync()
    const clear = vi.spyOn(alice.journal, 'clear')
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [CLOSING] }) }),
    ).resolves.toEqual({})
    expect(clear.mock.calls.map(([params]) => params.outcome)).toEqual(['installed'])
    expect(alice.mls.epoch()).toBe(2)
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) }),
    ).rejects.toBeInstanceOf(LogClosedError)
    await expect(alice.peer.leaveLog({ read: false })).resolves.toEqual({})
  })
})

describe('starting closed', { concurrent: false }, () => {
  const rows = [false, true].flatMap((accepted) =>
    [4, 5, 6].flatMap((handle) =>
      [false, true].map((anchorPending) => ({ accepted, handle, anchorPending })),
    ),
  )
  test.each(rows)(
    'settles an attempt of epoch 5: accepted=$accepted handle=$handle anchor recovery=$anchorPending',
    async ({ accepted, handle, anchorPending }) => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const calls = watch(hub)
      const slot = journalSlot({ epoch: 5, accepted })
      const journal = createMemoryCommitJournal({ slot })
      const clear = vi.spyOn(journal, 'clear')
      const appOutbox = createMemoryAppOutbox()
      const cursor = { source: 'loopback:test', position: '000000000007', epoch: handle }
      await appOutbox.putCommitCursor(cursor)
      const adoptJournalled = vi.fn()
      const alice = member({
        hub,
        options: {
          epoch: handle,
          journal,
          appOutbox,
          adoptJournalled,
          isLogClosed: () => true,
          ...(anchorPending ? { anchorStore: await anchorAwaitingRecovery() } : {}),
        },
      })
      await alice.peer.resync()
      const installed = accepted && handle === 6
      expect(clear.mock.calls).toEqual([
        [{ publishID: 'own-attempt', outcome: installed ? 'installed' : 'lost' }],
      ])
      expect(journal.slot()).toBeNull()
      expect(await alice.peer.leaveLog({ read: false })).toEqual(
        installed
          ? {}
          : { lost: { kind: 'ledger', tokens: ['role:carol=admin'], journal: slot.journal } },
      )
      expect(await appOutbox.getCommitCursor()).toEqual(cursor)
      expect(adoptJournalled).not.toHaveBeenCalled()
      expect(alice.mls.epoch()).toBe(handle)
      expect(calls.calls()).toEqual([])
    },
  )

  test('needs no hub fetch, also when the hub never answers', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    await posted(hub, 'unread')
    const fetch = vi.spyOn(hub, 'fetchTopic').mockImplementation(() => new Promise(() => {}))
    const publish = vi.spyOn(hub, 'publish')
    const alice = member({ hub, options: { isLogClosed: () => true } })
    await expect(alice.peer.leaveLog({ read: false })).resolves.toEqual({})
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetch).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })

  test('hands stored messages to their handlers without a fetch', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const calls = watch(hub)
    const record: PendingAppFrame = {
      frame: {
        id: 'stored',
        topicID: chatTopic(1),
        protocol: 'chat',
        segment: 1,
        position: '000000000001',
      },
      payload: fromUTF(
        JSON.stringify({
          payload: { typ: 'event', prc: 'chat/posted', data: { text: 'stored' } },
        }),
      ),
      senderDID: 'bob',
    }
    const stored = new Map([[record.frame.id, record]])
    const received: Array<unknown> = []
    member({
      hub,
      options: {
        isLogClosed: () => true,
        crypto: createFakeCrypto({
          localDID: 'alice',
          pending: {
            persistOpened: async () => {},
            list: async () => [...stored.values()],
            complete: async (id) => {
              stored.delete(id)
            },
          },
        }),
        handlers: { 'chat/posted': (ctx: { data: unknown }) => received.push(ctx.data) },
      },
    })
    await drainUntil({ done: () => stored.size === 0, description: 'stored message handled' })
    expect(received).toEqual([{ text: 'stored' }])
    expect(calls.calls()).toEqual([])
  })

  test('does not heal a stranded cursor', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const calls = watch(hub)
    const appOutbox = createMemoryAppOutbox()
    await appOutbox.putCommitCursor({
      source: 'loopback:test',
      position: null,
      epoch: 1,
      stranded: true,
    })
    const alice = member({ hub, options: { appOutbox, isLogClosed: () => true } })
    await alice.peer.resync()
    await expect(alice.peer.recover()).rejects.toBeInstanceOf(LogClosedError)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(alice.events).toEqual([])
    expect(calls.calls()).toEqual([])
  })
})

describe('logged messages on a closed log', { concurrent: false }, () => {
  test('a message sent while closed stays in the outbox', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const calls = watch(hub)
    const alice = member({ hub, options: { isLogClosed: () => true } })
    await alice.peer.resync()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'held' } })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await alice.appOutbox.list()).toHaveLength(1)
    expect(calls.calls()).toEqual([])
  })

  test('a message that lands after the closing commit goes out once on the next log', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const alice = member({ hub })
    await alice.peer.resync()
    const publish = hub.publish.bind(hub)
    let sent = 0
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID !== 'alice' || labelOf(params) !== 'app') return publish(params)
      sent += 1
      await closingCommit(hub)
      return publish(params)
    })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'late' } })
    await drainUntil({ done: () => alice.mls.epoch() === 2, description: 'closing commit applied' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sent).toBe(1)
    expect(await alice.appOutbox.list()).toHaveLength(1)
    await expect(alice.peer.leaveLog({ read: false })).resolves.toEqual({})
    await alice.peer.dispose()
    await alice.peer.drained()

    const next = new FakeHub()
    const calls = watch(next)
    await alice.appOutbox.putCommitCursor(null)
    const moved = member({
      hub: next,
      open: true,
      options: { restartOf: alice, logSource: 'next' },
    })
    await moved.peer.resync()
    await drainUntil({
      done: async () => {
        await vi.advanceTimersByTimeAsync(1000)
        return (await moved.appOutbox.list()).length === 0
      },
      description: 'message proven on the next log',
    })
    expect(calls.count('publish:app')).toBe(1)
    expect(sent).toBe(1)
  })

  test('the closing commit ends the last probe of a running pass', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const alice = member({ hub })
    await alice.peer.resync()
    const fetch = hub.fetchTopic.bind(hub)
    let probes = 0
    vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
      const result = await fetch(params)
      if (params.subscriberDID === 'alice' && params.limit === 1 && ++probes === 2)
        alice.gate.closed = true
      return result
    })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'unproven' } })
    await drainUntil({ done: () => probes === 2, description: 'last probe' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(probes).toBe(2)
    expect(await alice.appOutbox.list()).toHaveLength(1)
  })

  test('the last check before a publication asks the host again', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const store = createMemoryAppOutbox()
    let armed = false
    let asked = 0
    const alice = member({
      hub,
      options: {
        isLogClosed: () => armed && ++asked > 1,
        appOutbox: {
          ...store,
          put: async (entry) => {
            await store.put(entry)
            armed = entry.lastAttempt != null
          },
        },
      },
    })
    await alice.peer.resync()
    const calls = watch(hub)
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'last check' } })
    await drainUntil({ done: () => asked > 1, description: 'second question to the host' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls.count('publish:app')).toBe(0)
    expect(await store.list()).toHaveLength(1)
  })

  test('a message proven before the close is removed', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const store = createMemoryAppOutbox()
    let removals = 0
    const alice = member({
      hub,
      options: {
        appOutbox: {
          ...store,
          remove: async (seq) => {
            if (++removals === 1) throw new Error('disk unavailable')
            await store.remove(seq)
          },
        },
      },
    })
    await alice.peer.resync()
    const calls = watch(hub)
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'proven' } })
    await drainUntil({ done: () => removals === 1, description: 'first removal' })
    await closingCommit(hub)
    await drainUntil({ done: () => alice.mls.epoch() === 2, description: 'closing commit applied' })
    calls.reset()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await store.list()).toEqual([])
    expect(calls.calls()).toEqual([])
  })
})

describe('a logged frame that arrives on a closed log', { concurrent: false }, () => {
  const listen = () => {
    const received: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => received.push(ctx.data) }
    return { received, handlers }
  }

  test.each([true, false])('starts no fetch, read=%s', async (read) => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const { received, handlers } = listen()
    const alice = member({ hub, options: { handlers } })
    await alice.peer.resync()
    await closeNow(alice)
    const calls = watch(hub)
    const save = vi.spyOn(alice.appCursorStore, 'save')
    await posted(hub, 'late')
    await drainUntil({ done: () => received.length > 0, description: 'live delivery' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls.calls()).toEqual([])
    await expect(alice.peer.leaveLog({ read })).resolves.toEqual({})
    expect(calls.count('fetch:app') > 0).toBe(read)
    expect(save.mock.calls.length > 0).toBe(read)
    expect(received).toEqual([{ text: 'late' }])
  })

  test('starts no fetch during a closed start and is delivered once', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const calls = watch(hub)
    const { received, handlers } = listen()
    await posted(hub, 'before subscription')
    const subscribe = hub.subscribe.bind(hub)
    let sent = false
    vi.spyOn(hub, 'subscribe').mockImplementation(async (params) => {
      const result = await subscribe(params)
      if (!sent && params.subscriberDID === 'alice' && params.topicID === chatTopic(1)) {
        sent = true
        await posted(hub, 'during start')
      }
      return result
    })
    const alice = member({ hub, options: { handlers, isLogClosed: () => true } })
    await drainUntil({ done: () => received.length > 0, description: 'live delivery' })
    await alice.peer.resync()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sent).toBe(true)
    expect(calls.calls()).toEqual([])
    await expect(alice.peer.leaveLog({ read: true })).resolves.toEqual({})
    expect(received).toEqual([{ text: 'during start' }, { text: 'before subscription' }])
  })

  test('a sync that was queued or paging before the close stops', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const { received, handlers } = listen()
    const alice = member({ hub, options: { handlers } })
    await alice.peer.resync()
    const entered = deferred<void>()
    const release = deferred<void>()
    const fetch = hub.fetchTopic.bind(hub)
    let fetches = 0
    vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
      if (params.subscriberDID !== 'alice' || params.topicID !== chatTopic(1)) return fetch(params)
      fetches += 1
      if (fetches === 1) {
        entered.resolve()
        await release.promise
      }
      return fetch({ ...params, limit: 1 })
    })
    await posted(hub, 'first')
    await entered.promise
    await posted(hub, 'second')
    await posted(hub, 'third')
    await drainUntil({ done: () => received.length === 3, description: 'live delivery' })
    alice.gate.closed = true
    release.resolve()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetches).toBe(1)
    await expect(alice.peer.leaveLog({ read: true })).resolves.toEqual({})
    expect(received).toEqual([{ text: 'first' }, { text: 'second' }, { text: 'third' }])
  })
})

describe('leaving a closed log', { concurrent: false }, () => {
  test('is refused while the log is open', async () => {
    controlRecoveryClock(5)
    const alice = member({ hub: new FakeHub() })
    await expect(alice.peer.leaveLog({ read: false })).rejects.toMatchObject({
      code: 'KM02',
      reason: 'LOG_NOT_CLOSED',
    })
    const plain = member({ hub: new FakeHub(), open: true })
    await expect(plain.peer.leaveLog({ read: false })).rejects.toMatchObject({
      code: 'KM02',
      reason: 'LOG_NOT_CLOSED',
    })
  })

  test('returns every held entry once, without those of the current ledger', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const held = 'role:carol=member'
    const recoveryJournal = createMemoryRecoveryJournal({
      intent: encodeOwedIntent({
        owed: ['a=1', 'shared=1', held],
        inFlight: ['c=1', 'shared=1', held],
        awaitingBootstrap: {
          publishID: 'earlier',
          attemptID: 'earlier-attempt',
          trigger: 'automatic',
          entries: ['b=1', 'shared=1', held],
        },
      }),
    })
    const alice = member({
      hub,
      options: { ...completeMLS([held], 'alice'), recoveryJournal, isLogClosed: () => true },
    })
    const { reenact } = await alice.peer.leaveLog({ read: false })
    expect([...(reenact ?? [])].sort()).toEqual(['a=1', 'b=1', 'c=1', 'shared=1'])
    const intent = readOwedIntent(recoveryJournal.intent())
    expect([...(intent?.owed ?? [])].sort()).toEqual(['a=1', 'b=1', 'c=1', 'shared=1'])
    expect(intent?.awaitingBootstrap).toBeNull()
    expect(intent?.inFlight).toBeUndefined()
    expect(alice.events.map(({ phase }) => phase)).toEqual(['bootstrapped'])
    expect(await alice.peer.leaveLog({ read: false })).toEqual({})
  })

  test('returns entries that only a candidate in memory held', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const bob = member({ hub, did: 'bob', open: true })
    await bob.peer.resync()
    const journal = createMemoryCommitJournal({
      slot: journalSlot({ epoch: 1, tokens: ['memory=1'] }),
    })
    const alice = member({ hub, options: { journal, anchorStore: await anchorAwaitingRecovery() } })
    const publish = hub.publish.bind(hub)
    let asked = 0
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && labelOf(params) === 'recoveryConfirmRequest') {
        asked += 1
        return { sequenceID: '999999999999' }
      }
      return publish(params)
    })
    await drainUntil({ done: () => asked > 0, description: 'confirmation awaited' })
    await closeNow(alice)
    const result = await alice.peer.leaveLog({ read: false })
    expect(result.lost).toMatchObject({ kind: 'ledger', tokens: ['memory=1'] })
    expect(result.reenact).toEqual(['memory=1'])
    expect(readOwedIntent(alice.recoveryJournal.intent())?.owed).toEqual(['memory=1'])
  })

  test.each([false, true])(
    'rejects when the commit journal clear fails, applied=%s, and works again',
    async (applied) => {
      controlRecoveryClock(5)
      const slot = journalSlot({ epoch: 1 })
      const inner = createMemoryCommitJournal({ slot })
      let refuse = true
      const alice = member({
        hub: new FakeHub(),
        options: {
          isLogClosed: () => true,
          journal: {
            ...inner,
            clear: async (params) => {
              if (applied || !refuse) await inner.clear(params)
              if (refuse) throw new Error('clear refused')
            },
          },
        },
      })
      if (!applied) {
        await expect(alice.peer.leaveLog({ read: false })).rejects.toThrow('clear refused')
        expect(inner.slot()).toMatchObject({ publishID: slot.publishID })
      } else {
        await alice.peer.resync()
        expect(inner.slot()).toBeNull()
      }
      refuse = false
      expect((await alice.peer.leaveLog({ read: false })).lost).toMatchObject({
        kind: 'ledger',
        tokens: ['role:carol=admin'],
      })
      expect(inner.slot()).toBeNull()
    },
  )

  const waitingCandidate = async () => {
    const gate = { closed: false }
    const s = await prepareUnconfirmedRecovery({ isLogClosed: () => gate.closed })
    const attempt = s.alice.peer.recover().catch((error: unknown) => error)
    await drainUntil({ done: () => s.confirmations() > 0, description: 'confirmation awaited' })
    gate.closed = true
    await s.alice.peer.resync()
    expect(await attempt).toBeInstanceOf(LogClosedError)
    return s
  }

  test.each([false, true])(
    'rejects when the recovery record clear fails, applied=%s, and works again',
    async (applied) => {
      const { alice } = await waitingCandidate()
      alice.recoveryJournal.crashAt({ method: 'clear', applied })
      await expect(alice.peer.leaveLog({ read: false })).rejects.toThrow('Recovery journal crashed')
      expect(alice.recoveryJournal.record() == null).toBe(applied)
      alice.recoveryJournal.revive()
      await expect(alice.peer.leaveLog({ read: false })).resolves.toEqual({})
      expect(alice.recoveryJournal.record()).toBeNull()
      expect(alice.recoveryJournal.intent()).toBeNull()
    },
  )

  test.each(['record', 'intent'] as const)('rejects on a corrupt %s and keeps it', async (kind) => {
    controlRecoveryClock(5)
    const held = 'role:carol=member'
    const broken = new Uint8Array([99])
    const record = {
      publishID: 'broken',
      identity: new Uint8Array(32),
      content: broken,
      position: null,
      fingerprint: null,
      abandoned: false,
    }
    const recoveryJournal = createMemoryRecoveryJournal(
      kind === 'record'
        ? { record, intent: encodeOwedIntent({ owed: ['a=1', held], awaitingBootstrap: null }) }
        : { intent: broken },
    )
    const alice = member({
      hub: new FakeHub(),
      options: {
        ...(kind === 'record' ? completeMLS([held], 'alice') : incompleteMLS(['missing=1'])),
        recoveryJournal,
        isLogClosed: () => true,
      },
    })
    await expect(alice.peer.leaveLog({ read: false })).rejects.toThrow()
    await expect(alice.peer.leaveLog({ read: false })).rejects.toThrow()
    if (kind === 'record') {
      expect(recoveryJournal.record()).toEqual(record)
      await recoveryJournal.clear('broken')
    } else {
      expect(recoveryJournal.intent()).toEqual(broken)
      await recoveryJournal.putIntent(
        encodeOwedIntent({
          owed: ['a=1'],
          inFlight: ['c=1'],
          awaitingBootstrap: {
            publishID: 'earlier',
            attemptID: 'earlier-attempt',
            trigger: 'automatic',
            entries: ['b=1'],
          },
        }),
      )
    }
    const { reenact } = await alice.peer.leaveLog({ read: false })
    expect([...(reenact ?? [])].sort()).toEqual(kind === 'record' ? ['a=1'] : ['a=1', 'b=1', 'c=1'])
  })

  test('replay settles a closed log too', async () => {
    const s = await waitingCandidate()
    await expect(s.alice.peer.replay()).resolves.toEqual({})
    expect(s.alice.recoveryJournal.record()).toBeNull()
  })

  test('waits for a logged submission that is under way', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const alice = member({ hub })
    await alice.peer.resync()
    const entered = deferred<void>()
    const release = deferred<void>()
    const publish = hub.publish.bind(hub)
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && labelOf(params) === 'app') {
        entered.resolve()
        await release.promise
      }
      return publish(params)
    })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'under way' } })
    await entered.promise
    alice.gate.closed = true
    let left = false
    const leaving = alice.peer.leaveLog({ read: false }).then(() => {
      left = true
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(left).toBe(false)
    release.resolve()
    await leaving
    expect(await alice.appOutbox.list()).toHaveLength(1)
  })

  test.each(['commit journal', 'intent', 'record', 'bootstrap intent'] as const)(
    'a crash after the %s write can be repeated on the same stores',
    async (write) => {
      const s = await waitingCandidate()
      await s.alice.peer.dispose()
      const { recoveryJournal } = s.alice
      await recoveryJournal.putIntent(
        encodeOwedIntent({
          owed: ['a=1'],
          inFlight: ['c=1'],
          awaitingBootstrap: {
            publishID: 'earlier',
            attemptID: 'earlier-attempt',
            trigger: 'automatic',
            entries: ['b=1'],
          },
        }),
      )
      const inner = createMemoryCommitJournal({ slot: journalSlot({ epoch: 1 }) })
      let crashed = false
      const journal = {
        ...inner,
        clear: async (params: Parameters<typeof inner.clear>[0]) => {
          await inner.clear(params)
          if (write === 'commit journal' && !crashed) {
            crashed = true
            throw new Error('crashed')
          }
        },
      }
      if (write === 'intent') recoveryJournal.crashAt({ method: 'putIntent', applied: true })
      if (write === 'record') recoveryJournal.crashAt({ method: 'clear', applied: true })
      if (write === 'bootstrap intent')
        recoveryJournal.crashAt({ method: 'putIntent', applied: true, occurrence: 2 })
      const options = { isLogClosed: () => true, journal, recovery }
      const first = makeMLSPeer({
        hub: s.hub,
        localDID: 'alice',
        recoverySecret: s.recoverySecret,
        options: { ...options, restartOf: s.alice },
      })
      s.peers.push(first)
      await first.peer.resync()
      expect(crashed || recoveryJournal.crashed()).toBe(true)
      await first.peer.dispose()
      recoveryJournal.revive()
      const second = makeMLSPeer({
        hub: s.hub,
        localDID: 'alice',
        recoverySecret: s.recoverySecret,
        options: { ...options, restartOf: first },
      })
      s.peers.push(second)
      const { reenact } = await second.peer.leaveLog({ read: false })
      expect([...(reenact ?? [])].sort()).toEqual(['a=1', 'b=1', 'c=1'])
      expect(inner.slot()).toBeNull()
      expect(recoveryJournal.record()).toBeNull()
      expect(readOwedIntent(recoveryJournal.intent())).toMatchObject({ awaitingBootstrap: null })
    },
  )
})

describe('a recovery on a closing log', { concurrent: false }, () => {
  const points = [
    'first replay',
    'ledger check',
    'second replay',
    'first reconcile',
    'commit head',
    'request',
    'GroupInfo wait',
    'second reconcile',
    'record write',
    'publication',
    'confirmation request',
  ] as const

  test.each(points)('ends before the next step when the log closes at: %s', async (point) => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const bob = member({ hub, did: 'bob', open: true })
    await bob.peer.resync()
    const recoveryJournal = createMemoryRecoveryJournal({
      intent: encodeOwedIntent({ owed: [], inFlight: ['kept=1'], awaitingBootstrap: null }),
    })
    const alice = member({ hub, options: { recoveryJournal } })
    await alice.peer.resync()
    const calls = watch(hub)
    const after: Array<string> = []
    const reach = (name: string) => {
      if (alice.gate.closed) after.push(name)
    }
    const close = () => {
      calls.reset()
      alice.gate.closed = true
    }
    const seen = new Map<string, number>()
    const nth = (name: string) => {
      const count = (seen.get(name) ?? 0) + 1
      seen.set(name, count)
      return count
    }
    const on = (name: string, count = 1) => {
      if (nth(name) === count) close()
    }
    const { mls, journal } = alice
    const getSlot = journal.get.bind(journal)
    vi.spyOn(journal, 'get').mockImplementation(async () => {
      if (point === 'first replay') on('replay')
      if (point === 'second replay') on('replay', 2)
      return getSlot()
    })
    const complete = mls.isLedgerComplete.bind(mls)
    vi.spyOn(mls, 'isLedgerComplete').mockImplementation(async () => {
      if (point === 'ledger check') on('ledger')
      if (point === 'first reconcile') on('ledger', 2)
      if (point === 'second reconcile') on('ledger', 3)
      return complete()
    })
    const getRecord = recoveryJournal.get.bind(recoveryJournal)
    vi.spyOn(recoveryJournal, 'get').mockImplementation(async () => {
      if (point === 'commit head') on('record', 3)
      return getRecord()
    })
    const create = mls.createRecoveryRequest.bind(mls)
    vi.spyOn(mls, 'createRecoveryRequest').mockImplementation(async (params) => {
      reach('createRecoveryRequest')
      if (point === 'request') close()
      return create(params)
    })
    const prepare = mls.prepareRecovery.bind(mls)
    vi.spyOn(mls, 'prepareRecovery').mockImplementation(async () => {
      reach('prepareRecovery')
      return prepare()
    })
    const apply = mls.applyRecovery.bind(mls)
    vi.spyOn(mls, 'applyRecovery').mockImplementation(async (params) => {
      reach('applyRecovery')
      return apply(params)
    })
    const verify = mls.verifyRecoveryRequest.bind(mls)
    vi.spyOn(mls, 'verifyRecoveryRequest').mockImplementation(async (params) => {
      reach('verifyRecoveryRequest')
      if (point === 'record write') close()
      return verify(params)
    })
    const put = recoveryJournal.put.bind(recoveryJournal)
    vi.spyOn(recoveryJournal, 'put').mockImplementation(async (params) => {
      reach('put')
      if (point === 'publication') close()
      return put(params)
    })
    const publish = vi.mocked(hub.publish).getMockImplementation()
    if (publish == null) throw new Error('Missing publish double')
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      const result = await publish(params)
      if (params.senderDID === 'alice') {
        if (point === 'GroupInfo wait' && labelOf(params) === 'recoveryRequest') close()
        if (point === 'confirmation request' && labelOf(params) === 'commit') close()
      }
      return result
    })

    expect(await settled(alice.peer.recover())).toBeInstanceOf(LogClosedError)
    expect(alice.gate.closed).toBe(true)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(after).toEqual([])
    expect(calls.calls()).toEqual([])
    expect(failures(alice.events)).toHaveLength(1)
    expect(closedFailures(alice.events)).toHaveLength(1)
    expect(await alice.peer.leaveLog({ read: false })).toEqual({ reenact: ['kept=1'] })
    expect(recoveryJournal.record()).toBeNull()
    expect(readOwedIntent(recoveryJournal.intent())).toMatchObject({
      owed: ['kept=1'],
      awaitingBootstrap: null,
    })
    expect(alice.mls.epoch()).toBe(1)
    expect(calls.calls()).toEqual([])
  })

  test('ends its GroupInfo wait when the host leaves the log', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const calls = watch(hub)
    const alice = member({ hub })
    await alice.peer.resync()
    const attempt = alice.peer.recover().catch((error: unknown) => error)
    await drainUntil({
      done: () => calls.count('publish:recoveryRequest') === 1,
      description: 'GroupInfo requested',
    })
    const startedAt = Date.now()
    alice.gate.closed = true
    expect(await settled(alice.peer.leaveLog({ read: false }))).toEqual({})
    expect(await attempt).toBeInstanceOf(LogClosedError)
    expect(Date.now()).toBe(startedAt)
    expect(closedFailures(alice.events)).toHaveLength(1)
  })

  test('asks for no head and no GroupInfo after the ledger closed the log', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const bob = member({ hub, did: 'bob', open: true, options: completeMLS([CLOSING]) })
    await bob.peer.resync()
    const calls = watch(hub)
    const alice = member({
      hub,
      options: { ...incompleteMLS([CLOSING]), anchorStore: await anchorAwaitingRecovery() },
    })
    await drainUntil({
      done: () => closedFailures(alice.events).length > 0,
      description: 'attempt ended by the close',
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(alice.mls.fold().has('hub')).toBe(true)
    expect(calls.count('publish:ledgerRequest')).toBe(1)
    expect(calls.count('publish:recoveryRequest')).toBe(0)
    expect(calls.count('fetch:commit')).toBe(0)
    expect(failures(alice.events)).toHaveLength(1)
  })

  const awaitConfirmation = async () => {
    const gate = { closed: false }
    const s = await prepareUnconfirmedRecovery({ isLogClosed: () => gate.closed })
    const outcome = s.alice.peer.recover().then(
      (value) => value as unknown,
      (error: unknown) => error,
    )
    await drainUntil({ done: () => s.confirmations() > 0, description: 'confirmation awaited' })
    return { ...s, gate, outcome }
  }

  const refuse = async (
    s: Awaited<ReturnType<typeof awaitConfirmation>>,
    verdict: 'refused' | 'superseded' = 'refused',
  ) => {
    const asked = s.asked[0]
    if (asked == null) throw new Error('Missing confirmation request')
    const { request, requestID, position, commitDigest } = asked
    const sealed = await sealMemoryRecoveryVerdict({
      request,
      signer: 'bob',
      verdict: {
        groupID: JSON.parse(toUTF(request)).groupID,
        requestID,
        position,
        commitDigest,
        verdict,
        reason: 'policy',
      },
    })
    await s.hub.publish({
      senderDID: 'bob',
      topicID: rendezvousTopic(s.recoverySecret),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryVerdict,
        payload: encodeRecoveryVerdict({ requestID, sealed }),
      }),
    })
  }

  test('ends its confirmation wait with one event, no request, no write and no timer', async () => {
    const s = await awaitConfirmation()
    await s.bob.peer.dispose()
    s.gate.closed = true
    await s.alice.peer.resync()
    expect(await s.outcome).toBeInstanceOf(LogClosedError)
    const confirmations = s.confirmations()
    const published = s.hub.published.length
    const trace = s.alice.recoveryJournal.trace()
    await vi.advanceTimersByTimeAsync(recovery.deadlineMs + 10 * recovery.timeoutMs)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(s.confirmations()).toBe(confirmations)
    expect(s.hub.published).toHaveLength(published)
    expect(s.alice.recoveryJournal.trace()).toEqual(trace)
    expect(failures(s.events)).toHaveLength(1)
    expect(closedFailures(s.events)).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('ignores a refusal that arrives after the close', async () => {
    const s = await awaitConfirmation()
    s.gate.closed = true
    await s.alice.peer.resync()
    expect(await s.outcome).toBeInstanceOf(LogClosedError)
    await expect(s.alice.peer.leaveLog({ read: false })).resolves.toEqual({})
    const trace = s.alice.recoveryJournal.trace()
    await refuse(s)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(s.alice.recoveryJournal.trace()).toEqual(trace)
    expect(await s.alice.recoveryJournal.abandoned()).toEqual([])
    expect(failures(s.events)).toHaveLength(1)
  })

  const holdLane = (s: Awaited<ReturnType<typeof awaitConfirmation>>) => {
    const entered = deferred<void>()
    const release = deferred<void>()
    const get = s.alice.journal.get.bind(s.alice.journal)
    const spy = vi.spyOn(s.alice.journal, 'get').mockImplementation(async () => {
      entered.resolve()
      await release.promise
      return get()
    })
    const operation = s.alice.peer.dropAppFrame({ topicID: 'none', position: '1' }).catch(() => {})
    const replaying = s.alice.peer.replay()
    return {
      entered: entered.promise,
      close: async () => {
        s.gate.closed = true
        release.resolve()
        await Promise.all([operation, replaying])
        spy.mockRestore()
      },
    }
  }

  test.each(['refused', 'superseded'] as const)(
    'writes nothing for a %s outcome that was queued behind the close',
    async (verdict) => {
      const s = await awaitConfirmation()
      const held = holdLane(s)
      await held.entered
      await refuse(s, verdict)
      await vi.advanceTimersByTimeAsync(recovery.timeoutMs)
      await vi.advanceTimersByTimeAsync(0)
      await held.close()
      expect(await s.outcome).toBeInstanceOf(LogClosedError)
      expect(await s.alice.recoveryJournal.abandoned()).toEqual([])
      expect(failures(s.events)).toHaveLength(1)
      expect(closedFailures(s.events)).toHaveLength(1)
    },
  )

  test('adopts nothing when the log closes between the confirmation and the adoption', async () => {
    const s = await awaitConfirmation()
    const accepted = vi.spyOn(s.alice.mls, 'readCommitHeader')
    const held = holdLane(s)
    await held.entered
    s.restorePublish()
    await vi.advanceTimersByTimeAsync(recovery.timeoutMs)
    await drainUntil({
      done: () =>
        s.hub.published.some(
          (frame) =>
            frame.senderDID === 'bob' &&
            frame.topicID === rendezvousTopic(s.recoverySecret) &&
            decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.recoveryVerdict,
        ),
      description: 'verdict delivered',
    })
    for (let round = 0; round < 5; round += 1) await vi.advanceTimersByTimeAsync(0)
    accepted.mockClear()
    await held.close()
    expect(await s.outcome).toBeInstanceOf(LogClosedError)
    expect(accepted).not.toHaveBeenCalled()
    expect(s.alice.mls.epoch()).toBe(1)
    expect(s.alice.recoveryJournal.record()).toBeNull()
    expect(closedFailures(s.events)).toHaveLength(1)
  })

  test('an adoption that closes the log finishes without a ledger request', async () => {
    const adopted = { epoch: 1 }
    const s = await prepareUnconfirmedRecovery({
      isLogClosed: () => adopted.epoch > 1,
      recoveryJournal: createMemoryRecoveryJournal({
        intent: encodeOwedIntent({ owed: [], inFlight: ['kept=1'], awaitingBootstrap: null }),
      }),
    })
    s.restorePublish()
    const { mls } = s.alice
    vi.spyOn(mls, 'isLedgerComplete').mockImplementation(async () => {
      adopted.epoch = mls.epoch()
      return mls.epoch() === 1
    })
    const published = () =>
      s.hub.published.filter(
        (frame) =>
          frame.senderDID === 'alice' &&
          frame.topicID === rendezvousTopic(s.recoverySecret) &&
          decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.ledgerRequest,
      )
    expect(await settled(s.alice.peer.recover())).toBeInstanceOf(LogClosedError)
    expect(mls.epoch()).toBe(2)
    expect(s.alice.recoveryJournal.record()).toBeNull()
    expect(published()).toEqual([])
    expect(closedFailures(s.events)).toHaveLength(1)
    expect(await s.alice.peer.leaveLog({ read: true })).toEqual({ reenact: ['kept=1'] })
    expect(readOwedIntent(s.alice.recoveryJournal.intent())).toEqual({
      owed: ['kept=1'],
      awaitingBootstrap: null,
    })
  })

  test('succeeds when its final ledger bootstrap closes the log', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const bob = member({ hub, did: 'bob', open: true, options: completeMLS([CLOSING]) })
    await bob.peer.resync()
    const recoveryJournal = createMemoryRecoveryJournal({
      intent: encodeOwedIntent({ owed: [], inFlight: ['kept=1'], awaitingBootstrap: null }),
    })
    const alice = member({ hub, options: { recoveryJournal } })
    await alice.peer.resync()
    const calls = watch(hub)
    expect(await settled(alice.peer.recover())).toEqual({ advanced: true, reenact: ['kept=1'] })
    expect(alice.mls.fold().has('hub')).toBe(true)
    expect(calls.count('publish:ledgerRequest')).toBe(1)
    await alice.peer.resync()
    expect(alice.events.map(({ phase }) => phase)).toEqual(['started', 'succeeded'])
    expect(await alice.peer.leaveLog({ read: false })).toEqual({})
    expect(readOwedIntent(recoveryJournal.intent())).toEqual({
      owed: ['kept=1'],
      awaitingBootstrap: null,
    })
  })

  test('an installed record that was not cleared is settled at a closed start', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    s.alice.recoveryJournal.crashAt({ method: 'clear', applied: false })
    const attempt = s.alice.peer.recover().catch(() => undefined)
    await drainUntil({
      done: () => s.alice.recoveryJournal.crashed(),
      description: 'adopted recovery before clear',
    })
    await s.alice.peer.dispose()
    await attempt
    s.alice.recoveryJournal.revive()
    const record = readRecoveryRecord(s.alice.recoveryJournal.record())
    if (record == null) throw new Error('Missing adopted record')
    await s.alice.appOutbox.putCommitCursor(null)
    const fetch = vi.spyOn(s.hub, 'fetchTopic').mockImplementation(() => new Promise(() => {}))
    const published = s.hub.published.length
    const events: Array<RecoveryEvent> = []
    const restarted = makeMLSPeer({
      hub: s.hub,
      localDID: 'alice',
      recoverySecret: s.recoverySecret,
      options: {
        restartOf: s.alice,
        recovery,
        isLogClosed: () => true,
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    s.peers.push(restarted)
    await restarted.peer.resync()
    expect(restarted.recoveryJournal.record()).toBeNull()
    expect((await restarted.appOutbox.getCommitCursor())?.position).toBe(record.position)
    expect(restarted.peer.anchorEpoch()).toBe(record.attempt.epoch)
    await expect(restarted.peer.leaveLog({ read: false })).resolves.toEqual(expect.any(Object))
    expect(fetch.mock.calls.filter(([params]) => params.subscriberDID === 'alice')).toEqual([])
    expect(s.hub.published).toHaveLength(published)
  })
})

describe('a ledger bootstrap that closes the log', { concurrent: false }, () => {
  test('stops before the walk, and the old messages are read on request', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const bob = member({ hub, did: 'bob', open: true, options: completeMLS([CLOSING]) })
    await bob.peer.resync()
    await posted(hub, 'before the move')
    await publishCommit({
      hub,
      senderDID: 'carol',
      recoverySecret: secret,
      epoch: 1,
      ledgerBefore: [CLOSING],
    })
    const calls = watch(hub)
    const received: Array<unknown> = []
    const alice = member({
      hub,
      options: {
        ...incompleteMLS([CLOSING]),
        handlers: { 'chat/posted': (ctx: { data: unknown }) => received.push(ctx.data) },
      },
    })
    await alice.peer.resync()
    expect(alice.mls.fold().has('hub')).toBe(true)
    expect(alice.mls.epoch()).toBe(1)
    expect(calls.count('fetch:commit')).toBe(0)
    expect(calls.count('fetch:app')).toBe(0)
    const fetch = vi.mocked(hub.fetchTopic).getMockImplementation()
    if (fetch == null) throw new Error('Missing fetch double')
    vi.spyOn(hub, 'fetchTopic').mockRejectedValueOnce(new Error('hub unavailable'))
    await expect(alice.peer.leaveLog({ read: true })).rejects.toThrow('hub unavailable')
    expect(received).toEqual([])
    await expect(alice.peer.leaveLog({ read: true })).resolves.toEqual({})
    expect(received).toEqual([{ text: 'before the move' }])
    expect(calls.count('fetch:commit')).toBe(0)
  })

  test('releases a caller that waits for an app pull with an incomplete ledger', async () => {
    controlRecoveryClock(5)
    const hub = new DurableFakeHub()
    const crypto = createFakeCrypto({
      localDID: 'alice',
      pending: { persistOpened: async () => {}, list: async () => [], complete: async () => {} },
    })
    const alice = member({ hub, options: incompleteMLS(['missing=1'], crypto) })
    const start = alice.peer.resync()
    await vi.advanceTimersByTimeAsync(5000)
    await start
    const topicID = chatTopic(1)
    await hub.publish({
      senderDID: 'bob',
      topicID,
      retain: 'log',
      payload: await createFakeCrypto({ localDID: 'bob' }).wrap({
        bytes: fromUTF(JSON.stringify({ payload: { typ: 'event', prc: 'chat/posted', data: {} } })),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      }),
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(hub.ackedCount('alice')).toBe(0)
    alice.gate.closed = true
    await vi.advanceTimersByTimeAsync(10_000)
    await alice.peer.resync()
    await drainUntil({ done: () => hub.ackedCount('alice') === 1, description: 'pull released' })
    const fetch = vi.spyOn(hub, 'fetchTopic')
    const publish = vi.spyOn(hub, 'publish')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetch).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
  })
})

describe('answers of a closed peer', { concurrent: false }, () => {
  const prepareGroupInfoRequest = async (hub: FakeHub, requestID: string) => {
    const { mls } = completeMLS([], 'carol')
    const request = await mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
    return () =>
      hub.publish({
        senderDID: 'carol',
        topicID: rendezvous,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryRequest,
          payload: encodeRecoveryRequest({ requestID, request }),
        }),
      })
  }

  test.each(['asked', 'planned', 'due', 'sealing'] as const)(
    'no GroupInfo is sent when the log closes before it is: %s',
    async (stage) => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const alice = member({
        hub,
        options: { recovery: { ...recovery, getDelayMs: () => 50 } },
      })
      await alice.peer.resync()
      const calls = watch(hub)
      const seal = alice.mls.sealGroupInfo.bind(alice.mls)
      const sealing = vi.spyOn(alice.mls, 'sealGroupInfo').mockImplementation(async (request) => {
        const sealed = await seal(request)
        if (stage === 'sealing') alice.gate.closed = true
        return sealed
      })
      if (stage === 'asked') await closeNow(alice)
      const requestGroupInfo = await prepareGroupInfoRequest(hub, 'carol-1')
      const idle = vi.getTimerCount()
      await requestGroupInfo()
      await vi.advanceTimersByTimeAsync(10)
      expect(vi.getTimerCount()).toBe(stage === 'asked' ? idle : idle + 1)
      if (stage === 'due') alice.gate.closed = true
      if (stage === 'planned') {
        const timers = vi.getTimerCount()
        await closeNow(alice)
        expect(vi.getTimerCount()).toBeLessThan(timers)
      }
      await vi.advanceTimersByTimeAsync(1000)
      await drainUntil({
        done: () => stage !== 'sealing' || sealing.mock.calls.length === 1,
        description: 'answer handled',
      })
      await vi.advanceTimersByTimeAsync(1000)
      expect(sealing).toHaveBeenCalledTimes(stage === 'sealing' ? 1 : 0)
      expect(calls.count('publish:recoveryReply')).toBe(0)
    },
  )

  test('a ledger request is still answered', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const calls = watch(hub, 'bob')
    const bob = member({ hub, did: 'bob', options: completeMLS([CLOSING]) })
    await bob.peer.resync()
    const alice = member({ hub, open: true, options: incompleteMLS([CLOSING]) })
    await alice.peer.resync()
    expect(alice.mls.fold().has('hub')).toBe(true)
    expect(calls.count('publish:ledgerReply')).toBe(1)
  })

  test('a confirmation request is still answered', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const calls = watch(hub, 'bob')
    const bob = member({ hub, did: 'bob' })
    await bob.peer.resync()
    const alice = member({ hub, open: true })
    await alice.peer.resync()
    const publish = vi.mocked(hub.publish).getMockImplementation()
    if (publish == null) throw new Error('Missing publish double')
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && labelOf(params) === 'recoveryConfirmRequest') {
        await drainUntil({ done: () => bob.mls.epoch() === 2, description: 'recovery applied' })
        await closeNow(bob)
        expect(
          decodeRecoveryConfirmRequest(decodeHandshakeFrame(params.payload).payload),
        ).toBeDefined()
      }
      return publish(params)
    })
    expect(await settled(alice.peer.recover())).toMatchObject({ advanced: true })
    expect(bob.gate.closed).toBe(true)
    expect(calls.count('publish:recoveryVerdict')).toBeGreaterThan(0)
  })
})

test('a peer of an anchored group refuses the option', async () => {
  controlRecoveryClock(5)
  const hubAnchor = {
    genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey,
    initialControllerKey: null,
  }
  const crypto = createFakeCrypto({ localDID: 'alice' })
  const mls = createMemoryGroupMLS({
    recoverySecret: secret,
    epoch: 1,
    localDID: 'alice',
    members,
  })
  vi.spyOn(mls, 'hubAnchor').mockResolvedValue(hubAnchor)
  const alice = member({ hub: new FakeHub(), options: { crypto, mls, isLogClosed: () => false } })
  const refused = alice.peer.leaveLog({ read: false })
  await expect(refused).rejects.toBeInstanceOf(HubActivationError)
  await expect(refused).rejects.toMatchObject({ phase: 'configuration' })
  await expect(refused).rejects.toThrow('isLogClosed')
})
