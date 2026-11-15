import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubFetchTopicParams } from '@kumiai/hub-tunnel'
import { createMemorySourceWireAuthority } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppLane } from '../src/app-lane.js'
import * as appLane from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const position = (n: number) => String(n).padStart(12, '0')
const anchorAt = (epoch: number) => ({ epoch, secret: fakeEpochSecret(epoch, APP_TOPIC_LABEL) })
const topicAt = (epoch: number) => protocolTopic({ ...anchorAt(epoch), protocol: 'chat' })

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function fixture(epoch = 34) {
  vi.useFakeTimers()
  const hub = new FakeHub()
  const secret = new Uint8Array(32).fill(81)
  const rows = new Map<string, PendingAppFrame>()
  const reader = createFakeCrypto({
    epoch: 1,
    retainedEpochs: 2,
    localDID: 'bob',
    pending: {
      persistOpened: async (_state, record) => {
        rows.set(record.frame.id, record)
      },
      list: async () => [...rows.values()],
      complete: async (id) => {
        rows.delete(id)
      },
    },
  })
  const allowed = new Set<string>()
  const fetch = hub.fetchTopic.bind(hub)
  const requests: Array<HubFetchTopicParams> = []
  vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
    requests.push(params)
    if ([1, 2].some((at) => topicAt(at) === params.topicID) && !allowed.has(params.topicID))
      throw new Error('App fetch unavailable')
    return fetch(params)
  })
  const starts: Array<() => void> = []
  const create = appLane.createAppLane
  const lanes: Array<AppLane> = []
  vi.spyOn(appLane, 'createAppLane').mockImplementation((params) => {
    const lane = create({
      ...params,
      scheduleDelivery: (start) => starts.push(start),
      scheduleDrain: async () => {},
    })
    lanes.push(lane)
    return lane
  })
  const cursor = createMemoryAppCursorStore()
  const loads = vi.spyOn(cursor, 'load')
  const anchorStore = createMemoryAnchorStore({ anchor: anchorAt(epoch) })
  const seen: Array<string> = []
  const handlerGate = defer<void>()
  let holdHandler = false
  const members: Array<TestPeer> = []
  const key = { groupID: 'memory-group', incarnation: 1 }
  const authority = createMemorySourceWireAuthority(key)
  const start = async (restartOf?: TestPeer, sourceWire = authority.gate) => {
    reader.setEpoch(epoch)
    const member = makeMLSPeer(hub, 'bob', secret, {
      epoch,
      crypto: restartOf === undefined ? reader : reader.restart(),
      sourceWire,
      anchorStore,
      appCursorStore: cursor,
      ...(restartOf === undefined ? {} : { restartOf }),
      handlers: {
        'chat/posted': async (ctx: { frame: { position: string } }) => {
          seen.push(ctx.frame.position)
          if (holdHandler) await handlerGate.promise
        },
      },
    })
    members.push(member)
    await member.peer.replay()
    const lane = lanes.at(-1)
    if (lane === undefined) throw new Error('Missing peer app lane')
    return { member, lane }
  }
  const senders = new Map<number, ReturnType<typeof createFakeCrypto>>()
  const stage = async (at: number, n: number, opened = true) => {
    const topicID = topicAt(at)
    let sender = senders.get(at)
    if (sender === undefined) {
      sender = createFakeCrypto({ epoch: at, localDID: 'alice' })
      senders.set(at, sender)
    }
    const bytes = await sender.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { n } }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const published = await hub.publish({
      senderDID: 'alice',
      topicID,
      payload: bytes,
      retain: 'log',
    })
    const frame = {
      ...key,
      id: appLane.frameID(topicID, bytes),
      topicID,
      protocol: 'chat',
      segment: at,
      position: published.sequenceID,
    }
    if (opened) {
      reader.setEpoch(Math.max(reader.epoch(), at))
      await reader.unwrap({ bytes, expectedAAD: encodeAppAAD({ topicID, intent: 'log' }), frame })
    }
    return frame
  }
  const workers = async () => {
    for (const start of starts.splice(0)) start()
    await vi.advanceTimersByTimeAsync(0)
  }
  onTestFinished(async () => {
    handlerGate.resolve()
    for (const member of members) await member.peer.dispose()
  })
  return {
    hub,
    secret,
    rows,
    reader,
    allowed,
    requests,
    cursor,
    loads,
    anchorStore,
    seen,
    authority,
    start,
    stage,
    workers,
    holdHandler: () => {
      holdHandler = true
    },
    releaseHandler: () => handlerGate.resolve(),
  }
}

test("expired segment's staged record waits for its walk", async () => {
  const f = await fixture()
  const first = await f.stage(1, 1)
  const { lane } = await f.start()
  lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  expect(f.rows.size).toBe(1)
  f.holdHandler()
  f.allowed.add(topicAt(1))
  await lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([first.position])
  expect(f.hub.requestedRetention(topicAt(1))).toBeGreaterThan(0)
  expect(lane.stagedOnlySegments()).toEqual([
    { incarnation: 1, anchorEpoch: 1, topicID: topicAt(1) },
  ])
  // Expiry must keep the cursor while completion is still outstanding.
  const pulls = f.requests.filter((request) => request.topicID === topicAt(1)).length
  await lane.deliver()
  expect(f.requests.filter((request) => request.topicID === topicAt(1))).toHaveLength(pulls)
  await expect(lane.dropFrame(topicAt(1), first.position)).rejects.toThrow('app frame is pending')
  expect(f.loads.mock.calls.filter(([topic]) => topic === topicAt(1))).toHaveLength(1)
  f.releaseHandler()
  await f.workers()
  await lane.idle()
  expect(f.seen).toEqual([first.position])
  expect(f.rows.size).toBe(0)
  expect(lane.deliveryWalk().topics()).not.toContain(topicAt(1))
  expect(lane.stagedOnlySegments()).toEqual([])
})

test('restart after truncation rebuilds staged-only segments', async () => {
  const f = await fixture()
  const newer = [await f.stage(2, 1), await f.stage(2, 2)]
  const older = [await f.stage(1, 1), await f.stage(1, 2)]
  const frames = [...older, ...newer]
  await f.anchorStore.save({
    anchor: anchorAt(2),
    departing: [{ anchor: anchorAt(1), departedAt: 2 }],
  })
  const original = await f.start()
  await original.lane.deliver().catch((error: unknown) => {
    expect(error).toEqual(new Error('App fetch unavailable'))
  })
  const subscriptions = [1, 2].map((at) => f.hub.subscribeAttempts(topicAt(at)))
  await original.member.peer.dispose()
  await f.anchorStore.save({ anchor: anchorAt(34) })
  const { member, lane } = await f.start(original.member)
  expect((await member.anchorStore.load())?.departing).toBeUndefined()
  expect(lane.stagedOnlySegments()).toEqual([
    { incarnation: 1, anchorEpoch: 1, topicID: topicAt(1) },
    { incarnation: 1, anchorEpoch: 2, topicID: topicAt(2) },
  ])
  await f.workers()
  expect(f.seen).toEqual([])
  f.allowed.add(topicAt(2))
  await lane.deliver().catch((error: unknown) => {
    expect(error).toEqual(new Error('App fetch unavailable'))
  })
  await f.workers()
  expect(f.seen).toEqual([])
  f.allowed.add(topicAt(1))
  await lane.deliver()
  await f.workers()
  expect(f.seen).toEqual(frames.map((frame) => frame.position))
  for (const [index, at] of [1, 2].entries()) {
    const previous = subscriptions[index]
    expect(previous).toBeGreaterThan(0)
    expect(f.hub.subscribeAttempts(topicAt(at))).toBeGreaterThan(previous ?? 0)
  }
  expect(f.rows.size).toBe(0)
  expect(lane.deliveryWalk().topics()).not.toContain(topicAt(1))
  expect(lane.deliveryWalk().topics()).not.toContain(topicAt(2))
  expect(lane.stagedOnlySegments()).toEqual([])
})

test('pruned record delivered after gap', async () => {
  const f = await fixture()
  const frame = await f.stage(1, 1)
  await f.cursor.save({ topicID: topicAt(1), position: position(0) })
  const { lane } = await f.start()
  lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  f.hub.trim(topicAt(1), position(999))
  f.allowed.add(topicAt(1))
  await lane.deliver()
  expect(f.cursor.history(topicAt(1))).toEqual([position(0)])
  await f.workers()
  expect(f.seen).toEqual([frame.position])
  expect(f.rows.size).toBe(0)
  expect(
    f.requests.some((request) => request.topicID === topicAt(1) && request.after === position(0)),
  ).toBe(true)
})

test('removal straight after staging delivers in position order only after commit', async () => {
  const f = await fixture(2)
  const first = await f.stage(1, 1)
  const second = await f.stage(1, 2)
  // Restore the saved rows in reverse insertion order.
  const saved = [...f.rows.values()].reverse()
  f.rows.clear()
  for (const record of saved) f.rows.set(record.frame.id, record)
  const { member } = await f.start()
  f.allowed.add(topicAt(1))
  f.allowed.add(topicAt(2))
  let entered = false
  const commit = defer<void>()
  const save = member.database.saveState.bind(member.database)
  vi.spyOn(member.database, 'saveState').mockImplementation(async (...args) => {
    f.authority.revoke(new Error('Removal source closed at submission'))
    entered = true
    await commit.promise
    return save(...args)
  })
  onTestFinished(() => commit.resolve())
  await publishCommit({
    hub: f.hub,
    senderDID: 'alice',
    recoverySecret: f.secret,
    epoch: 2,
    authenticator: member.mls.authenticator(),
    removes: ['bob'],
  })
  const pulling = member.peer.resync().catch(() => {})
  await vi.waitFor(() => expect(entered).toBe(true))
  await f.workers()
  expect(member.database.terminal('bob')).toBe(false)
  expect(f.seen).toEqual([])
  commit.resolve()
  await pulling
  await f.workers()
  expect(member.database.terminal('bob')).toBe(true)
  expect(f.seen).toEqual([first.position, second.position])
  expect(f.rows.size).toBe(0)
})

test('a provisional startup closure resumes walk delivery with earlier sealed bytes first', async () => {
  const f = await fixture(1)
  const q = await f.stage(1, 1, false)
  const p = await f.stage(1, 2)
  const entered = defer<void>()
  const release = defer<void>()
  const load = f.anchorStore.load.bind(f.anchorStore)
  vi.spyOn(f.anchorStore, 'load').mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return load()
  })
  onTestFinished(() => release.resolve())
  const starting = f.start()
  await entered.promise
  f.authority.revoke(new Error('Provisional closure without a terminal commit'))
  release.resolve()
  const original = await starting
  await original.member.peer.retryAppDelivery()
  await f.workers()
  expect(original.member.database.terminal('bob')).toBe(false)
  expect(f.seen, 'user ruling 2026-11-14: provisional closure holds p without walk proof').toEqual(
    [],
  )
  expect([...f.rows.keys()]).toEqual([p.id])
  expect(await f.cursor.load(topicAt(1))).toBeNull()

  await original.member.peer.dispose()
  const fresh = createMemorySourceWireAuthority({ groupID: 'memory-group', incarnation: 1 })
  const { lane } = await f.start(original.member, fresh.gate)
  f.allowed.add(topicAt(1))
  await lane.deliver()
  await f.workers()
  expect(f.seen, 'fresh authority proves q before delivering saved p').toEqual([
    q.position,
    p.position,
  ])
  expect(f.rows.size).toBe(0)
})

test('a running-source revocation whose terminal write rolls back keeps records held', async () => {
  const f = await fixture(2)
  const frame = await f.stage(1, 1)
  const { member, lane } = await f.start()
  f.allowed.add(topicAt(1))
  f.allowed.add(topicAt(2))
  const rejected = new Error('Terminal write rolled back')
  const save = vi.spyOn(member.database, 'saveState').mockImplementation(async () => {
    f.authority.revoke(new Error('Removal source closed at submission'))
    throw rejected
  })
  await publishCommit({
    hub: f.hub,
    senderDID: 'alice',
    recoverySecret: f.secret,
    epoch: 2,
    authenticator: member.mls.authenticator(),
    removes: ['bob'],
  })
  await member.peer.resync().catch(() => {})
  await vi.waitFor(() => expect(save).toHaveBeenCalled())
  expect(member.database.terminal('bob')).toBe(false)
  expect(member.mls.sendAdmission()).toMatchObject({ admissible: true, epoch: 2 })
  await member.peer.retryAppDelivery()
  await lane.deliver()
  await f.workers()
  await lane.idle()
  expect(f.seen, 'a rolled-back terminal write grants no plaintext-only order').toEqual([])
  expect([...f.rows.keys()]).toEqual([frame.id])
})
