import { setImmediate } from 'node:timers/promises'
import { FakeHub } from '@kumiai/rpc-testing'
import { fromUTF } from '@sozai/codec'
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { createAppLane } from '../src/app-lane.js'
import { PeerDisposedError } from '../src/errors.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createHubMux, type FetchGuard } from '../src/hub-mux.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import {
  buildLedgerCommit,
  buildRemoveCommit,
  chat,
  type MakeMLSPeerOptions,
  makeMLSPeer,
} from './fixtures/peer.js'
import { deferred } from './fixtures/single-connection-host.js'

afterEach(async () => {
  vi.useRealTimers()
  await disposeAnchoredApply()
})

const secret = new Uint8Array(32).fill(0x7d)
const members = ['alice', 'bob', 'carol']
const settling = { timeout: 8000 }
const chatTopic = (epoch: number) =>
  protocolTopic({
    secret: fakeEpochSecret({ epoch, label: APP_TOPIC_LABEL }),
    epoch,
    protocol: 'chat',
  })

function gateSubscribe({ hub, topicID }: { hub: FakeHub; topicID: string }) {
  const reached = deferred<void>()
  const gate = deferred<void>()
  const subscribe = hub.subscribe.bind(hub)
  vi.spyOn(hub, 'subscribe').mockImplementation(async (params) => {
    if (params.subscriberDID === 'alice' && params.topicID === topicID) {
      reached.resolve()
      await gate.promise
    }
    await subscribe(params)
  })
  return { reached: reached.promise, open: () => gate.resolve() }
}

function watchFetches({ hub, topicID }: { hub: FakeHub; topicID: string }) {
  const seen = { count: 0, failures: 0 }
  const fetchTopic = hub.fetchTopic.bind(hub)
  vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
    if (params.subscriberDID === 'alice' && params.topicID === topicID) {
      seen.count++
      if (seen.failures > 0) {
        seen.failures--
        throw new Error('App log unavailable')
      }
    }
    return await fetchTopic(params)
  })
  return seen
}

async function post({ hub, epoch, text }: { hub: FakeHub; epoch: number; text: string }) {
  const topicID = chatTopic(epoch)
  await hub.publish({
    senderDID: 'bob',
    topicID,
    retain: 'log',
    payload: await createFakeCrypto({ epoch, localDID: 'bob' }).wrap({
      bytes: fromUTF(
        JSON.stringify({ v: 2, payload: { typ: 'event', prc: 'chat/posted', data: { text } } }),
      ),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    }),
  })
}

function openAlice(hub: FakeHub, options: MakeMLSPeerOptions = {}) {
  const delivered: Array<unknown> = []
  const member = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: secret,
    options: {
      members,
      handlers: { 'chat/posted': ({ data }: { data: unknown }) => void delivered.push(data) },
      ...options,
    },
  })
  onTestFinished(() => member.peer.dispose())
  return { member, delivered }
}

async function rejoinWithoutLedger(hub: FakeHub) {
  const recovery = { timeoutMs: 100, getDelayMs: () => 0, deadlineMs: 600 }
  const ledger = { withheld: true }
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
  const mls = createMemoryGroupMLS({
    recoverySecret: secret,
    epoch: 1,
    localDID: 'bob',
    members,
    serveLedger: (tokens) => (ledger.withheld ? tokens.slice(0, -1) : tokens),
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret: secret,
    options: { members, recovery, mls, crypto },
  })
  onTestFinished(() => bob.peer.dispose())
  await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['circle:x=Bob'] }) })
  const { member, delivered } = openAlice(hub, { recovery })
  await member.peer.replay()
  return { member, delivered, ledger }
}

describe('a frame published before the subscribe of the new topic', () => {
  test('reaches the committer', async () => {
    const hub = new FakeHub()
    const { member, delivered } = openAlice(hub)
    await member.peer.replay()
    const gate = gateSubscribe({ hub, topicID: chatTopic(2) })
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) })
    await gate.reached
    await post({ hub, epoch: 2, text: 'early' })
    gate.open()
    await expect.poll(() => delivered).toEqual([{ text: 'early' }])
  })

  test('reaches a member that applies the commit', async () => {
    const hub = new FakeHub()
    const { member, delivered } = openAlice(hub)
    await member.peer.replay()
    const gate = gateSubscribe({ hub, topicID: chatTopic(2) })
    const fetches = watchFetches({ hub, topicID: chatTopic(2) })
    await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: secret,
      epoch: 1,
      removes: ['carol'],
    })
    await gate.reached
    await post({ hub, epoch: 2, text: 'early' })
    expect(fetches.count).toBe(0)
    gate.open()
    await expect.poll(() => delivered).toEqual([{ text: 'early' }])
    await member.peer.replay()
    expect(fetches.count).toBe(1)
  })

  test('reaches a member whose own rejoin advanced the epoch', async () => {
    const hub = new FakeHub()
    const recovery = { timeoutMs: 400, getDelayMs: () => 0, deadlineMs: 4000 }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: { members, recovery },
    })
    onTestFinished(() => bob.peer.dispose())
    const { member, delivered } = openAlice(hub, { recovery })
    await Promise.all([member.peer.replay(), bob.peer.replay()])
    const gate = gateSubscribe({ hub, topicID: chatTopic(2) })
    const recovering = member.peer.recover()
    await gate.reached
    await post({ hub, epoch: 2, text: 'early' })
    expect((await recovering).advanced).toBe(true)
    gate.open()
    await expect.poll(() => delivered).toEqual([{ text: 'early' }])
  })

  test('reaches a member whose ledger bootstrap completes after the rejoin', async () => {
    const hub = new FakeHub()
    const { member, delivered, ledger } = await rejoinWithoutLedger(hub)
    const gate = gateSubscribe({ hub, topicID: chatTopic(3) })
    const recovering = member.peer.recover()
    await gate.reached
    await post({ hub, epoch: 3, text: 'early' })
    expect((await recovering).advanced).toBe(false)
    gate.open()
    ledger.withheld = false
    await member.peer.replay()
    await expect.poll(() => delivered, settling).toEqual([{ text: 'early' }])
  })

  test('reaches a member that adopts its commit from the journal', async () => {
    const hub = new FakeHub()
    const { member, delivered } = openAlice(hub)
    await member.peer.replay()
    vi.spyOn(member.journal, 'clear').mockRejectedValueOnce(new Error('Journal unavailable'))
    const gate = gateSubscribe({ hub, topicID: chatTopic(2) })
    await expect(
      member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) }),
    ).rejects.toThrow('Journal unavailable')
    await gate.reached
    await member.peer.replay()
    await post({ hub, epoch: 2, text: 'early' })
    gate.open()
    await expect.poll(() => delivered).toEqual([{ text: 'early' }])
    expect(member.journal.slot()).toBeNull()
  })
})

describe('the read of a new topic', () => {
  test('runs once for a commit and never for a commit that keeps the topic', async () => {
    const hub = new FakeHub()
    const { member } = openAlice(hub)
    await member.peer.replay()
    const fetched = vi.spyOn(hub, 'fetchTopic')
    const reads = (epoch: number) =>
      fetched.mock.calls.filter(([params]) => params.topicID === chatTopic(epoch)).length
    await member.peer.commit({ build: buildLedgerCommit({ member, tokens: [] }) })
    expect(member.mls.epoch()).toBe(2)
    const before = reads(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reads(1)).toBe(before)
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) })
    expect(reads(3)).toBe(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reads(3)).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('does not hold or fail the commit and is retried until it works', async () => {
    const hub = new FakeHub()
    const { member, delivered } = openAlice(hub)
    await member.peer.replay()
    const gate = gateSubscribe({ hub, topicID: chatTopic(2) })
    const fetches = watchFetches({ hub, topicID: chatTopic(2) })
    fetches.failures = 3
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) })
    await gate.reached
    await post({ hub, epoch: 2, text: 'early' })
    await vi.advanceTimersByTimeAsync(0)
    expect(fetches.count).toBe(0)
    gate.open()
    await vi.advanceTimersByTimeAsync(0)
    expect(fetches.count).toBe(1)
    await vi.advanceTimersByTimeAsync(3000)
    expect(fetches.count).toBe(3)
    expect(delivered).toEqual([])
    await vi.advanceTimersByTimeAsync(4000)
    expect(delivered).toEqual([{ text: 'early' }])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetches.count).toBe(4)
  })

  test('is retried for a member that applied the commit', async () => {
    const hub = new FakeHub()
    const { member, delivered } = openAlice(hub)
    await member.peer.replay()
    const gate = gateSubscribe({ hub, topicID: chatTopic(2) })
    const fetches = watchFetches({ hub, topicID: chatTopic(2) })
    fetches.failures = 1
    await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: secret,
      epoch: 1,
      removes: ['carol'],
    })
    await gate.reached
    await post({ hub, epoch: 2, text: 'early' })
    gate.open()
    await expect.poll(() => delivered, settling).toEqual([{ text: 'early' }])
    expect(fetches.count).toBe(2)
  })

  test('moves on to the topic of a newer epoch', async () => {
    const hub = new FakeHub()
    const { member, delivered } = openAlice(hub, { members: [...members, 'dave'] })
    await member.peer.replay()
    const gate = gateSubscribe({ hub, topicID: chatTopic(3) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) })
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'dave' }) })
    const previous = watchFetches({ hub, topicID: chatTopic(2) })
    await gate.reached
    await post({ hub, epoch: 3, text: 'early' })
    gate.open()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(delivered).toEqual([{ text: 'early' }])
    expect(previous.count).toBe(0)
  })

  async function holdRead(options: MakeMLSPeerOptions = {}) {
    const hub = new FakeHub()
    const { member, delivered } = openAlice(hub, options)
    await member.peer.replay()
    const topicID = chatTopic(2)
    const gate = gateSubscribe({ hub, topicID })
    const fetches = watchFetches({ hub, topicID })
    const load = vi.spyOn(member.appCursorStore, 'load')
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) })
    await vi.waitFor(() =>
      expect(load.mock.calls.some(([key]) => key.topicID === topicID)).toBe(true),
    )
    await setImmediate()
    expect(fetches.count).toBe(0)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    return { hub, member, delivered, gate, fetches }
  }

  test('stops when the log closes', async () => {
    const log = { closed: false }
    const { member, gate, fetches } = await holdRead({ isLogClosed: () => log.closed })
    log.closed = true
    gate.open()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetches.count).toBe(0)
    await member.peer.leaveLog({ read: false })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetches.count).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  const shutPaths = ['commit', 'apply'] as const

  async function holdShut(path: (typeof shutPaths)[number], options: MakeMLSPeerOptions = {}) {
    if (path === 'commit') return await holdRead(options)
    const hub = new FakeHub()
    const { member } = openAlice(hub, options)
    await member.peer.replay()
    const topicID = chatTopic(2)
    gateSubscribe({ hub, topicID })
    const fetches = watchFetches({ hub, topicID })
    const load = vi.spyOn(member.appCursorStore, 'load')
    await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: secret,
      epoch: 1,
      removes: ['carol'],
    })
    await vi.waitFor(() =>
      expect(load.mock.calls.some(([key]) => key.topicID === topicID)).toBe(true),
    )
    await setImmediate()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    return { member, fetches }
  }

  test.each(shutPaths)(
    'does not hold leaveLog when the subscribe never settles (%s)',
    async (path) => {
      const log = { closed: false }
      const { member, fetches } = await holdShut(path, { isLogClosed: () => log.closed })
      log.closed = true
      expect(await member.peer.leaveLog({ read: false })).toEqual({})
      await vi.advanceTimersByTimeAsync(300_000)
      expect(fetches.count).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  test.each(shutPaths)(
    'does not hold drained when the subscribe never settles (%s)',
    async (path) => {
      const { member, fetches } = await holdShut(path)
      await member.peer.dispose()
      await member.peer.drained()
      await vi.advanceTimersByTimeAsync(300_000)
      expect(fetches.count).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  test('still waits for the subscribe when leaveLog reads', async () => {
    const log = { closed: false }
    const { hub, member, delivered, gate } = await holdRead({ isLogClosed: () => log.closed })
    await post({ hub, epoch: 2, text: 'early' })
    log.closed = true
    const leaving = member.peer.leaveLog({ read: true })
    await vi.advanceTimersByTimeAsync(1000)
    expect(delivered).toEqual([])
    gate.open()
    await leaving
    expect(delivered).toEqual([{ text: 'early' }])
  })

  test('is not started after the log closed', async () => {
    const hub = new FakeHub()
    const log = { closed: false }
    const { member } = openAlice(hub, { isLogClosed: () => log.closed })
    await member.peer.replay()
    const fetches = watchFetches({ hub, topicID: chatTopic(2) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) })
    log.closed = true
    await member.peer.leaveLog({ read: false })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetches.count).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('stops when the peer is disposed', async () => {
    const { member, gate, fetches } = await holdRead()
    await member.peer.dispose()
    gate.open()
    await member.peer.drained()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetches.count).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('is not started after dispose', async () => {
    const hub = new FakeHub()
    const { member } = openAlice(hub)
    await member.peer.replay()
    const fetches = watchFetches({ hub, topicID: chatTopic(2) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await member.peer.commit({ build: buildRemoveCommit({ member, victimDID: 'carol' }) })
    await member.peer.dispose()
    await member.peer.drained()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetches.count).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

test('a disposed mux sends no fetch for a topic it holds', async () => {
  const hub = new FakeHub()
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  mux.retainTopic(chatTopic(1))
  await mux.fetchTopic({ topicID: chatTopic(1) })
  const fetches = watchFetches({ hub, topicID: chatTopic(1) })
  await mux.dispose()
  await expect(mux.fetchTopic({ topicID: chatTopic(1) })).rejects.toBeInstanceOf(PeerDisposedError)
  expect(fetches.count).toBe(0)
})

describe('no read is requested', () => {
  test('while a rejoined member waits for its ledger', async () => {
    const hub = new FakeHub()
    const { member } = await rejoinWithoutLedger(hub)
    const fetched = vi.spyOn(hub, 'fetchTopic')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const reads = () =>
      fetched.mock.calls.filter(
        ([params]) => params.subscriberDID === 'alice' && params.topicID === chatTopic(3),
      )
    const recovering = member.peer.recover().then((result) => {
      return { result, published: hub.published.length }
    })
    await vi.advanceTimersByTimeAsync(300_000)
    const { result, published } = await recovering
    expect(result.advanced).toBe(false)
    expect(member.mls.epoch()).toBe(3)
    expect(reads()).toEqual([])
    const sent = hub.published.slice(published).filter(({ senderDID }) => senderDID === 'alice')
    expect(sent.length).toBeGreaterThan(2)
    expect(new Set(sent.map(({ payload }) => decodeHandshakeFrame(payload).kind))).toEqual(
      new Set([HANDSHAKE_KIND.ledgerRequest]),
    )
  })

  test('by a lane that ends its read because the log closed', async () => {
    const log = { closed: false }
    const fetchTopic = vi.fn(async ({ guard }: { guard?: FetchGuard }) => {
      log.closed = true
      guard?.assert()
      return { messages: [], head: null, oldest: null, gap: false }
    })
    const anchor = { epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }
    const lane = createAppLane({
      logSource: 'loopback:test',
      mux: { retainTopic() {}, fetchTopic } as never,
      crypto: createFakeCrypto({ localDID: 'bob' }),
      localDID: 'bob',
      protocols: { chat },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      isLogClosed: () => log.closed,
      anchor: () => anchor,
      groupID: () => 'group',
    })
    await lane.deliver({ onlyOpen: true })
    expect(lane.isAnchorRead()).toBe(false)
    await lane.deliver()
    expect(lane.isAnchorRead()).toBe(true)
    lane.dispose()
  })
})

describe('an anchored member', () => {
  test('reads the topic of its rejoin once without durable storage', async () => {
    const f = await createAnchoredApplyFixture()
    await f.openMember({ localDID: 'carol' })
    const known = new Set(f.appFetches)
    await f.member.peer.recover()
    expect(f.mls.epoch()).toBe(2)
    const reads = () => f.appFetches.filter((topicID) => !known.has(topicID))
    await expect.poll(reads, settling).toHaveLength(1)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await vi.advanceTimersByTimeAsync(1000)
    await f.member.peer.replay()
    expect(reads()).toHaveLength(1)
  }, 20_000)

  test.each([true, false])(
    'reads the new topic once its node becomes live (durable %s)',
    async (durable) => {
      const f = await createAnchoredApplyFixture({ durable })
      const known = new Set(f.appFetches)
      const reads = () => f.appFetches.filter((topicID) => !known.has(topicID))
      const commit = await f.build({ nonce: 'applied', removes: ['alice'] })
      const infoFor = f.hub.infoFor.bind(f.hub)
      const held = { active: true }
      vi.spyOn(f.hub, 'infoFor').mockImplementation((params) => {
        const info = infoFor(params)
        if (!held.active || f.mls.epoch() !== 2) return info
        return {
          ...info,
          nodes: info.nodes?.map((node) => ({
            ...node,
            state: 'superseded' as const,
            adoptedChild: node.adoptedChild ?? node.nodeID,
          })),
        }
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await commit.send()
      await vi.advanceTimersByTimeAsync(100)
      expect(f.mls.epoch()).toBe(2)
      expect(reads()).toEqual([])
      held.active = false
      await commit.adopt()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(reads()).toHaveLength(1)
    },
    20_000,
  )

  test.each([true, false])(
    'reads the new topic after a late activation and not before (durable %s)',
    async (durable) => {
      const delivered: Array<unknown> = []
      const f = await createAnchoredApplyFixture({
        durable,
        handlers: { 'chat/posted': ({ data }: { data: unknown }) => void delivered.push(data) },
      })
      const known = new Set(f.appFetches)
      const reads = () => f.appFetches.filter((topicID) => !known.has(topicID))
      const commit = await f.build({ nonce: 'applied', removes: ['alice'] })
      f.refuseProofs(true)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      await commit.send()
      await commit.adopt()
      await vi.advanceTimersByTimeAsync(0)
      const responder = await commit.respond()
      await responder.peer.protocol('chat').dispatch('chat/posted', { data: { label: 'early' } })
      await vi.advanceTimersByTimeAsync(0)
      expect(f.mls.epoch()).toBe(2)
      expect(reads()).toEqual([])
      f.refuseProofs(false)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(delivered).toEqual([{ label: 'early' }])
      expect(reads()).toHaveLength(1)
    },
    20_000,
  )

  test.each([true, false])(
    'receives a frame published before it subscribed to the new topic (durable %s)',
    async (durable) => {
      const delivered: Array<unknown> = []
      const f = await createAnchoredApplyFixture({
        durable,
        handlers: { 'chat/posted': ({ data }: { data: unknown }) => void delivered.push(data) },
      })
      const commit = await f.build({ nonce: 'applied', removes: ['alice'] })
      const reached = deferred<void>()
      const gate = deferred<void>()
      const known = new Set(f.appFetches)
      f.onSubscribe(async (topicID) => {
        if (f.mls.epoch() !== 2 || topicID === commit.topicID || known.has(topicID)) return
        reached.resolve()
        await gate.promise
      })
      await commit.send()
      await commit.adopt()
      const responder = await commit.respond()
      await reached.promise
      await responder.peer.protocol('chat').dispatch('chat/posted', { data: { label: 'early' } })
      await expect.poll(() => responder.appOutbox.list(), settling).toEqual([])
      const before = f.appFetches.length
      gate.resolve()
      await expect.poll(() => delivered, settling).toEqual([{ label: 'early' }])
      expect(new Set(f.appFetches.slice(before)).size).toBe(1)
    },
    20_000,
  )
})
