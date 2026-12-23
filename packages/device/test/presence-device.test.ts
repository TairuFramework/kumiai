import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, expectTypeOf, test } from 'vitest'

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
