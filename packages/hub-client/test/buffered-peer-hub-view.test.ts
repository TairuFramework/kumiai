import { randomIdentity } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { MailboxHub } from '@kumiai/hub-tunnel'
import { BackpressureError, encodeEnvelope } from '@kumiai/hub-tunnel'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  ledgerEntryDigest,
  readMessageEpoch,
} from '@kumiai/mls'
import { toB64 } from '@sozai/codec'
import { getLogger } from '@sozai/log'
import { createRuntime as createClockRuntime } from '@sozai/runtime'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'

import { createBufferedPeerHubView } from '../src/buffered-peer-hub-view.js'

// No sink is configured, so this logs nowhere; each test spies on `warn` for what it logged.
const logger = getLogger(['kumiai', 'hub-client', 'buffered-peer-hub-view-test'])

let ciphertext: Uint8Array
let futureCiphertext: Uint8Array
let frameEpoch: number
// A real MLS group yields one frame at its current epoch and one at the next.
beforeAll(async () => {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const { group } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID: 'group',
    resolveLedgerEntries,
  })
  ciphertext = await group.encrypt({ plaintext: new Uint8Array([1]) })
  frameEpoch = Number(group.epoch)
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
  const { newGroup } = await commitInvite({
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  futureCiphertext = await newGroup.encrypt({ plaintext: new Uint8Array([2]) })
  expect(readMessageEpoch(ciphertext)).toBe(BigInt(frameEpoch))
  expect(readMessageEpoch(futureCiphertext)).toBe(BigInt(frameEpoch + 1))
})
const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function fixture(reconnectTimeoutMs = 100) {
  const pending: Array<StoredMessage> = []
  let wake: (() => void) | undefined
  let closed = false
  let streamError: Error | undefined
  let epoch = frameEpoch
  let epochChanged: (() => void) | undefined
  const acked: Array<string> = []
  const hub = {
    subscribe: async () => {},
    publish: async () => ({ sequenceID: 'published', deduped: false }),
    receive: () => {
      closed = false
      return {
        [Symbol.asyncIterator]: async function* () {
          while (!closed) {
            if (streamError != null) throw streamError
            const frame = pending.shift()
            if (frame != null) yield frame
            else
              await new Promise<void>((resolve) => {
                wake = resolve
              })
          }
        },
        return: () => {
          closed = true
          wake?.()
        },
        ack: (id: string) => {
          acked.push(id)
        },
      }
    },
  } as MailboxHub
  const view = createBufferedPeerHubView({
    monotonicNow: createClockRuntime().monotonicNow,
    hub,
    peerDID: 'did:key:peer',
    groupID: 'group',
    logger,
    reconnectTimeoutMs,
    epochs: {
      inspectEpoch: readMessageEpoch,
      currentEpoch: () => epoch,
      onEpochChanged: (listener) => {
        epochChanged = listener
        return () => {
          epochChanged = undefined
        }
      },
    },
  })
  cleanup.push(view.dispose)
  const message = (sequenceID: string, future = false): StoredMessage => ({
    sequenceID,
    senderDID: 'did:key:peer',
    topicID: 'topic',
    payload: encodeEnvelope({
      v: 1,
      groupID: 'group',
      ciphertext: toB64(future ? futureCiphertext : ciphertext),
    }),
  })
  const push = async (...messages: Array<StoredMessage>) => {
    pending.push(...messages)
    wake?.()
    for (let index = 0; index < messages.length * 4 + 10; index++) await Promise.resolve()
  }
  return {
    view,
    message,
    push,
    acked,
    fail: () => {
      streamError = new Error('receive failed')
      wake?.()
    },
    rotate: () => {
      epoch++
      epochChanged?.()
    },
  }
}

test('a held future frame does not block a current frame', async () => {
  const f = fixture(1000)
  const receive = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = receive[Symbol.asyncIterator]()
  await f.push(f.message('future', true), f.message('current'))
  const next = iterator.next()
  const result = await Promise.race([
    next,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
  ])
  expect(result).toMatchObject({ value: { sequenceID: 'current' }, done: false })
  f.rotate()
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'future' }, done: false })
})

test('an epoch change wakes a reader parked on a held frame', async () => {
  // Expiry cannot release the reader inside the test timeout; only the epoch-change wake can.
  const f = fixture(3_600_000)
  const receive = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = receive[Symbol.asyncIterator]()
  const next = iterator.next()
  await f.push(f.message('future', true))
  f.rotate()
  expect(await next).toMatchObject({ value: { sequenceID: 'future' }, done: false })
})

test('a held frame expires and is logged and acknowledged when its commit never arrives', async () => {
  vi.useFakeTimers()
  const warning = vi.spyOn(logger, 'warn')
  const f = fixture()
  f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(f.message('future', true))
  await vi.advanceTimersByTimeAsync(101)
  expect(f.acked).toEqual(['future'])
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.reason === 'future-epoch-timeout',
    ),
  ).toBe(true)
})

test('held frames have a separate count cap and overflow is logged and acknowledged', async () => {
  const warning = vi.spyOn(logger, 'warn')
  const f = fixture()
  f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(...Array.from({ length: 17 }, (_, index) => f.message(`held-${index}`, true)))
  expect(f.acked).toEqual(['held-16'])
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.reason === 'future-epoch-capacity',
    ),
  ).toBe(true)
})

test('a replay of a queued sequence is delivered once', async () => {
  const f = fixture()
  const receive = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = receive[Symbol.asyncIterator]()
  await f.push(f.message('a'), f.message('a'), f.message('b'))
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'a' } })
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'b' } })
})

test('handoff overflow is logged and leaves its triggering frame unacknowledged for replay', async () => {
  const warning = vi.spyOn(logger, 'warn')
  const f = fixture()
  const receive = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = receive[Symbol.asyncIterator]()
  await f.push(...Array.from({ length: 257 }, (_, index) => f.message(`ready-${index}`)))
  for (let index = 0; index < 256; index++)
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: `ready-${index}` } })
  await expect(iterator.next()).rejects.toBeInstanceOf(BackpressureError)
  expect(f.acked).not.toContain('ready-256')
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.sequenceID === 'ready-256' && fields.reason === 'handoff-capacity',
    ),
  ).toBe(true)
})

test('receive after disposal throws without starting a drain', () => {
  const f = fixture()
  f.view.dispose()
  expect(() => f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })).toThrow(
    'disposed',
  )
})

test('a drain refuses a second reader until the first returns', async () => {
  const f = fixture()
  const first = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  expect(() => f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })).toThrow(
    'reader',
  )
  first.return?.()
  const next = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(f.message('successor'))
  expect(await next[Symbol.asyncIterator]().next()).toMatchObject({
    value: { sequenceID: 'successor' },
  })
})

test('a successor replaces an overflowed drain and drops held frames', async () => {
  const warning = vi.spyOn(logger, 'warn')
  const f = fixture(30_000)
  const first = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(
    f.message('held', true),
    ...Array.from({ length: 257 }, (_, index) => f.message(`ready-${index}`)),
  )
  first.return?.()
  const successor = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = successor[Symbol.asyncIterator]()
  for (let index = 0; index < 256; index++)
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: `ready-${index}` } })
  await f.push(f.message('new-frame'))
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'new-frame' }, done: false })
  expect(f.acked).toEqual(['held'])
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.sequenceID === 'held' && fields.reason === 'drain-replaced',
    ),
  ).toBe(true)
  expect(f.acked).not.toContain('ready-256')
})

const receiveParams = { subscriberDID: 'did:key:local', topicID: 'topic' }

async function settle() {
  for (let index = 0; index < 30; index++) await Promise.resolve()
}

test.each(['input', 'dispose'] as const)(
  'an immediate reader handoff preserves the successor wakeup (%s)',
  async (trigger) => {
    const f = fixture()
    const first = f.view.receive(receiveParams)
    const firstNext = first[Symbol.asyncIterator]().next()
    first.return?.()
    const successor = f.view.receive(receiveParams)
    let successorResult: IteratorResult<StoredMessage> | undefined
    const successorNext = successor[Symbol.asyncIterator]()
      .next()
      .then((result) => {
        successorResult = result
        return result
      })
    expect(await firstNext).toEqual({ done: true, value: undefined })
    expect(successorResult).toBeUndefined()
    if (trigger === 'input') await f.push(f.message('successor'))
    else f.view.dispose()
    await settle()
    expect(successorResult, `successor pending read must settle on ${trigger}`).toEqual(
      trigger === 'input'
        ? { done: false, value: expect.objectContaining({ sequenceID: 'successor' }) }
        : { done: true, value: undefined },
    )
    await successorNext
  },
)

test.each(['ready', 'held'] as const)(
  'a replay buffered before acknowledgement never reaches the reader (%s)',
  async (buffer) => {
    const f = fixture(30_000)
    const receive = f.view.receive(receiveParams)
    const iterator = receive[Symbol.asyncIterator]()
    const original = f.message('s1')
    await f.push(original)
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: 's1' } })
    // The hub can replay a known sequence with bytes claiming a future epoch.
    const replay = buffer === 'held' ? f.message('s1', true) : original
    await f.push(replay, f.message('s2'))
    await receive.ack?.('s1')
    expect(await iterator.next(), 'buffered acknowledged replay must be skipped').toMatchObject({
      done: false,
      value: { sequenceID: 's2' },
    })
    if (buffer === 'held') f.rotate()
    await f.push(f.message('s3'))
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: 's3' } })
    expect(f.acked, 'buffered replay is acknowledged again').toEqual(['s1', 's1'])
  },
)

test.each(['subscription', 'iterator'] as const)(
  'repeated reader return preserves successor ownership and settles all reads (%s)',
  async (api) => {
    const f = fixture()
    const a = f.view.receive(receiveParams)
    const aIterator = a[Symbol.asyncIterator]()
    const aNext = aIterator.next()
    if (api === 'subscription') a.return?.()
    else void aIterator.return?.()
    const b = f.view.receive(receiveParams)
    const bIterator = b[Symbol.asyncIterator]()
    let bResult: IteratorResult<StoredMessage> | undefined
    const bNext = bIterator.next().then((result) => {
      bResult = result
      return result
    })
    // Delayed cleanup uses the other return API, after B has acquired ownership.
    if (api === 'subscription') void aIterator.return?.()
    else a.return?.()
    let cError: unknown
    let cNext: Promise<IteratorResult<StoredMessage>> | undefined
    let cResult: IteratorResult<StoredMessage> | undefined
    try {
      const c = f.view.receive(receiveParams)
      cNext = c[Symbol.asyncIterator]()
        .next()
        .then((result) => {
          cResult = result
          return result
        })
    } catch (error) {
      cError = error
    }
    expect(await aNext).toEqual({ done: true, value: undefined })
    await f.push(f.message('first'), f.message('second'))
    expect(bResult, 'B must retain ownership after A returns again').toMatchObject({
      done: false,
      value: { sequenceID: 'first' },
    })
    await bNext
    expect(await bIterator.next()).toMatchObject({ value: { sequenceID: 'second' } })
    let bDisposed: IteratorResult<StoredMessage> | undefined
    const bPending = bIterator.next().then((result) => {
      bDisposed = result
      return result
    })
    f.view.dispose()
    f.view.dispose()
    await settle()
    expect(bDisposed, 'disposal must settle B pending read').toEqual({
      done: true,
      value: undefined,
    })
    if (cNext != null) {
      expect(cResult, 'disposal must settle C if it was admitted').toBeDefined()
      await cNext
    }
    expect(cError, 'occupied drain must reject C with a reader error').toMatchObject({
      name: 'BufferedPeerHubViewError',
      message: expect.stringContaining('reader'),
    })
    await bPending
  },
)

test('iterator throw releases only its reader and remains idempotent after handoff', async () => {
  const f = fixture()
  const a = f.view.receive(receiveParams)
  const aIterator = a[Symbol.asyncIterator]()
  const aNext = aIterator.next()
  const failure = new Error('reader cancelled')
  expect(aIterator.throw, 'reader iterator must support cancellation by throw').toBeTypeOf(
    'function',
  )
  await expect(aIterator.throw?.(failure)).rejects.toBe(failure)
  const b = f.view.receive(receiveParams)
  const bNext = b[Symbol.asyncIterator]().next()
  await expect(aIterator.throw?.(failure)).rejects.toBe(failure)
  expect(() => f.view.receive(receiveParams)).toThrow('reader')
  f.view.dispose()
  expect(await aNext).toEqual({ done: true, value: undefined })
  expect(await bNext).toEqual({ done: true, value: undefined })
})

test('a failed reader releases its ownership before a replacement drain starts', async () => {
  const f = fixture()
  const a = f.view.receive(receiveParams)
  const next = a[Symbol.asyncIterator]().next()
  f.fail()
  await expect(next).rejects.toThrow('receive failed')
  expect(
    () => f.view.receive(receiveParams),
    'failed read must release its ownership',
  ).not.toThrow()
})
