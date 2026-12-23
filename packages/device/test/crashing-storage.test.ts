import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { expect, test } from 'vitest'

test('the last base write lands and every later call rejects, including retained ports', async () => {
  const world = createMemoryDeviceWorld()
  const base = await world.open()
  const crash = createCrashingStorage(base)
  const port = await crash.storage.device(base.base)
  crash.crashAfter(1)
  await expect(port.claimOwner('did:example:owner')).rejects.toThrow('crash')
  expect(crash.writes()).toBe(1)
  expect(await (await base.device(base.base)).claimOwner('did:example:other')).toBe(
    'did:example:owner',
  )
  await expect(
    port.hubs.setServerDID({
      hubURL: 'https://hub.example',
      expected: null,
      serverDID: 'did:example:hub',
    }),
  ).rejects.toThrow('crash')
  await expect(crash.storage.device(base.base)).rejects.toThrow('crash')
  expect(await (await base.device(base.base)).hubs.getServerDID('https://hub.example')).toBeNull()
})

test('a transaction counts once and its last write remains durable', async () => {
  const base = await createMemoryDeviceWorld().open()
  const crash = createCrashingStorage(base)
  crash.crashAfter(1)
  await expect(
    crash.storage.withTransaction(base.base, async (tx) => {
      const device = await crash.storage.device(tx)
      await device.claimOwner('did:example:owner')
      await device.hubs.setServerDID({
        hubURL: 'https://hub.example',
        expected: null,
        serverDID: 'did:example:hub',
      })
    }),
  ).rejects.toThrow('crash')
  expect(crash.writes()).toBe(1)
  expect(await (await base.device(base.base)).hubs.getServerDID('https://hub.example')).toBe(
    'did:example:hub',
  )
})

test('a transaction already open when another write crashes cannot commit', async () => {
  const base = await createMemoryDeviceWorld().open()
  const crash = createCrashingStorage(base)
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const tx = crash.storage.withTransaction(base.base, async (scope) => {
    const device = await crash.storage.device(scope)
    await device.hubs.setServerDID({
      hubURL: 'https://hub.example',
      expected: null,
      serverDID: 'did:example:hub',
    })
    entered.resolve()
    await resume.promise
  })
  await entered.promise
  crash.crashAfter(1)
  await expect(
    (await crash.storage.device(base.base)).claimOwner('did:example:owner'),
  ).rejects.toThrow('crash')
  resume.resolve()
  await expect(tx).rejects.toThrow('crash')
  expect(await (await base.device(base.base)).hubs.getServerDID('https://hub.example')).toBeNull()
})

for (const operation of ['saveOpened', 'reserveSenderGenerations', 'localLog'] as const) {
  test(`${operation} counts as a durable base write`, async () => {
    const base = await createMemoryDeviceWorld().open()
    const serialized = {
      mlsState: new Uint8Array([1]),
      credential: '{}',
      epoch: 1,
      ledgerEntries: '[]',
      capabilityTokens: '[]',
      capabilityTokenHistory: '[]',
    }
    await (await base.store(base.base)).save({
      groupID: 'crash-group',
      serialized,
      stateVersion: 0,
      expected: null,
    })
    const crash = createCrashingStorage(base)
    const state = await crash.storage.store(base.base)
    const group = await crash.storage.group(base.base, 'crash-group')
    crash.crashAfter(1)
    const write =
      operation === 'saveOpened'
        ? state.saveOpened({
            groupID: 'crash-group',
            serialized,
            stateVersion: 1,
            expected: { epoch: 1, stateVersion: 0 },
            record: {
              frame: { id: 'frame', topicID: 'chat', protocol: 'chat', segment: 0, position: '1' },
              payload: new Uint8Array([3]),
              senderDID: 'did:example:sender',
            },
          })
        : operation === 'reserveSenderGenerations'
          ? state.reserveSenderGenerations({
              groupID: 'crash-group',
              epoch: 1,
              current: 0,
              size: 64,
              expectedHWM: 0,
            })
          : group.localLog.subscribe({ topicID: 'chat', subscriberDID: 'did:example:subscriber' })
    await expect(write).rejects.toThrow('crash')
    expect(crash.writes()).toBe(1)
    if (operation === 'saveOpened')
      expect(await (await base.group(base.base, 'crash-group')).pendingFrames.list()).toHaveLength(
        1,
      )
    else if (operation === 'reserveSenderGenerations') {
      const row = await (await base.store(base.base)).get('crash-group')
      expect(row?.deleted === false && row.senderGenerationHWM).toBe(64)
    } else {
      const log = (await base.group(base.base, 'crash-group')).localLog
      await log.publish({
        topicID: 'chat',
        senderDID: 'did:example:sender',
        payload: new Uint8Array([4]),
        retain: 'log',
      })
      expect(
        (await log.fetchTopic({ topicID: 'chat', subscriberDID: 'did:example:subscriber' }))
          .messages.length,
      ).toBe(1)
    }
    await expect(group.appOutbox.clear()).rejects.toThrow('crash')
  })
}

test('address writes crash durably and retained address methods reject after a crash', async () => {
  const world = createMemoryDeviceWorld()
  const base = await world.open()
  const crash = createCrashingStorage(base)
  const hubs = (await crash.storage.device(base.base)).hubs
  crash.crashAfter(1)
  await expect(
    hubs.setAddress({ hubURL: 'hub', address: 'https://home.example/' }),
  ).rejects.toThrow('crash')
  await expect(hubs.getAddress('hub')).rejects.toThrow('crash')
  await expect(
    hubs.setAddress({ hubURL: 'hub', address: 'https://work.example/' }),
  ).rejects.toThrow('crash')
  const reopened = await world.open()
  expect(await (await reopened.device(reopened.base)).hubs.getAddress('hub')).toBe(
    'https://home.example/',
  )
})
