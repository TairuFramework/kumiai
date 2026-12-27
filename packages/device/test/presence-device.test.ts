import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, expectTypeOf, test, vi } from 'vitest'

import { createDevice } from '../src/device.js'

const profile = { label: 'device', availability: 'mobile' as const, capabilities: [] }

test('local groups keep the profile across restart without announcing or querying a hub', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const params = {
    storage,
    identity,
    protocols: {},
    handlers: () => ({}),
    runtime: createRuntime(),
  }
  const device = await createDevice({ ...params, presence: profile })
  const group = await device.createGroup()
  expectTypeOf(group.protocol).parameter(0).toEqualTypeOf<never>()
  expect(await group.members.query()).toEqual([])
  expect(await group.members.list()).toEqual([])
  expect(await (await storage.group(storage.base, group.id)).appOutbox.list()).toEqual([])
  expect(await (await storage.device(storage.base)).presence.listAnnouncements(group.id)).toEqual(
    [],
  )
  const clock = (await (await storage.device(storage.base)).presence.getLocal()).clock
  await device.dispose()
  const restored = await createDevice(params)
  try {
    expect(await (await storage.device(storage.base)).presence.getLocal()).toEqual({
      profile,
      clock,
    })
    await restored.setPresence(null)
    expect((await (await storage.device(storage.base)).presence.getLocal()).profile).toBeNull()
    await restored.forget(group.id)
    expect(await (await storage.device(storage.base)).presence.listAnnouncements(group.id)).toEqual(
      [],
    )
  } finally {
    await restored.dispose()
  }
})

test('group startup does not wait for presence announcement storage', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const device = await createDevice({
    storage,
    identity,
    protocols: {},
    handlers: () => ({}),
    runtime: createRuntime(),
    presence: profile,
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const read = storage.device.bind(storage)
  vi.spyOn(storage, 'device').mockImplementation(async (tx) => {
    const port = await read(tx)
    return {
      ...port,
      presence: {
        ...port.presence,
        listAnnouncements: async (id) => {
          entered.resolve()
          await release.promise
          return port.presence.listAnnouncements(id)
        },
      },
    }
  })
  try {
    const group = await device.createGroup()
    await entered.promise
    await vi.waitFor(() =>
      expect(group.health()).toMatchObject({ running: true, activation: 'active' }),
    )
  } finally {
    release.resolve()
    await device.dispose()
    vi.restoreAllMocks()
  }
})

test('a local group does not change the presence clock when the device restarts', async () => {
  const world = createMemoryDeviceWorld()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const clocks: Array<string | null> = []
  for (let start = 0; start < 3; start++) {
    const storage = await world.open()
    const device = await createDevice({
      storage,
      identity,
      protocols: {},
      handlers: () => ({}),
      runtime: createRuntime(),
      presence: profile,
    })
    const group = start === 0 ? await device.createGroup() : device.groups()[0]
    await vi.waitFor(() => expect(group?.health().activation).toBe('active'))
    await device.dispose()
    clocks.push((await (await storage.device(storage.base)).presence.getLocal()).clock)
  }
  expect(clocks[0]).toEqual(expect.any(String))
  expect(new Set(clocks).size).toBe(1)
})
