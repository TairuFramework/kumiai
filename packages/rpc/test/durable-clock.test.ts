import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { expect, test } from 'vitest'

import {
  createHostBoundary,
  type DurableWriterKind,
  peerDurableWriters,
  wrapPeerHost,
} from '../src/host-boundary.js'
import * as rpc from '../src/index.js'
import { createGroupPeer } from '../src/peer.js'
import type { GroupPeerParams } from '../src/peer-types.js'
import type { GroupProtocolDefinition } from '../src/protocol.js'
import { createFakeCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryHostDatabase } from './fixtures/host-db.js'

type Clock = { current(): number }
const brand = Symbol.for('@kumiai/rpc/durableClock')
function bind<TOwner extends object>(clock: Clock, owner: TOwner): TOwner {
  if (Reflect.get(owner, brand) === undefined)
    Object.defineProperty(owner, brand, { value: clock, configurable: true })
  return owner
}
const writers = [
  'crypto',
  'mls',
  'control',
  'checkpoints',
  'prepareBuild',
  'adopt',
  'completion',
  'anchorStore',
  'appCursorStore',
  'appOutbox',
  'appPublication',
  'internalOperations',
  'settleAcceptedRecovery',
  'reconcileAcceptedRecovery',
  'recoveryCompletion',
] as const
function fixture() {
  const clock = { current: () => 0 }
  const crypto = bind(
    clock,
    createFakeCrypto({
      pending: bind(clock, {
        persistOpened: async () => {},
        list: async () => [],
        complete: async () => {},
      }),
    }),
  )
  const params: GroupPeerParams<Record<string, GroupProtocolDefinition>> = {
    hub: new FakeHub(),
    sourceWire: createMemorySourceWire(),
    crypto,
    completion: bind(clock, createTestCompletion()),
    localDID: 'alice',
    protocols: {},
    handlers: {},
  }
  return { clock, params }
}
async function dispose(peer: ReturnType<typeof createGroupPeer> | undefined) {
  await peer?.dispose()
  await peer?.drained()
}
test.each(writers)(
  'obligated peer with an unbranded writer throws DurableClockError: %s',
  async (key) => {
    const { params } = fixture()
    const value = key === 'crypto' || key === 'completion' ? { ...params[key] } : () => {}
    Reflect.deleteProperty(value, brand)
    Reflect.set(params, key, value)
    let peer: ReturnType<typeof createGroupPeer> | undefined
    try {
      expect(() => {
        peer = createGroupPeer(params)
      }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
    } finally {
      await dispose(peer)
    }
  },
)
test.each(['mls', 'prepareBuild', 'adopt', 'appPublication', 'checkpoints'] as const)(
  'obligated peer with a writer on a second clock throws DurableClockError: %s',
  async (key) => {
    const { params } = fixture()
    Reflect.set(
      params,
      key,
      bind({ current: () => 0 }, () => {}),
    )
    let peer: ReturnType<typeof createGroupPeer> | undefined
    try {
      expect(() => {
        peer = createGroupPeer(params)
      }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
    } finally {
      await dispose(peer)
    }
  },
)
test('explicit durableVersion must match the writers', async () => {
  const { params } = fixture()
  Reflect.set(params, 'durableVersion', { current: () => 0 })
  let peer: ReturnType<typeof createGroupPeer> | undefined
  try {
    expect(() => {
      peer = createGroupPeer(params)
    }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
  } finally {
    await dispose(peer)
  }
})
test.each([undefined, null])('unobligated peer needs no clock (pending %s)', async (pending) => {
  const { params } = fixture()
  params.crypto = createFakeCrypto()
  Reflect.set(params.crypto, 'pending', pending)
  Reflect.deleteProperty(params.completion, brand)
  let peer: ReturnType<typeof createGroupPeer> | undefined
  expect(() => {
    peer = createGroupPeer(params)
  }).not.toThrow()
  if (peer === undefined) throw new Error('Missing peer')
  try {
    await expect(peer.resync()).resolves.toBeUndefined()
  } finally {
    await dispose(peer)
  }
})
test('durable clock binding is a declaration and preserves object identity', () => {
  expect(rpc).toHaveProperty('bindDurableClock')
  const clock = { current: () => 7 }
  const owner = () => 42
  const bindClock = Reflect.get(rpc, 'bindDurableClock') as (clock: Clock, owner: object) => object
  const symbol = Reflect.get(rpc, 'durableClockOf') as symbol
  expect(bindClock(clock, owner)).toBe(owner)
  expect(Reflect.get(owner, symbol)).toBe(clock)
  expect(owner()).toBe(42)
  expect(clock.current()).toBe(7)
  expect(() => bindClock({ current: () => 8 }, owner)).toThrow(
    expect.objectContaining({ name: 'DurableClockError' }),
  )
})
test('host boundary projects the identical crypto durableClock', () => {
  const { params, clock } = fixture()
  Reflect.set(params.crypto, 'durableClock', clock)
  const boundary = createHostBoundary()
  const host = wrapPeerHost(boundary, params)
  expect(Reflect.get(host.crypto, 'durableClock')).toBe(clock)
  boundary.close()
  expect(Reflect.get(host.crypto, 'durableClock')).toBe(clock)
})

type WidenedParams = GroupPeerParams<Record<string, GroupProtocolDefinition>> & {
  futureWriter?: () => void
}
// @ts-expect-error Every new peer parameter requires an explicit durable-writer classification.
const _widened: Record<keyof WidenedParams, DurableWriterKind> = peerDurableWriters

test('the memory host double moves its clock on commit even when acknowledgement rejects', async () => {
  const db = createMemoryHostDatabase()
  expect(db).toHaveProperty('writeVersion')
  const version = Reflect.get(db, 'writeVersion') as (groupID: string) => number
  expect(version('clock')).toBe(0)
  await db.seed('clock', new Uint8Array([1]))
  expect(version('clock')).toBe(1)
  db.commitThenRejectNext('seed')
  await expect(
    db.seed('clock', new Uint8Array([2]), {
      replace: true,
      expectedVersion: db.currentVersion('clock'),
    }),
  ).rejects.toThrow()
  expect(version('clock')).toBe(2)
  await db.loadState('clock')
  expect(version('clock')).toBe(2)
})
