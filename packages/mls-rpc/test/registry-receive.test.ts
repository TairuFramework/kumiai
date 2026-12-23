import { restoreGroupState, serializeGroupState } from '@kumiai/mls'
import { createRegistryGroupCrypto, GroupHandleRegistryDisposedError } from '@kumiai/mls-rpc'
import { APP_TOPIC_LABEL } from '@kumiai/rpc'
import { defineErrors } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import {
  createManualScheduler,
  createRegistryCryptoGroup,
  createRegistryGroup,
  registryEpoch as currentEpoch,
  type RegistryCryptoGroup,
} from './fixtures/registry-world.js'

const groups: Array<RegistryCryptoGroup> = []

async function setup(onSchedule?: (delayMs: number) => void) {
  const group = await createRegistryCryptoGroup(`registry-receive-${groups.length}`, onSchedule)
  groups.push(group)
  return group
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const state of groups.splice(0)) {
    for (const registry of state.restarts) await registry.dispose()
    for (const member of state.group.members) await member.registry.dispose()
  }
})

test('a reopened receiver cannot decrypt a consumed application frame again', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobEpoch = await currentEpoch(bobRegistry, groupID)
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: bobEpoch,
    runtime: createRuntime(),
  })

  const payload = new TextEncoder().encode('consumed before reopening')
  const frame = await aliceCrypto.wrap({ bytes: payload })
  expect((await bobCrypto.unwrap({ bytes: frame })).payload).toEqual(payload)
  await bobRegistry.flushReceives(groupID)

  const reopenedRegistry = s.restart()
  const reopenedCrypto = createRegistryGroupCrypto({
    registry: reopenedRegistry,
    groupID,
    initialEpoch: bobEpoch,
    runtime: createRuntime(),
  })
  await expect(reopenedCrypto.unwrap({ bytes: frame })).rejects.toThrow()
})

test('replacing with a frozen same-epoch handle is refused and consumed receives stay spent', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const epoch = await currentEpoch(bobRegistry, groupID)
  const frozen = await bobRegistry.readHandle({
    groupID,
    fn: (handle) => serializeGroupState(handle),
  })
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: epoch,
    runtime: createRuntime(),
  })
  const frame = await aliceCrypto.wrap({
    bytes: new TextEncoder().encode('consumed before replacement'),
  })
  await bobCrypto.unwrap({ bytes: frame })
  expect(
    await bobRegistry.replaceHandle({
      groupID,
      handle: await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: frozen,
      }),
      scope: s.bobMember.world.scopes.base,
      requireNewerEpoch: true,
    }),
  ).toBe(false)
  const reopened = createRegistryGroupCrypto({
    registry: s.restart(),
    groupID,
    initialEpoch: epoch,
    runtime: createRuntime(),
  })
  await expect(reopened.unwrap({ bytes: frame })).rejects.toThrow()
})

test('concurrent unwraps of one ciphertext agree on payload and sender', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })

  const plaintext = crypto.getRandomValues(new Uint8Array(64))
  const framed = await aliceCrypto.wrap({ bytes: plaintext })
  const [first, second] = await Promise.all([
    bobCrypto.unwrap({ bytes: framed }),
    bobCrypto.unwrap({ bytes: framed }),
  ])

  expect(first.payload).toEqual(plaintext)
  expect(second.payload).toEqual(plaintext)
  expect(first.senderDID).toBe(s.alice.id)
  expect(second.senderDID).toBe(s.alice.id)
})

test('a receive burst persists once and handles a duplicate consumed generation', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const beforeSaves = s.bobMember.store.count('save')

  const frames = await Promise.all(
    ['one', 'two', 'three'].map((value) =>
      aliceCrypto.wrap({ bytes: new TextEncoder().encode(value) }),
    ),
  )
  const opened = await Promise.all([
    bobCrypto.unwrap({ bytes: frames[0] as Uint8Array }),
    bobCrypto.unwrap({ bytes: frames[1] as Uint8Array }),
    bobCrypto.unwrap({ bytes: frames[0] as Uint8Array }),
    bobCrypto.unwrap({ bytes: frames[2] as Uint8Array }),
  ])
  expect(opened.map((result) => new TextDecoder().decode(result.payload))).toEqual([
    'one',
    'two',
    'one',
    'three',
  ])
  await bobRegistry.flushReceives(groupID)
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(1)
})

test('64 accepted frames trigger a receiver write before the timer', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const frames: Array<Uint8Array> = []
  for (let index = 0; index < 64; index++)
    frames.push(await aliceCrypto.wrap({ bytes: new Uint8Array([index]) }))
  const beforeSaves = s.bobMember.store.count('save')

  const flushes = vi.spyOn(bobRegistry, 'flushReceives')

  expect(await Promise.all(frames.map((frame) => bobCrypto.unwrap({ bytes: frame })))).toHaveLength(
    64,
  )
  expect(flushes).toHaveBeenCalled()
  await flushes.mock.results[0]?.value
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(1)
})

test('one simultaneous 128-frame delivery persists at each 64-frame boundary', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const frames: Array<Uint8Array> = []
  for (let index = 0; index < 128; index++)
    frames.push(await aliceCrypto.wrap({ bytes: new Uint8Array([index]) }))
  const beforeSaves = s.bobMember.store.count('save')

  expect(await Promise.all(frames.map((frame) => bobCrypto.unwrap({ bytes: frame })))).toHaveLength(
    128,
  )
  await bobRegistry.dispose()
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(2)
})

test('overlapping receiver flush requests persist one write per 64 accepted frames', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const frames: Array<Uint8Array> = []
  for (let index = 0; index < 128; index++)
    frames.push(await aliceCrypto.wrap({ bytes: new Uint8Array([index]) }))

  let releaseFirst: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let markFirst: () => void = () => {}
  const firstStarted = new Promise<void>((resolve) => {
    markFirst = resolve
  })
  let receiverWrites = 0
  const stopSave = s.bobMember.store.intercept('save', (save) => async (params) => {
    if (++receiverWrites === 1) {
      markFirst()
      await held
    }
    return await save(params)
  })
  try {
    expect(
      await Promise.all(frames.slice(0, 64).map((frame) => bobCrypto.unwrap({ bytes: frame }))),
    ).toHaveLength(64)
    await firstStarted
    expect(
      await Promise.all(frames.slice(64).map((frame) => bobCrypto.unwrap({ bytes: frame }))),
    ).toHaveLength(64)
    const drains = [
      bobRegistry.flushReceives(groupID),
      bobRegistry.flushReceives(groupID),
      bobRegistry.dispose(),
    ]
    releaseFirst()
    await Promise.all(drains)
    expect(receiverWrites).toBe(2)
  } finally {
    releaseFirst()
    stopSave()
  }
})

test('one accepted frame flushes at 250 ms', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const frame = await aliceCrypto.wrap({ bytes: new Uint8Array([1]) })
  const beforeSaves = s.bobMember.store.count('save')

  await bobCrypto.unwrap({ bytes: frame })
  expect(s.scheduler.pending[0]?.delayMs).toBe(250)
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(0)
  await s.scheduler.runNext()
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(1)
})

test('a direct invite includes receiver state in its epoch transaction', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const flushes = vi.spyOn(aliceRegistry, 'flushReceives')
  await aliceCrypto.unwrap({ bytes: await bobCrypto.wrap({ bytes: new Uint8Array([1]) }) })
  const before = await currentEpoch(aliceRegistry, groupID)
  await s.invite()
  expect(flushes).not.toHaveBeenCalled()
  const store = await s.aliceMember.world.scopes.store(s.aliceMember.world.scopes.base)
  const stored = await store.get(groupID)
  if (stored == null || stored.deleted) throw new Error('missing live state')
  expect(stored.serialized.epoch).toBe(before + 1)
})

test('dispose waits for an in-flight receiver write', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const beforeSaves = s.bobMember.store.count('save')

  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let started: () => void = () => {}
  const writing = new Promise<void>((resolve) => {
    started = resolve
  })
  s.bobMember.store.intercept('save', (save) => async (params) => {
    started()
    await held
    return await save(params)
  })
  await bobCrypto.unwrap({ bytes: await aliceCrypto.wrap({ bytes: new Uint8Array([1]) }) })
  const flush = bobRegistry.flushReceives(groupID)
  await writing
  let drained = false
  const dispose = bobRegistry.dispose().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  release()
  await Promise.all([flush, dispose])
  expect(drained).toBe(true)
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(1)
})

test('replacement waits for an in-flight receiver write and its queued receive', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const frames = [
    await aliceCrypto.wrap({ bytes: new Uint8Array([1]) }),
    await aliceCrypto.wrap({ bytes: new Uint8Array([2]) }),
  ]

  let releaseFirst: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let markFirst: () => void = () => {}
  const firstStarted = new Promise<void>((resolve) => {
    markFirst = resolve
  })
  const writes: Array<string> = []
  const stopSave = s.bobMember.store.intercept('save', (save) => async (params) => {
    writes.push('save')
    if (writes.length === 1) {
      markFirst()
      await held
    }
    return await save(params)
  })
  let restoreFlushes = () => {}
  try {
    await bobCrypto.unwrap({ bytes: frames[0] as Uint8Array })
    const firstFlush = bobRegistry.flushReceives(groupID)
    await firstStarted
    await bobCrypto.unwrap({ bytes: frames[1] as Uint8Array })
    let markFlushRequested: () => void = () => {}
    const flushRequested = new Promise<void>((resolve) => {
      markFlushRequested = resolve
    })
    const flushReceives = bobRegistry.flushReceives.bind(bobRegistry)
    const flushes = vi.spyOn(bobRegistry, 'flushReceives').mockImplementation((id) => {
      markFlushRequested()
      return flushReceives(id)
    })
    restoreFlushes = () => flushes.mockRestore()
    const replacement = bobRegistry.withHandleReplacing({
      groupID,
      fn: async (handle) => ({ result: undefined, updated: handle }),
    })
    await flushRequested
    releaseFirst()
    await Promise.all([firstFlush, replacement])
    expect(writes).toEqual(['save', 'save', 'save'])
    await bobRegistry.flushReceives(groupID)
    expect(writes).toHaveLength(3)
  } finally {
    releaseFirst()
    restoreFlushes()
    stopSave()
  }
})

test('a failed receiver write is retried by the next flush', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })

  let attempts = 0
  s.bobMember.store.intercept('save', (save) => async (params) => {
    if (++attempts === 1) {
      throw new Error('transient receiver write')
    }
    return await save(params)
  })
  await bobCrypto.unwrap({ bytes: await aliceCrypto.wrap({ bytes: new Uint8Array([1]) }) })
  await expect(bobRegistry.flushReceives(groupID)).rejects.toThrow('transient receiver write')
  await expect(bobRegistry.flushReceives(groupID)).resolves.toBeUndefined()
  expect(attempts).toBe(2)
})

test('renewing a sender lease flushes pending receiver state', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const beforeSaves = s.bobMember.store.count('save')

  const beforeReserves = s.bobMember.store.count('reserveSenderGenerations')
  await bobCrypto.unwrap({ bytes: await aliceCrypto.wrap({ bytes: new Uint8Array([1]) }) })
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(0)
  await bobCrypto.wrap({ bytes: new Uint8Array([2]) })
  expect(s.bobMember.store.count('reserveSenderGenerations') - beforeReserves).toBe(1)
  expect(s.bobMember.store.count('save') - beforeSaves).toBe(1)
})

test('lease renewal waits for an in-flight receiver write and its queued receive', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })
  const frames = [
    await aliceCrypto.wrap({ bytes: new Uint8Array([1]) }),
    await aliceCrypto.wrap({ bytes: new Uint8Array([2]) }),
  ]

  let releaseFirst: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let markFirst: () => void = () => {}
  const firstStarted = new Promise<void>((resolve) => {
    markFirst = resolve
  })
  let receiverWrites = 0
  const stopSave = s.bobMember.store.intercept('save', (save) => async (params) => {
    if (++receiverWrites === 1) {
      markFirst()
      await held
    }
    return await save(params)
  })
  const beforeReserves = s.bobMember.store.count('reserveSenderGenerations')
  let restoreFlushes = () => {}
  try {
    await bobCrypto.unwrap({ bytes: frames[0] as Uint8Array })
    const firstFlush = bobRegistry.flushReceives(groupID)
    await firstStarted
    await bobCrypto.unwrap({ bytes: frames[1] as Uint8Array })
    let markFlushRequested: () => void = () => {}
    const flushRequested = new Promise<void>((resolve) => {
      markFlushRequested = resolve
    })
    const flushReceives = bobRegistry.flushReceives.bind(bobRegistry)
    const flushes = vi.spyOn(bobRegistry, 'flushReceives').mockImplementation((id) => {
      markFlushRequested()
      return flushReceives(id)
    })
    restoreFlushes = () => flushes.mockRestore()
    const renewal = bobCrypto.wrap({ bytes: new Uint8Array([3]) })
    await flushRequested
    expect(s.bobMember.store.count('reserveSenderGenerations') - beforeReserves).toBe(0)
    releaseFirst()
    await Promise.all([firstFlush, renewal])
    expect(receiverWrites).toBe(2)
    expect(s.bobMember.store.count('reserveSenderGenerations') - beforeReserves).toBe(1)
    await bobRegistry.flushReceives(groupID)
    expect(receiverWrites).toBe(2)
  } finally {
    releaseFirst()
    restoreFlushes()

    stopSave()
  }
})

test('an earlier receive still succeeds when its state write is delayed behind a later burst', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: await currentEpoch(bobRegistry, groupID),
    runtime: createRuntime(),
  })

  let releaseFirst: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let markFirst: () => void = () => {}
  const firstStarted = new Promise<void>((resolve) => {
    markFirst = resolve
  })
  let receiverWrites = 0
  const order: Array<number> = []
  const stopSave = s.bobMember.store.intercept('save', (save) => async (params) => {
    {
      const write = ++receiverWrites
      if (write === 1) {
        markFirst()
        await held
      }
      order.push(write)
    }
    return await save(params)
  })
  try {
    const firstFrame = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('first') })
    const secondFrame = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('second') })
    const first = bobCrypto.unwrap({ bytes: firstFrame })
    await expect(first).resolves.toMatchObject({ payload: new TextEncoder().encode('first') })
    const firstFlush = bobRegistry.flushReceives(groupID)
    await firstStarted
    const second = bobCrypto.unwrap({ bytes: secondFrame })
    await expect(second).resolves.toMatchObject({ payload: new TextEncoder().encode('second') })
    releaseFirst()
    await firstFlush
    await bobRegistry.flushReceives(groupID)
    expect(order).toEqual([1, 2])
  } finally {
    releaseFirst()
    stopSave()
  }
})

test('concurrent receive persists merge without losing consumed generations', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const epoch = await currentEpoch(bobRegistry, groupID)
  const currentRegistry = s.restart()
  await currentRegistry.readHandle({ groupID, fn: () => undefined })
  await bobRegistry.readHandle({ groupID, fn: () => undefined })
  await bobRegistry.readHandle({ groupID, fn: () => undefined })
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const currentCrypto = createRegistryGroupCrypto({
    registry: currentRegistry,
    groupID,
    initialEpoch: epoch,
    runtime: createRuntime(),
  })
  const staleCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: epoch,
    runtime: createRuntime(),
  })
  const first = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('consumed by current') })
  const second = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('read by stale') })
  expect((await currentCrypto.unwrap({ bytes: first })).payload).toEqual(
    new TextEncoder().encode('consumed by current'),
  )
  await currentRegistry.flushReceives(groupID)
  expect((await staleCrypto.unwrap({ bytes: second })).payload).toEqual(
    new TextEncoder().encode('read by stale'),
  )
  await expect(bobRegistry.flushReceives(groupID)).resolves.toBeUndefined()
  await expect(staleCrypto.unwrap({ bytes: first })).rejects.toThrow()
  const reopened = createRegistryGroupCrypto({
    registry: s.restart(),
    groupID,
    initialEpoch: epoch,
    runtime: createRuntime(),
  })
  await expect(reopened.unwrap({ bytes: first })).rejects.toThrow()
  await expect(reopened.unwrap({ bytes: second })).rejects.toThrow()
  await currentRegistry.dispose()
})

test('a receive flush superseded by a newer epoch recovers to that epoch', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const epoch = await currentEpoch(bobRegistry, groupID)
  const currentRegistry = s.restart()
  await currentRegistry.readHandle({ groupID, fn: () => undefined })
  await bobRegistry.readHandle({ groupID, fn: () => undefined })
  const aliceCrypto = createRegistryGroupCrypto({
    registry: aliceRegistry,
    groupID,
    initialEpoch: await currentEpoch(aliceRegistry, groupID),
    runtime: createRuntime(),
  })
  const staleCrypto = createRegistryGroupCrypto({
    registry: bobRegistry,
    groupID,
    initialEpoch: epoch,
    runtime: createRuntime(),
  })
  const old = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('old epoch') })
  expect((await staleCrypto.unwrap({ bytes: old })).payload).toEqual(
    new TextEncoder().encode('old epoch'),
  )
  const invite = await s.invite()
  await s.process(currentRegistry, invite.commitMessage)
  let beforeReads = s.bobMember.store.count('get')
  try {
    await expect(bobRegistry.flushReceives(groupID)).rejects.toThrow('superseded')
    expect(await bobRegistry.readHandle({ groupID, fn: (handle) => Number(handle.epoch) })).toBe(
      epoch + 1,
    )
    beforeReads = s.bobMember.store.count('get')
    await s.scheduler.runNext()
    expect(s.bobMember.store.count('get')).toBe(beforeReads)
    const fresh = await aliceCrypto.wrap({ bytes: new TextEncoder().encode('new epoch') })
    expect((await staleCrypto.unwrap({ bytes: fresh })).payload).toEqual(
      new TextEncoder().encode('new epoch'),
    )
  } finally {
    await currentRegistry.dispose()
  }
})

test('sender leases and explicit receive flush boundaries retain their persist counts', async () => {
  const s = await setup((delayMs) => {
    expect(delayMs).toBeGreaterThan(0)
  })
  const { groupID, aliceRegistry, bobRegistry } = s
  const runtime = createRuntime()
  const epoch = await currentEpoch(aliceRegistry, groupID)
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
  })
  const beforeAliceSaves = s.aliceMember.store.count('save')
  const beforeBobSaves = s.bobMember.store.count('save')
  const saves = () =>
    s.aliceMember.store.count('save') +
    s.bobMember.store.count('save') -
    beforeAliceSaves -
    beforeBobSaves
  const beforeReserves = s.aliceMember.store.count('reserveSenderGenerations')
  const reserves = () => s.aliceMember.store.count('reserveSenderGenerations') - beforeReserves
  const sender = vi.spyOn(aliceRegistry, 'encrypt')
  const receive = vi.spyOn(bobRegistry, 'withReceiveHandle')
  const frames: Array<Uint8Array> = []
  for (let index = 0; index < 384; index++)
    frames.push(await aliceCrypto.wrap({ bytes: new TextEncoder().encode(`frame ${index}`) }))
  expect(sender).toHaveBeenCalledTimes(384)
  expect(reserves()).toBe(8)
  expect(saves()).toBe(0)
  let before = saves()
  for (let index = 0; index < 256; index++) {
    expect((await bobCrypto.unwrap({ bytes: frames[index] as Uint8Array })).epoch).toBe(epoch)
    if ((index + 1) % 64 === 0) await bobRegistry.flushReceives(groupID)
  }
  await bobRegistry.flushReceives(groupID)
  expect(saves() - before).toBe(4)
  before = saves()
  for (let index = 256; index < 288; index++) {
    expect((await bobCrypto.unwrap({ bytes: frames[index] as Uint8Array })).epoch).toBe(epoch)
  }
  expect(saves() - before).toBe(0)
  const timedFlush = s.scheduler.pending.find((task) => !task.cancelled)
  expect(timedFlush).toBeDefined()
  await s.scheduler.runNext()
  expect(saves() - before).toBe(1)
  for (let index = 288; index < 384; index++) {
    expect((await bobCrypto.unwrap({ bytes: frames[index] as Uint8Array })).epoch).toBe(epoch)
    if (index === 351) await bobRegistry.flushReceives(groupID)
  }
  await bobRegistry.flushReceives(groupID)
  expect(saves() - before).toBe(3)
  expect(receive).toHaveBeenCalled()
  before = saves()
  for (let index = 0; index < 16; index++) {
    await aliceCrypto.exportSecret({ label: APP_TOPIC_LABEL })
    const sealed = await aliceCrypto.sealEntries(new TextEncoder().encode(`entry ${index}`))
    await bobCrypto.openEntries(sealed.sealed)
  }
  expect(saves()).toBe(before)
  expect(reserves()).toBe(8)
  await Promise.all([aliceRegistry.dispose(), bobRegistry.dispose()])
  vi.restoreAllMocks()
})

test('a receive callback that finishes after dispose is rejected and its frame stays deliverable once', async () => {
  const scheduler = createManualScheduler()
  const g = await createRegistryGroup({
    id: 'review-dispose',
    size: 1,
    includeCommitter: true,
    yield: false,
    registry: { scheduleReceiveFlush: scheduler.schedule },
  })
  const [sender, receiver] = g.members
  if (sender == null || receiver == null) throw new Error('missing members')
  const groupID = g.groupID
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const frame = await sender.registry.encrypt({
    groupID,
    plaintext: new TextEncoder().encode('message'),
  })
  const receive = receiver.registry.withReceiveHandle(groupID, async (h) => {
    entered.resolve()
    await release.promise
    return { result: await h.decrypt({ message: frame }), accepted: 1 }
  })
  const restarted = receiver.restart()
  try {
    await entered.promise
    await receiver.registry.dispose()
    release.resolve()
    await expect(receive).rejects.toBeInstanceOf(GroupHandleRegistryDisposedError)
    await expect(receive).rejects.toThrow('Group handle registry is disposed')
    await expect(
      restarted.withReceiveHandle(groupID, async (h) => ({
        result: await h.decrypt({ message: frame }),
        accepted: 1,
      })),
    ).resolves.toMatchObject({ payload: new TextEncoder().encode('message') })
    await expect(
      restarted.withReceiveHandle(groupID, async (h) => ({
        result: await h.decrypt({ message: frame }),
        accepted: 1,
      })),
    ).rejects.toThrow()
  } finally {
    release.resolve()
    await receive.catch(() => {})
    await restarted.dispose()
    for (const member of g.members) await member.registry.dispose()
  }
})

test('a reload keeps frames spent that no write has stored yet', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const crypto = async (registry: typeof bobRegistry) =>
    createRegistryGroupCrypto({
      registry,
      groupID,
      initialEpoch: await currentEpoch(registry, groupID),
      runtime: createRuntime(),
    })
  const bobCrypto = await crypto(bobRegistry)
  const frame = await (await crypto(aliceRegistry)).wrap({ bytes: new Uint8Array([7]) })
  await bobCrypto.unwrap({ bytes: frame })
  await bobRegistry.reload(groupID)
  await expect((await crypto(bobRegistry)).unwrap({ bytes: frame })).rejects.toThrow()
  await expect((await crypto(s.restart())).unwrap({ bytes: frame })).rejects.toThrow()
})

const StorageErrors = defineErrors('ST', { CONNECTION_DOWN: 'unavailable' })

test('a reload keeps the cached state until a failed receiver write has been saved', async () => {
  const s = await setup()
  const { groupID, aliceRegistry, bobRegistry } = s
  const crypto = async (registry: typeof bobRegistry) =>
    createRegistryGroupCrypto({
      registry,
      groupID,
      initialEpoch: await currentEpoch(registry, groupID),
      runtime: createRuntime(),
    })
  const bobCrypto = await crypto(bobRegistry)
  const frame = await (await crypto(aliceRegistry)).wrap({ bytes: new Uint8Array([7]) })
  await bobCrypto.unwrap({ bytes: frame })
  let down = true
  s.bobMember.store.intercept('save', (save) => async (params) => {
    if (down) throw StorageErrors.create('CONNECTION_DOWN')
    return await save(params)
  })
  const { dropped } = await bobRegistry.reload(groupID)
  await expect(bobCrypto.unwrap({ bytes: frame })).rejects.toThrow()
  down = false
  await s.scheduler.runNext()
  await s.scheduler.runNext()
  await dropped
  await expect(bobCrypto.unwrap({ bytes: frame })).rejects.toThrow()
  await expect((await crypto(s.restart())).unwrap({ bytes: frame })).rejects.toThrow()
})
