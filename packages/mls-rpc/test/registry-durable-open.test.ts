import type { MultiKeyIdentity } from '@kokuin/token'
import {
  commitInvite,
  controlCapabilities,
  createInvite,
  createKeyPackageBundle,
  ledgerEntryDigest,
  processWelcome,
} from '@kumiai/mls'
import type {
  LedgerEntrySlot,
  SaveGroupStateParams,
  SaveOpenedGroupStateParams,
} from '@kumiai/mls-rpc'
import {
  createGroupMLS,
  createLedgerEntrySlot,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  GroupStateUncertainError,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { AppFrameRef, GroupCrypto, PendingAppFrames } from '@kumiai/rpc'
import {
  APP_TOPIC_LABEL,
  createGroupPeer,
  encodeAppAAD,
  isAppFrameStorageError,
  protocolTopic,
} from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { getLogger } from '@sozai/log'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import type {
  ManualScheduler,
  RegistryCryptoGroup,
  RegistryMember,
  RegistryOverrides,
} from './fixtures/registry-world.js'
import {
  createManualScheduler,
  createRegistryCryptoGroup,
  createRegistryMember,
} from './fixtures/registry-world.js'

const runtime = createRuntime()
const aad = encodeAppAAD({ intent: 'log', topicID: 'durable-open' })
const bytes = (value: string) => new TextEncoder().encode(value)
const text = (value: Uint8Array) => new TextDecoder().decode(value)
const ref = (id: string, position = '1'): AppFrameRef => ({
  id,
  topicID: 'durable-open',
  protocol: 'test/log',
  segment: 1,
  position,
})
const groups: Array<RegistryCryptoGroup> = []
const createLogger = () => {
  const logger = getLogger(['test', 'durable-open'])
  vi.spyOn(logger, 'debug').mockImplementation(vi.fn())
  vi.spyOn(logger, 'info').mockImplementation(vi.fn())
  vi.spyOn(logger, 'warn').mockImplementation(vi.fn())
  vi.spyOn(logger, 'error').mockImplementation(vi.fn())
  return logger
}
type SetupParams = RegistryOverrides & { tag: string; scheduler?: ManualScheduler }

async function setup(params: string | SetupParams) {
  const {
    tag,
    scheduler = createManualScheduler(),
    ...overrides
  } = typeof params === 'string' ? { tag: params } : params
  const state = await createRegistryCryptoGroup(tag, {
    yield: false,
    registry: { mutexTimeoutMs: 250, scheduleReceiveFlush: scheduler.schedule, ...overrides },
  })
  groups.push(state)
  const { groupID, aliceRegistry, bobRegistry, bobMember } = state
  const { world } = bobMember
  const base = world.scopes.base
  const store = await world.scopes.store(base)
  const original = world.scopes.store
  world.scopes.store = (scope) => (scope === base ? Promise.resolve(store) : original(scope))
  const pending = {
    scope: base,
    list: () => store.listOpened(groupID),
    complete: (id: string) => store.completeOpened(groupID, id),
  }
  const epoch = await aliceRegistry.readHandle({ groupID, fn: (handle) => Number(handle.epoch) })
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: epoch,
    runtime,
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: epoch,
    runtime,
    pending,
  })
  const restartRegistry = () => {
    const registry = bobMember.restart({ mutexTimeoutMs: 250 })
    state.restarts.push(registry)
    return registry
  }
  return {
    ...state,
    scheduler,
    world,
    base,
    store,
    pending,
    aliceCrypto,
    bobCrypto,
    restartRegistry,
    restart: async () => {
      const disposing = bobRegistry.dispose()
      await scheduler.runNext()
      await disposing
      return createRegistryGroupCrypto({
        registry: restartRegistry(),
        groupID,
        initialEpoch: epoch,
        runtime,
        pending,
      })
    },
  }
}

type DurableState = Omit<RegistryCryptoGroup, 'restart'> & {
  durable: Uint8Array
  bobCrypto: GroupCrypto & { pending: PendingAppFrames }
  world: RegistryCryptoGroup['bobMember']['world']
  base: MemoryScope
}
type UncertainParams = {
  tag: string
  commit: boolean
  duringSave?: (state: DurableState) => Promise<void>
  logger?: RegistryOverrides['logger']
}
async function uncertain({ tag, commit, duringSave, logger }: UncertainParams) {
  const scheduler = createManualScheduler()
  const s = await setup({ tag, scheduler, logger })
  const handle = await s.bobRegistry.readHandle({ groupID: s.groupID, fn: (current) => current })
  const durable = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  const fault = new Error('open status unknown')
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(async (params) => {
    expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
    await duringSave?.({ ...s, durable })
    vi.spyOn(s.store, 'save').mockRejectedValueOnce(new Error('flush failed'))
    if (commit) await save(params)
    throw fault
  })
  const get = s.store.get.bind(s.store)
  let opening = true
  let openingReads = 0
  const read = vi.spyOn(s.store, 'get').mockImplementation(async (...args) => {
    if (opening && ++openingReads === 2) throw new Error('status read failed')
    return get(...args)
  })
  await expect(
    s.bobCrypto.unwrap({ bytes: durable, expectedAAD: aad, frame: ref('f1') }),
  ).rejects.toMatchObject({ cause: fault })
  opening = false
  return { ...s, scheduler, durable, ephemeral, read, handle }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const state of groups.splice(0)) {
    for (const registry of state.restarts) await registry.dispose()
    for (const member of state.group.members) await member.registry.dispose()
  }
})
test('durable open atomically saves the pending frame and consumed ratchet', async () => {
  const s = await setup('atomic')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('message'), aad })
  const save = vi.spyOn(s.store, 'saveOpened')
  const opened = await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  expect(text(opened.payload)).toBe('message')
  expect(opened.senderDID).toBe(s.alice.id)
  expect(save).toHaveBeenCalledTimes(1)
  expect((await s.bobCrypto.pending.list()).map((record) => record.frame.id)).toEqual(['f1'])
  const restarted = await s.restart()
  await expect(
    restarted.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') }),
  ).rejects.toThrow()
})

test('a framed open requires the pending port before consuming the key', async () => {
  const s = await setup('missing-pending')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('message'), aad })
  const plain = createRegistryGroupCrypto({
    registry: s.bobRegistry,
    groupID: s.groupID,
    initialEpoch: s.bobCrypto.epoch(),
    runtime,
  })
  await expect(
    Promise.resolve().then(() =>
      plain.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') }),
    ),
  ).rejects.toThrow()
  expect(
    text((await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })).payload),
  ).toBe('message')
})

test('pending list and complete classify adapter faults as storage errors', async () => {
  const s = await setup('pending-faults')
  const list = vi.spyOn(s.store, 'listOpened').mockRejectedValueOnce(new Error('list unavailable'))
  let failure: unknown
  try {
    await s.bobCrypto.pending.list()
  } catch (error) {
    failure = error
  }
  expect(isAppFrameStorageError(failure)).toBe(true)
  list.mockRestore()
  const complete = vi
    .spyOn(s.store, 'completeOpened')
    .mockRejectedValueOnce(new Error('complete unavailable'))
  failure = undefined
  try {
    await s.bobCrypto.pending.complete('missing')
  } catch (error) {
    failure = error
  }
  expect(isAppFrameStorageError(failure)).toBe(true)
  complete.mockRestore()
})

test('an earlier delayed save cannot restore a consumed key', async () => {
  const s = await setup('delayed')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('message'), aad })
  let reached: () => void = () => {}
  let release: () => void = () => {}
  const waiting = new Promise<void>((resolve) => {
    reached = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const save = s.store.save.bind(s.store)
  let calls = 0
  vi.spyOn(s.store, 'save').mockImplementation(async (params: SaveGroupStateParams) => {
    if (calls++ === 0) {
      reached()
      await held
    }
    return save(params)
  })
  const earlier = s.bobRegistry.withHandle({ groupID: s.groupID, fn: async () => {} })
  await waiting
  const open = s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  release()
  await earlier
  expect(text((await open).payload)).toBe('message')
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('an intervening save makes staged CAS retry from the new row', async () => {
  const s = await setup('cas-retry')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  let writes = 0
  vi.spyOn(s.store, 'saveOpened').mockImplementation(async (params: SaveOpenedGroupStateParams) => {
    if (writes++ === 0) {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      await s.bobRegistry.flushReceives(s.groupID)
    }
    return save(params)
  })
  expect(
    text((await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })).payload),
  ).toBe('durable')
  expect(writes).toBe(2)
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('a CAS miss with an unmoved cache version preserves dirty receives', async () => {
  const s = await setup('external-cas')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  let writes = 0
  vi.spyOn(s.store, 'saveOpened').mockImplementation(async (params: SaveOpenedGroupStateParams) => {
    if (writes++ === 0) {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      const row = await s.store.get(s.groupID)
      if (row == null || row.deleted) throw new Error('missing row before external write')
      expect(
        await s.store.save({
          groupID: s.groupID,
          serialized: row.serialized,
          stateVersion: row.stateVersion + 1,
          expected: { epoch: row.serialized.epoch, stateVersion: row.stateVersion },
        }),
      ).toBe(true)
    }
    return save(params)
  })
  expect(
    text((await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })).payload),
  ).toBe('durable')
  expect(writes).toBe(2)
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('a receive drain that merges past a staged open leaves the cache at the row', async () => {
  const s = await setup('drain-past-open')
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
  const save = s.store.save.bind(s.store)
  let opened = false
  vi.spyOn(s.store, 'save').mockImplementation(async (params: SaveGroupStateParams) => {
    if (!opened) {
      opened = true
      const open = await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
      expect(text(open.payload)).toBe('durable')
    }
    return save(params)
  })
  await s.bobRegistry.flushReceives(s.groupID)
  expect(opened).toBe(true)
  const row = await s.store.get(s.groupID)
  if (row == null || row.deleted) throw new Error('missing row after drain')
  await expect(
    s.bobRegistry.withHandle({ groupID: s.groupID, fn: async () => undefined }),
  ).resolves.toBeUndefined()
  expect((await s.store.get(s.groupID))?.stateVersion).toBe(row.stateVersion + 1)
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('a wrap between staging and publish retains a unique sender generation', async () => {
  const s = await setup('wrap-interleave')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('in'), aad })
  const save = s.store.saveOpened.bind(s.store)
  let during: Uint8Array | undefined
  vi.spyOn(s.store, 'saveOpened').mockImplementation(async (params: SaveOpenedGroupStateParams) => {
    during = await s.bobCrypto.wrap({ bytes: bytes('during') })
    return save(params)
  })
  await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  const after = await s.bobCrypto.wrap({ bytes: bytes('after') })
  if (during == null) throw new Error('interleaved wrap did not run')
  expect(text((await s.aliceCrypto.unwrap({ bytes: during })).payload)).toBe('during')
  expect(text((await s.aliceCrypto.unwrap({ bytes: after })).payload)).toBe('after')
})

test('a fault after the staged write recovers in the same process', async () => {
  const scheduler = createManualScheduler()
  const s = await setup({ tag: 'post-write-fault', scheduler })
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('in'), aad })
  const save = s.store.saveOpened.bind(s.store)
  const fault = new Error('after commit')
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(
    async (params: SaveOpenedGroupStateParams) => {
      await save(params)
      throw fault
    },
  )
  let failure: unknown
  try {
    await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  } catch (error) {
    failure = error
  }
  expect(isAppFrameStorageError(failure)).toBe(true)
  await expect(
    s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') }),
  ).rejects.toMatchObject({ cause: expect.any(GroupStateUncertainError) })
  await scheduler.runNext()
  const fresh = await s.aliceCrypto.wrap({ bytes: bytes('next'), aad })
  expect(
    text(
      (await s.bobCrypto.unwrap({ bytes: fresh, expectedAAD: aad, frame: ref('f2', '2') })).payload,
    ),
  ).toBe('next')
  const restarted = await s.restart()
  expect((await restarted.pending.list()).map((record) => record.frame.id)).toEqual(['f1', 'f2'])
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('a failed pre-commit write and failed receive flush retain spent volatile keys', async () => {
  const s = await setup('pre-commit-flush-fault')
  const durable = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const fault = new Error('open write failed before commit')
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(async () => {
    expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
    throw fault
  })
  vi.spyOn(s.store, 'save').mockRejectedValueOnce(new Error('receive flush failed'))
  await expect(
    s.bobCrypto.unwrap({ bytes: durable, expectedAAD: aad, frame: ref('f1') }),
  ).rejects.toMatchObject({ cause: fault })
  await expect(s.bobCrypto.unwrap({ bytes: ephemeral })).rejects.toThrow()
  await s.bobRegistry.flushReceives(s.groupID)
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
})

test('a committed write and failed receive flush reload before another staged open', async () => {
  const s = await setup('post-commit-flush-fault')
  const durable = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  const fault = new Error('open write committed then failed')
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(
    async (params: SaveOpenedGroupStateParams) => {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      await save(params)
      throw fault
    },
  )
  vi.spyOn(s.store, 'save').mockRejectedValueOnce(new Error('receive flush failed'))
  const read = vi.spyOn(s.store, 'get')
  await expect(
    s.bobCrypto.unwrap({ bytes: durable, expectedAAD: aad, frame: ref('f1') }),
  ).rejects.toMatchObject({ cause: fault })
  expect(read).toHaveBeenCalledTimes(1)
  await expect(
    s.bobCrypto.unwrap({ bytes: durable, expectedAAD: aad, frame: ref('f1') }),
  ).rejects.toThrow()
  expect((await s.bobCrypto.pending.list()).map((record) => record.frame.id)).toEqual(['f1'])
})

test('an uncertain handle refuses every access without reading the store', async () => {
  const s = await uncertain({ tag: 'uncertain-access', commit: false })
  const { bobRegistry: registry, groupID, bobCrypto, durable, ephemeral, read, handle } = s
  read.mockClear()
  const reads = s.bobMember.store.count('get')
  await expect(
    bobCrypto.unwrap({ bytes: durable, expectedAAD: aad, frame: ref('f2') }),
  ).rejects.toMatchObject({
    cause: expect.any(GroupStateUncertainError),
  })
  const refused = [
    () => bobCrypto.unwrap({ bytes: ephemeral }),
    () => bobCrypto.wrap({ bytes: bytes('out') }),
    () => registry.openStaged(groupID, async () => undefined),
    () => registry.readHandle({ groupID: groupID, fn: () => undefined }),
    () => registry.readControlSnapshot(groupID),
    () => registry.withReceiveHandle(groupID, async () => ({ result: undefined, accepted: 0 })),
    () => registry.withSenderHandle(groupID, async () => undefined),
    () => registry.withHandle({ groupID: groupID, fn: async () => undefined }),
    () =>
      registry.withHandleReplacing({
        groupID: groupID,
        fn: async (handle) => ({
          result: undefined,
          updated: handle,
        }),
      }),
    () => registry.replaceHandle({ groupID: groupID, handle: handle }),
    () => registry.deleteHandle({ groupID: groupID, scope: s.base }),
    () => registry.seed({ groupID, handle, scope: s.base, replace: true }),
  ]
  for (const access of refused) {
    await expect(access()).rejects.toBeInstanceOf(GroupStateUncertainError)
  }
  expect(read).not.toHaveBeenCalled()
  expect(s.bobMember.store.count('get') - reads).toBe(0)
})

test('an uncertain transaction path rejects before a base-store read', async () => {
  const s = await uncertain({ tag: 'uncertain-transaction', commit: false })
  s.read.mockClear()
  const reads = s.bobMember.store.count('get', s.base)
  await expect(
    s.bobRegistry.withHandleReplacingInTransaction({
      groupID: s.groupID,
      scope: s.base,
      fn: async ({ handle }) => ({
        result: undefined,
        updated: handle,
      }),
    }),
  ).rejects.toBeInstanceOf(GroupStateUncertainError)
  expect(s.read).not.toHaveBeenCalled()
  expect(s.bobMember.store.count('get', s.base) - reads).toBe(0)
}, 1000)

test('a transaction intent cannot expose an uncertain handle', async () => {
  let intentScope: MemoryScope | undefined
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let transaction: Promise<void> | undefined
  const s = await uncertain({
    tag: 'uncertain-intent',
    commit: false,
    duringSave: async (state) => {
      const ready = Promise.withResolvers<void>()
      transaction = state.world.scopes.withTransaction(state.base, async (scope) => {
        intentScope = scope
        await state.bobRegistry.withHandle({
          groupID: state.groupID,
          fn: async () => undefined,
          scope,
        })
        ready.resolve()
        await held
      })
      await ready.promise
    },
  })
  s.read.mockClear()
  try {
    await expect(
      s.bobRegistry.readHandle({ groupID: s.groupID, fn: () => undefined, scope: intentScope }),
    ).rejects.toBeInstanceOf(GroupStateUncertainError)
    expect(s.read).not.toHaveBeenCalled()
  } finally {
    release()
    await transaction
  }
})

test.each([false, true])(
  'scheduled status check resolves an uncertain open (committed: %s)',
  async (commit) => {
    const s = await uncertain({ tag: `scheduled-${commit}`, commit: commit })
    s.read.mockClear()
    await s.scheduler.runNext()
    expect(s.read).toHaveBeenCalled()
    if (commit) {
      await expect(s.bobCrypto.unwrap({ bytes: s.durable })).rejects.toThrow()
      expect(s.read.mock.calls.length).toBeGreaterThan(1)
      expect((await s.bobCrypto.pending.list()).map((record) => record.frame.id)).toEqual(['f1'])
      const restarted = await s.restart()
      await expect(restarted.unwrap({ bytes: s.ephemeral })).rejects.toThrow()
    } else {
      await expect(s.bobCrypto.unwrap({ bytes: s.ephemeral })).rejects.toThrow()
      expect(
        text(
          (await s.bobCrypto.unwrap({ bytes: s.durable, expectedAAD: aad, frame: ref('f2') }))
            .payload,
        ),
      ).toBe('durable')
      await s.bobRegistry.flushReceives(s.groupID)
      const restarted = await s.restart()
      await expect(restarted.unwrap({ bytes: s.ephemeral })).rejects.toThrow()
    }
  },
)

test('failed scheduled status reads leave the handle uncertain and retry later', async () => {
  const s = await uncertain({ tag: 'scheduled-retry', commit: false })
  s.read.mockRejectedValueOnce(new Error('still unavailable'))
  s.read.mockClear()
  await s.scheduler.runNext()
  expect(s.read).toHaveBeenCalledTimes(1)
  await expect(
    s.bobRegistry.readHandle({ groupID: s.groupID, fn: () => undefined }),
  ).rejects.toBeInstanceOf(GroupStateUncertainError)
  expect(s.read).toHaveBeenCalledTimes(1)
  expect(s.scheduler.pending.some((task) => !task.cancelled && task.delayMs > 250)).toBe(true)
  await s.scheduler.runNext()
  expect(s.read).toHaveBeenCalledTimes(3)
  await expect(
    s.bobRegistry.readHandle({ groupID: s.groupID, fn: () => undefined }),
  ).resolves.toBeUndefined()
})

test('invalidation cannot expose an uncertain group before its scheduled status check', async () => {
  const s = await uncertain({ tag: 'uncertain-invalidate', commit: false })
  s.bobRegistry.invalidate(s.groupID)
  s.read.mockClear()
  await expect(
    s.bobRegistry.readHandle({ groupID: s.groupID, fn: () => undefined }),
  ).rejects.toBeInstanceOf(GroupStateUncertainError)
  expect(s.read).not.toHaveBeenCalled()
  expect(s.scheduler.pending.some((task) => !task.cancelled)).toBe(true)
  await s.scheduler.runNext()
  await expect(
    s.bobRegistry.readHandle({ groupID: s.groupID, fn: () => undefined }),
  ).resolves.toBeUndefined()
})

test('the app lane retries a frame received while its group is uncertain', async () => {
  const s = await uncertain({ tag: 'uncertain-app-lane', commit: false })
  const anchor = await s.aliceCrypto.exportSecret({ label: APP_TOPIC_LABEL })
  const topicID = protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'control' })
  const sealed = await s.aliceCrypto.wrap({
    bytes: bytes('retained'),
    aad: encodeAppAAD({ topicID, intent: 'log' }),
  })
  let cursor: string | null = null
  const hub = new FakeHub()
  await hub.subscribe({ subscriberDID: s.bobMember.did, topicID, retention: 3600 })
  await hub.publish({ senderDID: s.alice.id, topicID, retain: 'log', payload: sealed })
  const bob = s.group.real.members[0]
  if (bob == null) throw new Error('missing receiver')
  let snapshot = s.handle
  const mls = createGroupMLS({
    access: simpleHandleAccess({
      handle: () => snapshot,
      adopt: (next) => {
        snapshot = next
      },
    }),
    identity: bob.identity,
    entrySlot: bob.slot,
    recoverySecret: async () => new Uint8Array(32).fill(0x61),
  })
  const completion = Promise.withResolvers<void>()
  const complete = s.pending.complete
  vi.spyOn(s.pending, 'complete').mockImplementation(async (id) => {
    await completion.promise
    await complete(id)
  })
  const unwrap = vi.spyOn(s.bobCrypto, 'unwrap')
  const peer = createGroupPeer({
    logSource: 'loopback:test',
    hub,
    crypto: s.bobCrypto,
    mls,
    recoveryJournal: createMemoryRecoveryJournal(),
    journal: createMemoryCommitJournal(),
    anchorStore: createMemoryAnchorStore({ anchor }),
    appCursorStore: {
      load: async () => cursor,
      save: async ({ topicID: _topic, position }) => {
        cursor = position
      },
    },
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    adoptJournalled: async () => {},
    localDID: s.bobMember.did,
    protocols: {
      control: {
        ping: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
        message: { type: 'event', retain: 'log', data: { type: 'object' } },
      },
    },
    handlers: { control: { ping: () => ({}), message: () => {} } },
    appLogRetentionSeconds: 3600,
  })
  try {
    await vi.waitFor(() => expect(unwrap).toHaveBeenCalled())
    const first = unwrap.mock.results[0]
    if (first?.type !== 'return') throw new Error('missing first delivery')
    await expect(first.value).rejects.toSatisfy(isAppFrameStorageError)
    expect(cursor).toBeNull()
    expect(await s.bobCrypto.pending.list()).toHaveLength(0)
    await s.scheduler.runNext()
    await peer.retryAppDelivery()
    await vi.waitFor(async () => expect(await s.bobCrypto.pending.list()).toHaveLength(1), {
      timeout: 4000,
    })
    expect(cursor).toBeNull()
  } finally {
    completion.resolve()
    await peer.dispose()
  }
})

test('sender renewal does not reserve generations when uncertain arrives during receive flush', async () => {
  const s = await setup('renew-uncertain')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(async () => {
    expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
    throw new Error('uncertain save')
  })
  vi.spyOn(s.store, 'save').mockRejectedValueOnce(new Error('recovery failed'))
  vi.spyOn(s.bobRegistry, 'flushReceives').mockImplementationOnce(async () => {
    await expect(
      s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') }),
    ).rejects.toThrow()
  })
  const reserve = vi.spyOn(s.store, 'reserveSenderGenerations')
  await expect(s.bobCrypto.wrap({ bytes: bytes('out') })).rejects.toBeInstanceOf(
    GroupStateUncertainError,
  )
  expect(reserve).not.toHaveBeenCalled()
})

test('dispose cancels a queued status check and drains recovery', async () => {
  const s = await uncertain({ tag: 'uncertain-dispose', commit: false })
  expect(s.scheduler.pending.some((task) => !task.cancelled)).toBe(true)
  s.read.mockClear()
  const disposing = s.bobRegistry.dispose()
  await s.scheduler.runNext()
  await disposing
  expect(s.scheduler.pending.every((task) => task.cancelled)).toBe(true)
  expect(s.read).toHaveBeenCalledTimes(2)
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: s.ephemeral })).rejects.toThrow()
})

test('dispose bounds a hanging status read and logs unpersisted receive generations', async () => {
  const logger = createLogger()
  const error = vi.spyOn(logger, 'error').mockImplementation(() => {})
  const s = await uncertain({ tag: 'uncertain-dispose-hang', commit: false, logger })
  s.read.mockImplementationOnce(() => new Promise(() => {}))
  const started = Date.now()
  const disposing = s.bobRegistry.dispose()
  expect(s.scheduler.pending.some((task) => !task.cancelled && task.delayMs === 0)).toBe(true)
  void s.scheduler.runNext()
  await expect(disposing).resolves.toBeUndefined()
  expect(Date.now() - started).toBeLessThan(1500)
  expect(error).toHaveBeenCalledWith(
    expect.stringMatching(/unpersisted receive generations/),
    expect.objectContaining({
      groupID: s.groupID,
      generationRange: expect.stringMatching(/leaf \d+: \d+\.\.\d+/),
    }),
  )
}, 10000)

test('dispose logs dirty generations when its final status read fails', async () => {
  const logger = createLogger()
  const error = vi.spyOn(logger, 'error').mockImplementation(() => {})
  const s = await uncertain({ tag: 'uncertain-dispose-fault', commit: false, logger })
  s.read.mockRejectedValueOnce(new Error('store unavailable'))
  const disposing = s.bobRegistry.dispose()
  expect(s.scheduler.pending.some((task) => !task.cancelled && task.delayMs === 0)).toBe(true)
  await s.scheduler.runNext()
  await expect(disposing).resolves.toBeUndefined()
  expect(error).toHaveBeenCalledWith(
    expect.stringMatching(/unpersisted receive generations/),
    expect.objectContaining({
      groupID: s.groupID,
      generationRange: expect.stringMatching(/leaf \d+: \d+\.\.\d+/),
    }),
  )
})

test('dispose logs a skipped generation spent after the last receive persist', async () => {
  const logger = createLogger()
  const error = vi.spyOn(logger, 'error').mockImplementation(() => {})
  const s = await uncertain({
    tag: 'uncertain-dispose-skipped',
    commit: false,
    duringSave: async ({ bobRegistry, bobCrypto, groupID, durable }) => {
      await bobRegistry.flushReceives(groupID)
      expect(text((await bobCrypto.unwrap({ bytes: durable })).payload)).toBe('durable')
    },
    logger,
  })
  s.read.mockRejectedValueOnce(new Error('store unavailable'))
  const disposing = s.bobRegistry.dispose()
  await s.scheduler.runNext()
  await disposing
  expect(error).toHaveBeenCalledWith(
    expect.stringMatching(/unpersisted receive generations/),
    expect.objectContaining({
      groupID: s.groupID,
      generationRange: expect.stringMatching(/leaf \d+: 0/),
    }),
  )
})

test('an invalidating open flushes later non-durable receives before restart', async () => {
  const s = await setup('dirty-replay')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  let calls = 0
  vi.spyOn(s.store, 'saveOpened').mockImplementation(async (params: SaveOpenedGroupStateParams) => {
    if (calls++ === 0) {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
    }
    return save(params)
  })
  await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('a mutex timeout after commit invalidates the cached handle', async () => {
  const scheduler = createManualScheduler()
  const mutexTimeouts = createManualScheduler()
  let armed = false
  let signalQueued: () => void = () => {}
  const timeoutQueued = new Promise<void>((resolve) => {
    signalQueued = resolve
  })
  const logger = createLogger()
  vi.spyOn(logger, 'error').mockImplementation(() => {})
  const s = await setup({
    tag: 'publish-timeout',
    mutexTimeoutMs: 50,
    scheduler,
    logger,
    scheduleMutexTimeout: (callback, delay) => {
      const task = mutexTimeouts.schedule(callback, delay)
      if (armed) signalQueued()
      return task
    },
  })
  const durable = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered: () => void = () => {}
  const acquired = new Promise<void>((resolve) => {
    entered = resolve
  })
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(
    async (params: SaveOpenedGroupStateParams) => {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      const saved = await save(params)
      void s.bobRegistry.withReceiveHandle(s.groupID, async () => {
        entered()
        await held
        return { result: undefined, accepted: 0 }
      })
      await acquired
      armed = true
      return saved
    },
  )
  let failure: unknown
  try {
    const opening = Promise.resolve(
      s.bobCrypto.unwrap({ bytes: durable, expectedAAD: aad, frame: ref('f1') }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    )
    await acquired
    await timeoutQueued
    expect(mutexTimeouts.pending.some((task) => !task.cancelled && task.delayMs === 50)).toBe(true)
    await mutexTimeouts.runNext()
    release()
    failure = await opening
  } catch (error) {
    failure = error
  } finally {
    release()
  }
  expect(isAppFrameStorageError(failure)).toBe(true)
  expect((failure as Error & { cause?: unknown }).cause).toEqual(
    expect.objectContaining({ message: expect.stringMatching(/handle is locked/) }),
  )
  expect((await s.bobCrypto.pending.list()).map((record) => record.frame.id)).toEqual(['f1'])
  const read = vi.spyOn(s.store, 'get')
  await expect(s.bobCrypto.unwrap({ bytes: durable })).rejects.toThrow()
  expect(read).toHaveBeenCalled()
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
})

test('a failed dirty-receive recovery invalidates the cache and surfaces its error', async () => {
  const s = await setup('recovery-fault')
  const durable = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  const fault = new Error('dirty recovery save failed')
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(
    async (params: SaveOpenedGroupStateParams) => {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      return save(params)
    },
  )
  vi.spyOn(s.store, 'save').mockRejectedValueOnce(fault)
  let failure: unknown
  try {
    await s.bobCrypto.unwrap({ bytes: durable, expectedAAD: aad, frame: ref('f1') })
  } catch (error) {
    failure = error
  }
  expect(isAppFrameStorageError(failure)).toBe(true)
  expect((failure as Error & { cause?: unknown }).cause).toBe(fault)
  expect((await s.bobCrypto.pending.list()).map((record) => record.frame.id)).toEqual(['f1'])
  const read = vi.spyOn(s.store, 'get')
  await expect(s.bobCrypto.unwrap({ bytes: durable })).rejects.toThrow()
  expect(read).toHaveBeenCalled()
})

test('an invalidating open retains keys for untouched sender branches', async () => {
  const s = await setup('sender-branches')
  const added: Array<{
    member: RegistryMember
    identity: MultiKeyIdentity
    slot: LedgerEntrySlot
  }> = []
  const addMember = async (_name: string) => {
    const identity = await randomDeviceIdentity()
    const bundle = await createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity,
        capabilities: controlCapabilities(),
      }),
    )
    const invite = await s.aliceRegistry.withHandleReplacingInTransaction({
      groupID: s.groupID,
      scope: s.aliceMember.world.scopes.base,
      fn: async ({ handle }) => {
        const { invite } = await createInvite({
          yield: false,
          group: handle,
          identity: s.alice,
          recipientDID: identity.id,
          permission: 'member',
        })
        for (const token of invite.ledgerEntries)
          s.group.real.bodies.set(ledgerEntryDigest(token), token)
        const built = await commitInvite({
          identity: s.alice,
          now: Date.now,
          yield: false,
          group: handle,
          keyPackage: bundle.publicPackage,
          invite,
        })
        return { result: { ...built, invite }, updated: built.newGroup }
      },
    })
    const bob = s.group.real.members[0]
    if (bob == null) throw new Error('missing receiver')
    for (const peer of [
      { member: s.bobMember, identity: bob.identity, slot: bob.slot },
      ...added,
    ]) {
      const access = createRegistryHandleAccess({
        registry: peer.member.registry,
        groupID: s.groupID,
        scope: peer.member.world.scopes.base,
        initialEpoch: s.bobCrypto.epoch(),
      })
      access.mutate = (fn) =>
        peer.member.registry.withHandleReplacingInTransaction({
          groupID: s.groupID,
          scope: peer.member.world.scopes.base,
          options: { entrySlot: peer.slot },
          fn: async ({ handle }) => {
            let updated = handle
            const result = await fn(handle, async (current) => {
              updated = current
            })
            return { result, updated }
          },
        })
      const applied = await createGroupMLS({
        access,
        identity: peer.identity,
        entrySlot: peer.slot,
        yield: false,
      }).processCommit({
        commit: invite.commitMessage,
        context: {
          senderDID: s.alice.id,
          resolveLedgerEntries: async () => invite.invite.ledgerEntries,
        },
      })
      expect(applied.advanced).toBe(true)
    }
    const slot = createLedgerEntrySlot()
    slot.install(s.group.real.resolveLedgerEntries)
    const { group } = await processWelcome({
      identity,
      invite: invite.invite,
      welcome: invite.welcomeMessage,
      keyPackageBundle: bundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: slot.resolve,
      },
    })
    const member = await createRegistryMember({
      groupID: s.groupID,
      did: identity.id,
      handle: group,
    })
    s.group.members.push(member)
    added.push({ member, identity, slot })
    return createRegistryGroupCrypto({
      registry: member.registry,
      groupID: s.groupID,
      initialEpoch: s.bobCrypto.epoch(),
      runtime,
    })
  }
  const carol = await addMember('carol')
  const dave = await addMember('dave')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await carol.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  let calls = 0
  vi.spyOn(s.store, 'saveOpened').mockImplementation(async (params: SaveOpenedGroupStateParams) => {
    if (calls++ === 0) {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
    }
    return save(params)
  })
  await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
  const untouched = await dave.wrap({ bytes: bytes('untouched') })
  expect(text((await restarted.unwrap({ bytes: untouched })).payload)).toBe('untouched')
})

test('a receiver flush losing CAS to the staged write merges its dirty generations', async () => {
  const s = await setup('flush-race')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(
    async (params: SaveOpenedGroupStateParams) => {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      const saved = await save(params)
      await expect(s.bobRegistry.flushReceives(s.groupID)).resolves.toBeUndefined()
      return saved
    },
  )
  await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  const restarted = await s.restart()
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('a send renewing during a caller transaction waits for it and sends', async () => {
  const s = await setup('renewal-intent')
  const bobCrypto = createRegistryGroupCrypto({
    registry: s.bobRegistry,
    groupID: s.groupID,
    initialEpoch: await s.bobRegistry.readHandle({
      groupID: s.groupID,
      fn: (handle) => Number(handle.epoch),
    }),
    runtime,
  })
  let send: Promise<Uint8Array> | undefined
  await s.bobRegistry.withHandleReplacingInTransaction({
    groupID: s.groupID,
    scope: s.base,
    fn: async ({ handle }) => {
      const pending = Promise.resolve(bobCrypto.wrap({ bytes: bytes('reply') }))
      pending.catch(() => {})
      send = pending
      await new Promise((resolve) => setTimeout(resolve, 50))
      return { result: undefined, updated: handle, persist: false }
    },
  })
  if (send == null) throw new Error('expected a send')
  expect(text((await s.aliceCrypto.unwrap({ bytes: await send })).payload)).toBe('reply')
})

test('a send renewing during a staged open waits for it and sends', async () => {
  const s = await setup('renewal-staged')
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  const save = s.store.saveOpened.bind(s.store)
  let send: Promise<Uint8Array> | undefined
  vi.spyOn(s.store, 'saveOpened').mockImplementationOnce(
    async (params: SaveOpenedGroupStateParams) => {
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      const saved = await save(params)
      const pending = Promise.resolve(s.bobCrypto.wrap({ bytes: bytes('reply') }))
      pending.catch(() => {})
      send = pending
      await new Promise((resolve) => setTimeout(resolve, 50))
      return saved
    },
  )
  expect(
    text((await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })).payload),
  ).toBe('durable')
  if (send == null) throw new Error('expected a send')
  expect(text((await s.aliceCrypto.unwrap({ bytes: await send })).payload)).toBe('reply')
})

test('a renewal with unflushed receives leaves their keys in the stored row', async () => {
  const scheduler = createManualScheduler()
  const s = await setup({ tag: 'renewal-dirty', scheduler })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
  vi.spyOn(s.bobRegistry, 'flushReceives').mockResolvedValue(undefined)
  const reply = await s.bobCrypto.wrap({ bytes: bytes('reply') })
  expect(text((await s.aliceCrypto.unwrap({ bytes: reply })).payload)).toBe('reply')
  const relaunched = createRegistryGroupCrypto({
    registry: s.restartRegistry(),
    groupID: s.groupID,
    initialEpoch: await s.bobRegistry.readHandle({
      groupID: s.groupID,
      fn: (handle) => Number(handle.epoch),
    }),
    runtime,
    pending: s.pending,
  })
  expect(text((await relaunched.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
})
