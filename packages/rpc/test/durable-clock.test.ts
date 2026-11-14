import { createMemorySourceWire, createVersionedDoubles } from '@kumiai/rpc-conformance'
import { versionedPeerParams } from '@kumiai/rpc-conformance/testing'
import { expect, test } from 'vitest'

import { legacyMigrationFixture } from '../../rpc-conformance/src/control-migration.js'
import { createMemoryMigrationBackend } from '../../rpc-conformance/src/memory-migration-backend.js'
import {
  createHostBoundary,
  cryptoHostMembers,
  type DurableWriterKind,
  peerDurableWriters,
  wrapPeerHost,
} from '../src/host-boundary.js'
import * as rpc from '../src/index.js'
import { createGroupPeer, createGroupPeerWithControlWalk } from '../src/peer.js'
import type { GroupPeerMLSParams, GroupPeerParams } from '../src/peer-types.js'
import type { GroupProtocolDefinition } from '../src/protocol.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import {
  createDurableTestCrypto,
  createFakeCrypto,
  createTestCompletion,
} from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryHostDatabase } from './fixtures/host-db.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { memoryOperationHost } from './fixtures/peer.js'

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
  expect(Object.getOwnPropertyDescriptor(owner, symbol)?.enumerable).toBe(false)
  expect(owner()).toBe(42)
  expect(clock.current()).toBe(7)
  expect(() => bindClock({ current: () => 8 }, owner)).toThrow(
    expect.objectContaining({ name: 'DurableClockError' }),
  )
})
test('host boundary projects the identical crypto durableClock', () => {
  expect(cryptoHostMembers.durableClock).toBe('data')
  const { params, clock } = fixture()
  Reflect.set(params.crypto, 'durableClock', clock)
  const boundary = createHostBoundary()
  const host = wrapPeerHost(boundary, params)
  expect(Reflect.get(host.crypto, 'durableClock')).toBe(clock)
  boundary.close()
  expect(Reflect.get(host.crypto, 'durableClock')).toBe(clock)
})

// Also catches omitted classifications if the source map's satisfies check is removed.
const _classified: Record<
  keyof GroupPeerParams<Record<string, GroupProtocolDefinition>> | keyof GroupPeerMLSParams,
  DurableWriterKind
> = peerDurableWriters

test.each(['missing', 'mixed'] as const)('peer rejects a %s pending-store brand', async (kind) => {
  const { params } = fixture()
  const pending = params.crypto.pending
  if (pending == null) throw new Error('Missing pending store')
  Reflect.deleteProperty(pending, brand)
  if (kind === 'mixed') bind({ current: () => 0 }, pending)
  let peer: ReturnType<typeof createGroupPeer> | undefined
  try {
    expect(() => {
      peer = createGroupPeer(params)
    }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
  } finally {
    await dispose(peer)
  }
})

test('the internal peer seam retains the resolved clock by identity', async () => {
  const db = createMemoryHostDatabase()
  const clock = db.clock('alice')
  const mls = createMemoryGroupMLS({
    hostDB: db,
    storageID: 'alice',
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(1),
  })
  const host = memoryOperationHost(mls)
  const crypto = createDurableTestCrypto({ durableClock: clock })
  const built = createGroupPeerWithControlWalk(
    versionedPeerParams({
      ...host,
      prepareBuild: bind(clock, host.prepareBuild),
      adopt: bind(clock, host.adopt),
      sourceWire: createMemorySourceWire(),
      hub: new FakeHub(),
      crypto,
      mls,
      openedDeliveryContext,
      completion: createTestCompletion(host.control.key, crypto.pending),
      appOutbox: db.appOutbox('alice', host.control.key),
      anchorStore: mls.anchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      appPublication: {
        assertRoot() {},
        snapshot: async () => null,
        prepare: async () => {
          throw new Error('No publisher')
        },
      },
      appOutboxLimit: 128,
      localDID: 'alice',
      protocols: {},
      handlers: {},
    }),
  )
  try {
    expect(Reflect.get(built, 'durableClock')).toBe(clock)
  } finally {
    await dispose(built.peer)
  }
})

test('fixture instrumentation rejects existing mixed brands without changing them', () => {
  const { params, clock } = fixture()
  const second = { current: () => 0 }
  const mls = bind(second, {})
  expect(() => versionedPeerParams({ ...params, mls })).toThrow(
    expect.objectContaining({ name: 'DurableClockError' }),
  )
  expect(Reflect.get(mls, brand)).toBe(second)
  expect(Reflect.get(params.crypto, brand)).toBe(clock)
})

test('fixture instrumentation requires explicit binding for captured function writers', () => {
  const { params } = fixture()
  expect(() => versionedPeerParams({ ...params, adopt: async () => {} })).toThrow(
    expect.objectContaining({ name: 'DurableClockError' }),
  )
})

test('fixture instrumentation wraps every object method and nested recovery writer', async () => {
  let committed = 0
  const params = versionedPeerParams({
    crypto: {
      pending: {
        persistOpened() {
          committed++
        },
      },
    },
    mls: {
      restoreRecovery() {
        committed++
        return committed
      },
      createRecoveryRequest() {
        committed++
      },
      prepareRecovery() {
        committed++
      },
      capturedRecovery: {
        create() {
          committed++
        },
      },
    },
    checkpoints: {
      futureWrite() {
        committed++
      },
    },
  })
  const clock = Reflect.get(params.mls, brand) as Clock
  for (const write of [
    () => params.mls.restoreRecovery(),
    () => params.mls.createRecoveryRequest(),
    () => params.mls.prepareRecovery(),
    () => params.mls.capturedRecovery.create(),
    () => params.checkpoints.futureWrite(),
    () => params.crypto.pending.persistOpened(),
  ]) {
    const before = clock.current()
    const writes = committed
    await write()
    expect(committed).toBe(writes + 1)
    expect(clock.current()).toBeGreaterThan(before)
  }
  expect(Object.getOwnPropertyDescriptor(params.mls, brand)?.enumerable).toBe(false)
})

test.each(['legacy', 'backend'] as const)(
  'host migration advances its clock once: %s',
  async (kind) => {
    const input = legacyMigrationFixture()
    const db = createMemoryHostDatabase(
      kind === 'legacy'
        ? { legacy: input }
        : {
            migration: createMemoryMigrationBackend(input),
          },
    )
    const id = input.source.key.groupID
    const before = db.writeVersion(id)
    await db.control(id, input.source.key).load()
    expect(db.writeVersion(id)).toBeGreaterThan(before)
    const migrated = db.writeVersion(id)
    await db.control(id, input.source.key).load()
    expect(db.writeVersion(id)).toBe(migrated)
  },
)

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

test('fixture instrumentation counts callbacks and writer ports returned by methods', async () => {
  let writes = 0
  const params = versionedPeerParams({
    crypto: { pending: {} },
    mls: {
      restoreRecovery() {
        return {
          onAccepted() {
            writes++
          },
        }
      },
      database() {
        return {
          externalWrite() {
            writes++
          },
        }
      },
    },
  })
  const clock = Reflect.get(params.mls, brand) as Clock
  const recovery = params.mls.restoreRecovery()
  const database = params.mls.database()
  for (const write of [() => recovery.onAccepted(), () => database.externalWrite()]) {
    const before = clock.current()
    const committed = writes
    await write()
    expect(writes).toBe(committed + 1)
    expect(clock.current()).toBeGreaterThan(before)
  }
})

test.each([false, true])(
  'fixture object writers count commit-then-reject (async=%s)',
  async (asynchronous) => {
    let committed = false
    const commit = () => {
      committed = true
      throw new Error('acknowledgement lost')
    }
    const params = versionedPeerParams({
      crypto: { pending: {} },
      completion: {
        complete: asynchronous ? async () => commit() : commit,
      },
    })
    const clock = Reflect.get(params.completion, brand) as Clock
    const before = clock.current()
    await expect(Promise.resolve().then(() => params.completion.complete())).rejects.toThrow(
      'acknowledgement lost',
    )
    expect(committed).toBe(true)
    expect(clock.current()).toBeGreaterThan(before)
  },
)

test('versioned double brands are non-enumerable and preserve existing owners', () => {
  const fixture = createVersionedDoubles()
  const owner = {}
  expect(fixture.bind(owner)).toBe(owner)
  expect(Reflect.get(owner, brand)).toBe(fixture.clock)
  expect(Object.getOwnPropertyDescriptor(owner, brand)?.enumerable).toBe(false)
  expect(() => createVersionedDoubles().bind(owner)).toThrow(
    expect.objectContaining({ name: 'DurableClockError' }),
  )
})

test('an unresolved double writer cannot leave a stable admission clock after committing', async () => {
  const released = Promise.withResolvers<void>()
  let committed = false
  const params = versionedPeerParams({
    crypto: { pending: {} },
    completion: {
      async complete() {
        committed = true
        await released.promise
      },
    },
  })
  const clock = Reflect.get(params.completion, brand) as Clock
  const before = clock.current()
  const writing = params.completion.complete()
  try {
    expect(committed).toBe(true)
    const admitted = clock.current()
    expect(admitted).toBeGreaterThan(before)
    expect(clock.current()).toBeGreaterThan(admitted)
  } finally {
    released.resolve()
    await writing
  }
})

test('crypto durableClock must identify its writer brand', async () => {
  const { params } = fixture()
  Reflect.set(params.crypto, 'durableClock', { current: () => 0 })
  let peer: ReturnType<typeof createGroupPeer> | undefined
  try {
    expect(() => {
      peer = createGroupPeer(params)
    }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
  } finally {
    await dispose(peer)
  }
})
