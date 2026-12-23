import { GroupHandle } from '@kumiai/mls'
import {
  createRegistryGroupCrypto,
  type GroupHandleRegistry,
  GroupHandleRegistryDisposedError,
  MLSEncryptor,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { encodeAppAAD, type GroupCrypto } from '@kumiai/rpc'
import { defineErrors } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { messageFrame } from './fixtures/encryptor-group.js'
import {
  createManualScheduler,
  createRegistryGroup,
  type ManualScheduler,
  type RegistryGroup,
  type RegistryMember,
} from './fixtures/registry-world.js'
import { probeSends, type SendGate } from './fixtures/send-gates.js'

type Registry = GroupHandleRegistry<MemoryScope>

const StorageErrors = defineErrors('ST', {
  CONNECTION_DOWN: 'unavailable',
  REPLY_LOST: 'outcomeUnknown',
  ROW_INVALID: 'invalid',
})
const runtime = createRuntime()
const payload = new Uint8Array([7])
const aad = encodeAppAAD({ intent: 'log', topicID: 'reload' })
const groups: Array<RegistryGroup> = []
const registries: Array<Registry> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0))
    for (const member of group.members) await member.registry.dispose()
})

async function setup() {
  const scheduler = createManualScheduler()
  const group = await createRegistryGroup({
    id: `registry-reload-${groups.length}`,
    size: 2,
    registry: { scheduleReceiveFlush: scheduler.schedule },
  })
  groups.push(group)
  const [alice, bob] = group.members
  if (alice == null || bob == null) throw new Error('missing members')
  const { groupID } = group
  const base = bob.world.scopes.base
  const store = await bob.world.scopes.store(base)
  const crypto = (registry: Registry) =>
    createRegistryGroupCrypto({
      registry,
      groupID,
      initialEpoch: 2,
      runtime,
      pending: {
        scope: base,
        list: () => store.listOpened(groupID),
        complete: (id) => store.completeOpened(groupID, id),
      },
    })
  const sender = createRegistryGroupCrypto({
    registry: alice.registry,
    groupID,
    initialEpoch: 2,
    runtime,
  })
  return {
    groupID,
    alice,
    bob,
    scheduler,
    crypto,
    seal: () => sender.wrap({ bytes: payload }),
    sealLogged: () => sender.wrap({ bytes: payload, aad }),
    restart: () => {
      const registry = bob.restart()
      registries.push(registry)
      return registry
    },
  }
}
type World = {
  groupID: string
  bob: RegistryMember
  crypto(registry: Registry): GroupCrypto
  sealLogged(): Uint8Array | Promise<Uint8Array>
}

async function drive(scheduler: ManualScheduler, work: Promise<unknown>): Promise<void> {
  let ended = false
  void work.then(() => {
    ended = true
  })
  await vi.waitFor(async () => {
    await scheduler.runNext()
    expect(ended).toBe(true)
  })
}

function holdDecrypt(): SendGate {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const { decrypt } = GroupHandle.prototype
  vi.spyOn(GroupHandle.prototype, 'decrypt').mockImplementationOnce(async function (
    this: GroupHandle,
    params,
  ) {
    const opened = await decrypt.call(this, params)
    entered.resolve()
    await released.promise
    return opened
  })
  return { entered: entered.promise, release: released.resolve }
}

type Supersede = (s: World, gate: Promise<void>) => Promise<unknown>

const superseded: Record<string, Supersede> = {
  'an invalidation': async (s, entered) => {
    await entered
    s.bob.registry.invalidate(s.groupID)
  },
  'a staged open that loses its version': async (s, entered) => {
    const logged = await s.sealLogged()
    const stop = s.bob.store.intercept('saveOpened', (next) => async (params) => {
      stop()
      const store = await s.bob.world.scopes.store(s.bob.world.scopes.base)
      const row = await store.get(s.groupID)
      if (row == null || row.deleted) throw new Error('missing row')
      await store.save({
        groupID: s.groupID,
        serialized: row.serialized,
        stateVersion: row.stateVersion + 1,
        expected: { epoch: row.serialized.epoch, stateVersion: row.stateVersion },
      })
      await entered
      return next(params)
    })
    return s.crypto(s.bob.registry).unwrap({
      bytes: logged,
      expectedAAD: aad,
      frame: {
        id: 'logged',
        topicID: 'reload',
        protocol: 'test/log',
        segment: 1,
        position: '1',
      },
    })
  },
}

for (const [cause, supersede] of Object.entries(superseded)) {
  test(`a frame opened during ${cause} is returned once`, async () => {
    const s = await setup()
    const { registry } = s.bob
    const crypto = s.crypto(registry)
    const frame = await s.seal()
    await registry.readHandle({ groupID: s.groupID, fn: () => {} })
    const invalidate = vi.spyOn(registry, 'invalidate')
    const gate = holdDecrypt()
    const change = cause === 'an invalidation' ? undefined : supersede(s, gate.entered)
    if (change != null) await vi.waitFor(() => expect(s.bob.store.count('saveOpened')).toBe(1))
    const opening = crypto.unwrap({ bytes: frame })
    await gate.entered
    if (change == null) await supersede(s, gate.entered)
    else await vi.waitFor(() => expect(invalidate).toHaveBeenCalled())
    gate.release()
    expect((await opening).payload).toEqual(payload)
    if (change != null) expect(await change).toMatchObject({ payload })
    await expect(crypto.unwrap({ bytes: frame })).rejects.toThrow()
    await registry.flushReceives(s.groupID)
    await expect(s.crypto(s.restart()).unwrap({ bytes: frame })).rejects.toThrow()
  })
}

test('a frame opened while a transaction replaces the handle is returned once', async () => {
  const s = await setup()
  const { registry, world } = s.bob
  const crypto = s.crypto(registry)
  const frame = await s.seal()
  const gate = holdDecrypt()
  let opening: Promise<unknown> | undefined
  await world.scopes.withTransaction(world.scopes.base, async (scope) => {
    await registry.withHandle({ groupID: s.groupID, scope, fn: async () => {} })
    opening = Promise.resolve(crypto.unwrap({ bytes: frame }))
    await gate.entered
  })
  gate.release()
  expect(await opening).toMatchObject({ payload })
  await expect(crypto.unwrap({ bytes: frame })).rejects.toThrow()
  await registry.flushReceives(s.groupID)
  await expect(s.crypto(s.restart()).unwrap({ bytes: frame })).rejects.toThrow()
})

test('an encryptor returns a frame opened during an invalidation once', async () => {
  const s = await setup()
  const { registry } = s.bob
  const sent = messageFrame({
    sessionID: 'reload',
    seq: 0,
    payload: { typ: 'request', rid: 'one', prc: 'records/sync' },
  })
  const dialer = new MLSEncryptor({
    registry: s.alice.registry,
    groupID: s.groupID,
    peerDID: s.bob.did,
    role: 'dialer',
  })
  const listener = new MLSEncryptor({
    registry,
    groupID: s.groupID,
    peerDID: s.alice.did,
    role: 'listener',
  })
  const failures = vi.spyOn(registry, 'reportDecryptFailure')
  const frame = await dialer.encrypt(sent)
  const gate = holdDecrypt()
  const opening = listener.decrypt(frame)
  await gate.entered
  registry.invalidate(s.groupID)
  gate.release()
  expect(await opening).toEqual(sent)
  expect(failures).not.toHaveBeenCalled()
  await expect(listener.decrypt(frame)).rejects.toMatchObject({ reason: 'FRAME_DUPLICATE' })
  await registry.flushReceives(s.groupID)
  await expect(s.crypto(s.restart()).unwrap({ bytes: frame })).rejects.toThrow()
})

test('a reload waits for a receive that holds the group and keeps what it opened', async () => {
  const s = await setup()
  const { registry } = s.bob
  const crypto = s.crypto(registry)
  const frame = await s.seal()
  const gate = holdDecrypt()
  const opening = crypto.unwrap({ bytes: frame })
  await gate.entered
  let dropped = false
  const reloads = [registry.reload(s.groupID), registry.reload(s.groupID)].map((reload) =>
    reload.dropped.then(() => {
      dropped = true
    }),
  )
  await new Promise((resolve) => setImmediate(resolve))
  expect(dropped).toBe(false)
  gate.release()
  expect((await opening).payload).toEqual(payload)
  await Promise.all(reloads)
  await expect(crypto.unwrap({ bytes: frame })).rejects.toThrow()
  await expect(s.crypto(s.restart()).unwrap({ bytes: frame })).rejects.toThrow()
})

test.each(['CONNECTION_DOWN', 'REPLY_LOST'] as const)(
  'a reload saves received frames after %s ends',
  async (reason) => {
    const s = await setup()
    const { registry } = s.bob
    const frame = await s.seal()
    await s.crypto(registry).unwrap({ bytes: frame })
    let failures = 0
    const stopFailing = s.bob.store.intercept('save', () => async () => {
      failures++
      throw StorageErrors.create(reason)
    })
    let dropped = false
    const reload = registry.reload(s.groupID).dropped.then(() => {
      dropped = true
    })
    await vi.waitFor(async () => {
      await s.scheduler.runNext()
      expect(failures).toBeGreaterThan(3)
    })
    expect(dropped).toBe(false)
    stopFailing()
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    s.bob.store.intercept('save', (next) => async (params) => {
      entered.resolve()
      await released.promise
      return next(params)
    })
    const retried = drive(s.scheduler, entered.promise)
    await entered.promise
    await new Promise((resolve) => setImmediate(resolve))
    expect(dropped).toBe(false)
    released.resolve()
    await retried
    await drive(s.scheduler, reload)
    await expect(s.crypto(s.restart()).unwrap({ bytes: frame })).rejects.toThrow()
  },
)

test('a reload rejects with a save error that will not end and can be asked again', async () => {
  const s = await setup()
  const { registry } = s.bob
  const frame = await s.seal()
  await s.crypto(registry).unwrap({ bytes: frame })
  const invalid = StorageErrors.create('ROW_INVALID')
  const stop = s.bob.store.intercept('save', () => async () => {
    throw invalid
  })
  await expect(registry.reload(s.groupID).dropped).rejects.toBe(invalid)
  await expect(s.crypto(registry).unwrap({ bytes: frame })).rejects.toThrow()
  stop()
  await registry.reload(s.groupID).dropped
  await expect(s.crypto(s.restart()).unwrap({ bytes: frame })).rejects.toThrow()
})

test.each([
  ['a coded error', StorageErrors.create('ROW_INVALID')],
  ['undefined', undefined],
  ['null', null],
])('a reload rejects when the read of a staged open fails with %s', async (_name, invalid) => {
  const s = await setup()
  const { registry } = s.bob
  const logged = await s.sealLogged()
  s.bob.store.intercept('saveOpened', () => async () => {
    throw StorageErrors.create('REPLY_LOST')
  })
  await expect(
    s.crypto(registry).unwrap({
      bytes: logged,
      expectedAAD: aad,
      frame: {
        id: 'logged',
        topicID: 'reload',
        protocol: 'test/log',
        segment: 1,
        position: '1',
      },
    }),
  ).rejects.toThrow()
  const stop = s.bob.store.intercept('get', () => async () => {
    throw invalid
  })
  const outcome = Promise.allSettled([registry.reload(s.groupID).dropped])
  await drive(s.scheduler, outcome)
  expect(await outcome).toEqual([{ status: 'rejected', reason: invalid }])
  stop()
  const again = Promise.allSettled([registry.reload(s.groupID).dropped])
  await drive(s.scheduler, again)
  expect(await again).toEqual([{ status: 'fulfilled', value: undefined }])
})

test('disposal ends a reload that waits for a receive', async () => {
  const s = await setup()
  const { registry } = s.bob
  const frame = await s.seal()
  const gate = holdDecrypt()
  const opening = Promise.resolve(s.crypto(registry).unwrap({ bytes: frame }))
  const refused = expect(opening).rejects.toBeInstanceOf(GroupHandleRegistryDisposedError)
  await gate.entered
  let dropped = false
  const reload = registry.reload(s.groupID).dropped.then(() => {
    dropped = true
  })
  await new Promise((resolve) => setImmediate(resolve))
  expect(dropped).toBe(false)
  await registry.dispose()
  await reload
  gate.release()
  await refused
  expect(await s.crypto(s.restart()).unwrap({ bytes: frame })).toMatchObject({ payload })
})

test('disposal ends a reload whose save keeps failing', async () => {
  const s = await setup()
  const { registry } = s.bob
  await s.crypto(registry).unwrap({ bytes: await s.seal() })
  const failed = Promise.withResolvers<void>()
  s.bob.store.intercept('save', () => async () => {
    failed.resolve()
    throw StorageErrors.create('CONNECTION_DOWN')
  })
  const { dropped } = registry.reload(s.groupID)
  await failed.promise
  await registry.dispose()
  await dropped
  expect(s.scheduler.pending.filter((task) => !task.cancelled)).toEqual([])
})

test('an idle entry is dropped before the reload returns', async () => {
  const s = await setup()
  const { registry } = s.bob
  await registry.encrypt({ groupID: s.groupID, plaintext: payload })
  const reads = s.bob.store.count('get')
  registry.reload(s.groupID)
  await registry.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })
  expect(s.bob.store.count('get')).toBe(reads + 1)
})

test('messages sent before, during and after a reload are all opened', async () => {
  const s = await setup()
  const { registry } = s.alice
  const probe = probeSends()
  const send = () => registry.encrypt({ groupID: s.groupID, plaintext: payload })
  const frames = [await send()]
  const gate = probe.hold('encrypt')
  const held = send()
  await gate.entered
  const { dropped } = registry.reload(s.groupID)
  const later = send()
  gate.release()
  frames.push(await held, await later)
  await dropped
  frames.push(await send())
  for (const frame of frames)
    expect((await s.crypto(s.bob.registry).unwrap({ bytes: frame })).payload).toEqual(payload)
})
