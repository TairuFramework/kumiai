import { createMemorySourceWire, createVersionedDoubles } from '@kumiai/rpc-conformance'
import { peerDurableWriterKeys, versionedPeerParams } from '@kumiai/rpc-conformance/testing'
import { defer } from '@sozai/async'
import { expect, expectTypeOf, test } from 'vitest'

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
const writers = Object.entries(peerDurableWriters)
  .filter(([, kind]) => kind === 'writer')
  .map(([key]) => key)

test('fixture writer keys exhaust the peer durable writer classification', () => {
  expect([...peerDurableWriterKeys].sort()).toEqual([...writers].sort())
})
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
  const released = defer<void>()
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

test.each(['crypto', 'mls', 'pending'] as const)(
  'fixture instrumentation rejects unbound durableClock evidence on %s',
  (key) => {
    const writes = createVersionedDoubles()
    const owner = { durableClock: writes.clock }
    const params = {
      crypto: { pending: key === 'pending' ? owner : {} },
      ...(key === 'crypto' ? { crypto: { ...owner, pending: {} } } : {}),
      ...(key === 'mls' ? { mls: owner } : {}),
    }
    expect(() => versionedPeerParams(params)).toThrow(
      expect.objectContaining({ name: 'DurableClockError' }),
    )
    expect(owner.durableClock).toBe(writes.clock)
  },
)

test('fixture instrumentation preserves an existing undefined durableClock member', () => {
  const crypto = { durableClock: undefined, pending: {} }
  const mls = { durableClock: undefined, save() {} }
  const params = versionedPeerParams({ crypto, mls })
  expect(params.crypto.durableClock).toBeUndefined()
  expect(crypto.durableClock).toBeUndefined()
  expect(params.mls.durableClock).toBeUndefined()
})

test.each([false, true])(
  'public binding rejects a different durableClock member (branded=%s)',
  (branded) => {
    const writes = createVersionedDoubles()
    const second = { current: () => 0 }
    const owner = { durableClock: second, save() {} }
    if (branded) bind(writes.clock, owner)
    expect(() => writes.bind(owner)).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
    expect(owner.durableClock).toBe(second)
  },
)

test.each(['crypto', 'mls', 'pending'] as const)(
  'fixture instrumentation rejects conflicting durableClock evidence on a branded %s',
  (key) => {
    const writes = createVersionedDoubles()
    const second = { current: () => 0 }
    const owner = bind(writes.clock, { durableClock: second })
    const params = {
      crypto: bind(writes.clock, { pending: key === 'pending' ? owner : {} }),
      ...(key === 'crypto' ? { crypto: bind(writes.clock, { ...owner, pending: {} }) } : {}),
      ...(key === 'mls' ? { mls: owner } : {}),
    }
    expect(() => versionedPeerParams(params)).toThrow(
      expect.objectContaining({ name: 'DurableClockError' }),
    )
    expect(owner.durableClock).toBe(second)
  },
)

test('counted function wrappers leave the raw writer unbranded and rejected', async () => {
  const writes = createVersionedDoubles()
  let committed = 0
  const raw = () => ++committed
  const counted = writes.write(raw)
  expect(Reflect.get(raw, brand)).toBeUndefined()
  expect(Reflect.get(counted, brand)).toBe(writes.clock)
  const before = writes.clock.current()
  expect(counted()).toBe(1)
  expect(writes.clock.current()).toBeGreaterThan(before)
  const { params } = fixture()
  let peer: ReturnType<typeof createGroupPeer> | undefined
  try {
    expect(() => {
      peer = createGroupPeer({ ...params, adopt: raw as never })
    }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
    expect(() => versionedPeerParams({ crypto: { pending: {} }, adopt: raw })).toThrow(
      expect.objectContaining({ name: 'DurableClockError' }),
    )
  } finally {
    await dispose(peer)
  }
})

test.each(['brand', 'member'] as const)(
  'counted function wrappers reject a raw writer with a different clock %s',
  (kind) => {
    const writes = createVersionedDoubles()
    const second = { current: () => 0 }
    const raw = () => {}
    Object.defineProperty(raw, kind === 'brand' ? brand : 'durableClock', { value: second })
    expect(() => writes.write(raw)).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
    expect(Reflect.get(raw, kind === 'brand' ? brand : 'durableClock')).toBe(second)
  },
)

test('public double binding counts every method, captured writer and nested port', async () => {
  const writes = createVersionedDoubles()
  let committed = 0
  const owner = writes.bind({
    save() {
      return ++committed
    },
    async complete() {
      return ++committed
    },
    capture() {
      return () => ++committed
    },
    nested: { save: () => ++committed },
  })
  const captured = owner.capture()
  for (const write of [
    () => owner.save(),
    () => owner.complete(),
    captured,
    () => owner.nested.save(),
  ]) {
    const before = writes.clock.current()
    const count = committed
    await write()
    expect(committed).toBe(count + 1)
    expect(writes.clock.current()).toBeGreaterThan(before)
  }
})

test.each([false, true])(
  'public double binding counts commit-then-reject (async=%s)',
  async (asynchronous) => {
    const writes = createVersionedDoubles()
    let committed = 0
    const commit = () => {
      committed++
      throw new Error('acknowledgement lost')
    }
    const owner = writes.bind({ save: asynchronous ? async () => commit() : commit })
    const before = writes.clock.current()
    await expect(Promise.resolve().then(() => owner.save())).rejects.toThrow('acknowledgement lost')
    expect(committed).toBe(1)
    expect(writes.clock.current()).toBeGreaterThan(before)
  },
)

test.each(['frozen', 'non-extensible', 'fixed method'] as const)(
  'unsupported double shapes fail with DurableClockError: %s',
  (kind) => {
    const make = () => {
      const owner = { save() {} }
      if (kind === 'frozen') return Object.freeze(owner)
      if (kind === 'non-extensible') return Object.preventExtensions(owner)
      Object.defineProperty(owner, 'save', { configurable: false, writable: false })
      return owner
    }
    expect(() => versionedPeerParams({ crypto: { pending: {} }, mls: make() })).toThrow(
      expect.objectContaining({ name: 'DurableClockError' }),
    )
    expect(() => createVersionedDoubles().bind(make())).toThrow(
      expect.objectContaining({ name: 'DurableClockError' }),
    )
  },
)

test.each(['frozen', 'non-extensible', 'fixed method', 'fixed accessor'] as const)(
  'public binding rejects unsupported shapes with DurableClockError: %s',
  (kind) => {
    const owner = { save() {} }
    if (kind === 'frozen') Object.freeze(owner)
    if (kind === 'non-extensible') Object.preventExtensions(owner)
    if (kind === 'fixed method')
      Object.defineProperty(owner, 'save', { configurable: false, writable: false })
    if (kind === 'fixed accessor')
      Object.defineProperty(owner, 'save', { configurable: false, get: () => () => {} })
    expect(() => createVersionedDoubles().bind(owner)).toThrow(
      expect.objectContaining({ name: 'DurableClockError' }),
    )
  },
)

test.each(['replacement', 'addition'] as const)(
  'public binding prevents an uncounted late writer: %s',
  (kind) => {
    const writes = createVersionedDoubles()
    let committed = 0
    const owner: { save?: () => number } = kind === 'replacement' ? { save: () => 0 } : {}
    expect(writes.bind(owner)).toBe(owner)
    expect(() => {
      owner.save = () => ++committed
    }).toThrow(TypeError)
    owner.save?.()
    expect(committed).toBe(0)
  },
)

test.each(['bind', 'write'] as const)(
  'counted callbacks prevent uncounted late writer methods: %s',
  (kind) => {
    const writes = createVersionedDoubles()
    let committed = 0
    const raw: (() => void) & { save?: () => number } = () => {}
    const owner: typeof raw = kind === 'bind' ? writes.bind(raw) : writes.write(raw)
    expect(Reflect.get(owner, brand)).toBe(writes.clock)
    expect(() => {
      owner.save = () => ++committed
    }).toThrow(TypeError)
    owner.save?.()
    expect(committed).toBe(0)
    expect(Object.hasOwn(raw, brand)).toBe(false)
  },
)

test.each(['getter port', 'getter writer', 'setter'] as const)(
  'public binding rejects accessor writers before branding: %s',
  (kind) => {
    const writes = createVersionedDoubles()
    let accessed = 0
    let committed = 0
    const save = () => ++committed
    const descriptor: PropertyDescriptor =
      kind === 'setter'
        ? { set: save }
        : {
            get: () => {
              accessed++
              return kind === 'getter port' ? { save } : save
            },
          }
    const owner = Object.defineProperty({}, 'writer', { ...descriptor, configurable: true })
    expect(() => writes.bind(owner)).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
    expect(Object.hasOwn(owner, brand)).toBe(false)
    expect(accessed).toBe(0)
    expect(committed).toBe(0)
  },
)

test('public binding rejects inherited accessor writers', () => {
  const writes = createVersionedDoubles()
  let committed = 0
  class Store {
    set state(_value: number) {
      committed++
    }
  }
  const owner = new Store()
  expect(() => writes.bind(owner)).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
  expect(Object.hasOwn(owner, brand)).toBe(false)
  expect(committed).toBe(0)
})

test.each([
  ['nested', 'getter'],
  ['nested', 'setter'],
  ['returned', 'getter'],
  ['returned', 'setter'],
] as const)('public binding rejects accessor-only writer ports: %s %s', (kind, accessor) => {
  const writes = createVersionedDoubles()
  let accessed = 0
  const port = Object.defineProperty(
    {},
    'writer',
    accessor === 'getter'
      ? {
          get() {
            accessed++
            return { save() {} }
          },
        }
      : {
          set(_value: unknown) {
            accessed++
          },
        },
  )
  expect(() => {
    if (kind === 'nested') writes.bind({ port })
    else writes.bind({ capture: () => port }).capture()
  }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
  expect(accessed).toBe(0)
})

test('public binding rejects an inherited clock brand with raw overrides', () => {
  const writes = createVersionedDoubles()
  const parent = writes.bind({ save() {} })
  const child: object = Object.create(parent)
  Object.defineProperty(child, 'save', { value() {} })
  expect(Object.hasOwn(child, brand)).toBe(false)
  expect(() => writes.bind(child)).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
})

test.each(['crypto', 'mls', 'pending', 'returned port'] as const)(
  'peer instrumentation rejects an inherited clock brand with raw overrides: %s',
  (kind) => {
    const writes = createVersionedDoubles()
    const parent = writes.bind({ save() {} })
    const child: object = Object.create(parent)
    Object.defineProperty(child, 'save', { value() {} })
    const make = () => {
      if (kind === 'crypto') {
        Object.defineProperty(child, 'pending', { value: {} })
        return versionedPeerParams({ crypto: child })
      }
      if (kind === 'pending') return versionedPeerParams({ crypto: { pending: child } })
      if (kind === 'returned port') {
        const params = versionedPeerParams({
          crypto: writes.bind({ pending: {} }),
          mls: { restoreRecovery: () => child },
        })
        params.mls.restoreRecovery()
        return params
      }
      return versionedPeerParams({ crypto: { pending: {} }, mls: child })
    }
    expect(make).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
    expect(Object.hasOwn(child, brand)).toBe(false)
  },
)

test.each(['public binding', 'peer instrumentation'] as const)(
  '%s rejects a clock brand inherited from a proxy',
  (kind) => {
    const writes = createVersionedDoubles()
    const parent = versionedPeerParams({
      crypto: writes.bind({ pending: {} }),
      mls: { save() {} },
    }).mls
    const child: object = Object.create(parent)
    Object.defineProperty(child, 'save', { value() {} })
    expect(Object.hasOwn(parent, brand)).toBe(true)
    expect(Object.hasOwn(child, brand)).toBe(false)
    expect(() => {
      if (kind === 'public binding') writes.bind(child)
      else versionedPeerParams({ crypto: { pending: {} }, mls: child })
    }).toThrow(expect.objectContaining({ name: 'DurableClockError' }))
  },
)

test('peer writer classification cannot be changed by a consumer', () => {
  expect(() => Object.defineProperty(peerDurableWriterKeys, '0', { value: 'hub' })).toThrow(
    TypeError,
  )
  expect(peerDurableWriterKeys[0]).toBe('crypto')
  expectTypeOf(peerDurableWriterKeys).toEqualTypeOf<Readonly<typeof peerDurableWriterKeys>>()
  expectTypeOf(peerDurableWriterKeys).toExtend<readonly [string, ...Array<string>]>()
})
