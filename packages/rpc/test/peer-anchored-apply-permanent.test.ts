import { defineErrors } from '@sozai/error'
import { afterEach, expect, test, vi } from 'vitest'

import { COMMIT_FRAME_VERSION, encodeCommitFrame } from '../src/commit-frame.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND, HANDSHAKE_VERSION } from '../src/handshake.js'
import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'
import { MissingLedgerEntriesError } from './fixtures/memory-group-mls.js'

const StorageErrors = defineErrors('ST', {
  CONNECTION_DOWN: 'unavailable',
  WRITE_UNSURE: 'outcomeUnknown',
})

afterEach(async () => {
  vi.useRealTimers()
  await disposeAnchoredApply()
})

const commitFrame = encodeCommitFrame({
  commit: new Uint8Array(8),
  sealedEntries: new Uint8Array(),
})
const foreignHandshake = encodeHandshakeFrame({
  kind: HANDSHAKE_KIND.commit,
  payload: commitFrame,
})
foreignHandshake[2] = HANDSHAKE_VERSION + 1

const malformed = {
  'undecodable handshake': new Uint8Array([1, 2, 3]),
  'unsupported handshake version': foreignHandshake,
  'wrong kind': encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.recoveryRequest,
    payload: commitFrame,
  }),
  'undecodable commit frame': encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: new Uint8Array([COMMIT_FRAME_VERSION, 255, 0, 0, 0]),
  }),
  'unsupported commit frame version': encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: Uint8Array.from([COMMIT_FRAME_VERSION + 1, ...commitFrame.subarray(1)]),
  }),
}

const names = Object.keys(malformed) as Array<keyof typeof malformed>

const recovered = { timeout: 8000 }

test.each(names)(
  'an adopted %s recovers past the commit without a new event',
  async (name) => {
    const f = await createAnchoredApplyFixture()
    const commit = await f.build({ nonce: 'malformed', payload: malformed[name] })
    await commit.send()
    await commit.adopt()
    await commit.respond()
    await expect.poll(() => f.mls.epoch(), recovered).toBe(3)
    await expect
      .poll(() => f.events.map(({ trigger, phase }) => [trigger, phase]), recovered)
      .toContainEqual(['automatic', 'succeeded'])
    expect(f.attempts).toEqual([])
    expect((await f.cursor())?.stranded).toBeUndefined()
    await f.seal()
  },
  15000,
)

test.each(['delivery', 'lifecycle'] as const)(
  'a refused commit starts recovery on its own (%s)',
  async (route) => {
    const f = await createAnchoredApplyFixture({ acceptsCommitter: (did) => did !== 'alice' })
    const commit = await f.build({ nonce: 'refused' })
    if (route === 'lifecycle') commit.fail(new Error('store unavailable'))
    await commit.send()
    await commit.adopt()
    await commit.respond()
    if (route === 'lifecycle') {
      await expect.poll(() => f.attempts).not.toHaveLength(0)
      commit.heal()
      await f.member.peer.resync()
    }
    await expect.poll(() => f.mls.epoch(), recovered).toBe(3)
  },
  15000,
)

test('a restart on a stranded cursor resumes recovery', async () => {
  const f = await createAnchoredApplyFixture()
  const commit = await f.build({ nonce: 'malformed', payload: malformed['wrong kind'] })
  await commit.send()
  await commit.adopt()
  await expect.poll(async () => (await f.cursor())?.stranded, recovered).toBe(true)
  await f.member.peer.dispose()
  await commit.respond()
  const restarted = f.restart()
  await expect.poll(() => restarted.mls.epoch(), recovered).toBe(3)
}, 15000)

test.each([
  ['missing ledger entries', new MissingLedgerEntriesError(['missing'])],
  ['a processing error', new Error('processing failed')],
] as const)('%s keeps retrying and never strands', async (_name, failure) => {
  const f = await createAnchoredApplyFixture()
  const commit = await f.build({ nonce: 'transient' })
  commit.fail(failure)
  await commit.send()
  await commit.adopt()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  for (let step = 0; step < 600 && f.attempts.length < 12; step++) {
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await f.cursor())?.stranded).toBeUndefined()
  }
  expect(f.attempts.length).toBeGreaterThanOrEqual(12)
  expect(f.events).toEqual([])
  commit.heal()
  for (let step = 0; step < 800 && f.mls.epoch() === 1; step++)
    await vi.advanceTimersByTimeAsync(10_000)
  expect(f.mls.epoch()).toBe(2)
})

test.each([
  ['missing ledger entries', new MissingLedgerEntriesError(['missing'])],
  ['a processing error', new Error('processing failed')],
] as const)('%s on a delivery is retried in an idle group', async (_name, failure) => {
  const f = await createAnchoredApplyFixture()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const commit = await f.build({ nonce: 'idle' })
  commit.fail(failure)
  await commit.send()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.attempts).toHaveLength(1)
  for (let step = 0; step < 100 && f.attempts.length < 10; step++) {
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await f.cursor())?.stranded).toBeUndefined()
  }
  expect(f.attempts.length).toBeGreaterThanOrEqual(10)
  await f.seal()
  commit.heal()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(f.mls.epoch()).toBe(2)
  const settled = f.attempts.length
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.attempts).toHaveLength(settled)
  expect(f.events).toEqual([])
})

test('an undecided malformed commit is skipped for its adopted sibling', async () => {
  const f = await createAnchoredApplyFixture()
  const lost = await f.build({ nonce: 'lost', payload: malformed['unsupported handshake version'] })
  const winner = await f.build({ nonce: 'winner', removes: ['dave'] })
  await lost.send()
  await expect.poll(() => f.errors).toHaveLength(1)
  await f.member.peer.resync()
  expect((await f.cursor())?.stranded).toBeUndefined()
  await f.seal()
  await winner.send()
  await winner.adopt()
  await expect.poll(() => f.mls.epoch()).toBe(2)
  expect(f.attempts).toEqual([winner.digest])
  expect(f.events).toEqual([])
})

test.each([false, true])(
  'a malformed commit adopted after its delivery is noticed while idle (durable %s)',
  async (durable) => {
    const f = await createAnchoredApplyFixture({ durable })
    const commit = await f.build({ nonce: 'late', payload: malformed['wrong kind'] })
    await commit.send()
    await expect.poll(() => f.errors).toHaveLength(1)
    expect((await f.cursor())?.stranded).toBeUndefined()
    expect(f.events).toEqual([])
    await commit.adopt()
    await commit.respond()
    await expect.poll(() => f.mls.epoch(), { timeout: 12000 }).toBe(3)
  },
  20000,
)

const failedDelivery = async () => {
  const f = await createAnchoredApplyFixture()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const idle = vi.getTimerCount()
  const failure = new Error('processing failed')
  const commit = await f.build({ nonce: 'idle' })
  commit.fail(failure)
  await commit.send()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.attempts).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(idle + 1)
  return { ...f, commit, failure, idle }
}

test('a walk that succeeds elsewhere leaves one last pass', async () => {
  const f = await failedDelivery()
  f.commit.heal()
  await f.member.peer.resync()
  expect(f.mls.epoch()).toBe(2)
  await vi.advanceTimersByTimeAsync(10_000)
  const fetches = vi.spyOn(f.hub, 'fetchTopic')
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.attempts).toHaveLength(2)
  expect(fetches).not.toHaveBeenCalled()
})

test('disposing the peer stops the retry', async () => {
  const f = await failedDelivery()
  await f.member.peer.dispose()
  expect(vi.getTimerCount()).toBe(f.idle)
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.attempts).toHaveLength(1)
})

test('a disconnect stops the retry until the reconnect', async () => {
  const f = await failedDelivery()
  await f.hubEvents.emit('status', { type: 'disconnected' })
  expect(vi.getTimerCount()).toBe(f.idle)
  f.commit.heal()
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.attempts).toHaveLength(1)
  await f.hubEvents.emit('status', { type: 'connected' })
  await vi.advanceTimersByTimeAsync(0)
  expect(f.mls.epoch()).toBe(2)
})

test('a strand stops the retry', async () => {
  const f = await failedDelivery()
  const bad = await f.build({ nonce: 'bad', payload: malformed['wrong kind'] })
  await bad.send()
  await bad.adopt()
  await f.member.peer.resync()
  expect((await f.cursor())?.stranded).toBe(true)
  const { length } = f.attempts
  const fetches = vi.spyOn(f.hub, 'fetchTopic')
  await vi.advanceTimersByTimeAsync(300_000)
  expect(f.attempts).toHaveLength(length)
  const commitFetches = fetches.mock.calls.filter(([query]) => query.topicID === bad.topicID)
  expect(commitFetches).toEqual([])
})

test('the walk retry and the lifecycle retry never run together', async () => {
  const f = await failedDelivery()
  await expect(f.member.peer.resync()).rejects.toBe(f.failure)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.attempts).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(f.idle + 1)
  const second = await f.build({ nonce: 'second' })
  second.fail(f.failure)
  await second.send()
  await vi.advanceTimersByTimeAsync(10)
  expect(f.attempts).toHaveLength(2)
  expect(vi.getTimerCount()).toBe(f.idle + 1)
  await vi.advanceTimersByTimeAsync(2000)
  expect(f.attempts).toHaveLength(3)
  expect(vi.getTimerCount()).toBe(f.idle + 1)
})

test('repeated failures keep one timer', async () => {
  const f = await failedDelivery()
  const second = await f.build({ nonce: 'second' })
  second.fail(f.failure)
  await second.send()
  await vi.advanceTimersByTimeAsync(0)
  expect(vi.getTimerCount()).toBe(f.idle + 1)
  await vi.advanceTimersByTimeAsync(1010)
  expect(f.attempts).toHaveLength(3)
  expect(vi.getTimerCount()).toBe(f.idle + 1)
})

test.each([1, 2, 3, 4].flatMap((position) => [1, 2].map((count) => ({ position, count }))))(
  'an anchored peer receives on its new topics after failed reads (first $position, count $count)',
  async ({ position, count }) => {
    const changes: Array<unknown> = []
    const f = await createAnchoredApplyFixture({
      handlers: { 'chat/changed': ({ data }: { data: unknown }) => void changes.push(data) },
    })
    await f.seal()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const readEpoch = f.mls.readEpoch.bind(f.mls)
    let reads = 0
    let failures = 0
    const last = position + count - 1
    vi.spyOn(f.mls, 'readEpoch').mockImplementation(async () => {
      if (f.mls.epoch() === 2 && ++reads >= position && reads <= last) {
        failures++
        throw new Error('store unavailable')
      }
      return await readEpoch()
    })
    const commit = await f.build({ nonce: 'applied', removes: ['alice'] })
    await commit.send()
    await commit.adopt()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(failures).toBe(count)
    const responder = await commit.respond()
    await responder.peer.protocol('chat').dispatch('chat/changed', { data: { label: 'after' } })
    await vi.advanceTimersByTimeAsync(1000)
    expect(changes).toEqual([{ label: 'after' }])
  },
)

test.each(['CONNECTION_DOWN', 'WRITE_UNSURE'] as const)(
  'a restarted anchored peer sends and delivers nothing until it can read its epoch (%s)',
  async (reason) => {
    const changes: Array<unknown> = []
    const f = await createAnchoredApplyFixture({
      handlers: { 'chat/changed': ({ data }: { data: unknown }) => void changes.push(data) },
    })
    const carol = await f.openMember({ localDID: 'carol' })
    await f.member.peer.dispose()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const restarted = f.restart()
    const readEpoch = vi
      .spyOn(restarted.mls, 'readEpoch')
      .mockImplementation(async () => await Promise.reject(StorageErrors.create(reason)))
    const publish = vi.spyOn(f.hub, 'publish')
    await carol.peer.protocol('chat').dispatch('chat/changed', { data: { label: 'waiting' } })
    const sent = restarted.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { label: 'own' } })
      .then(
        () => 'sent',
        () => 'rejected',
      )
    await vi.advanceTimersByTimeAsync(5000)
    expect(readEpoch.mock.calls.length).toBeGreaterThan(1)
    expect(restarted.peer.isActivated()).toBe(false)
    expect(changes).toEqual([])
    expect(publish.mock.calls.filter(([{ senderDID }]) => senderDID === 'bob')).toEqual([])
    readEpoch.mockRestore()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(restarted.peer.isActivated()).toBe(true)
    expect(changes).toEqual([{ label: 'waiting' }])
    expect(await sent).toBe('rejected')
    await restarted.peer.protocol('chat').dispatch('chat/changed', { data: { label: 'after' } })
    expect(publish.mock.calls.filter(([{ senderDID }]) => senderDID === 'bob')).not.toEqual([])
  },
)
