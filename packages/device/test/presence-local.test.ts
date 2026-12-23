import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { expect, test, vi } from 'vitest'

import { createLocalPresence } from '../src/presence-local.js'

const profile = { label: 'device', availability: 'mobile' as const, capabilities: [] }

test('profile writes survive a crash and a backwards clock on restart', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const crashing = createCrashingStorage(storage)
  const params = {
    storage,
    did: 'did:example:own',
    now: () => Date.UTC(2026, 11, 23),
    changed: vi.fn(),
  }
  const first = createLocalPresence({ ...params, storage: crashing.storage })
  crashing.crashAfter(1)
  await expect(first.set(profile)).rejects.toThrow('crash')
  const saved = await (await storage.device(storage.base)).presence.getLocal()
  expect(saved.profile).toEqual(profile)
  const reopened = createLocalPresence({ ...params, now: () => params.now() - 600_000 })
  await reopened.set(profile)
  expect(reopened.get()?.clock).toBe(saved.clock)
  await reopened.set({ ...profile, label: 'changed' })
  expect((reopened.get()?.clock ?? '') > (saved.clock ?? '')).toBe(true)
})

test('updates run sequentially, copy input, and keep a clock for an unchanged profile', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const changed = vi.fn()
  const local = createLocalPresence({
    storage,
    did: 'did:example:own',
    now: Date.now,
    changed,
  })
  const input = { ...profile }
  const first = local.set(input)
  input.label = 'mutated'
  await first
  const clock = local.get()?.clock
  await local.set(profile)
  expect(local.get()).toEqual({ profile, clock })
  expect(changed).toHaveBeenCalledTimes(1)
  await Promise.all([
    local.set({ ...profile, label: 'second' }),
    local.set({ ...profile, label: 'third' }),
  ])
  expect(local.get()?.profile.label).toBe('third')
  await local.set(null)
  expect(local.get()).toBeNull()
})
