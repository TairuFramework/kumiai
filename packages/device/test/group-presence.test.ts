import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { expect, test, vi } from 'vitest'

import { createGroupPresenceProjection } from '../src/group-presence.js'
import { createLocalPresence } from '../src/presence-local.js'
import type { PresenceEnvelope } from '../src/presence-protocol.js'

const profile = {
  label: 'device',
  availability: 'mobile' as const,
  capabilities: ['chat', 'files', 'transfer', 'outgoing', 'opaque'].map((protocol) => ({
    protocol,
    version: 3,
    transports: ['web'],
  })),
}
const fixture = async () => {
  const storage = await createMemoryDeviceWorld().open()
  const changed = vi.fn()
  const params = { storage, did: 'did:example:own', now: () => Date.UTC(2026, 11, 27), changed }
  const local = createLocalPresence(params)
  await local.set(profile)
  const project = (
    announced: PresenceEnvelope | null,
    options: { protocols?: Array<string>; filterPresence?: boolean } = {},
  ) =>
    createGroupPresenceProjection({
      local,
      announced,
      services: {
        protocols: Object.fromEntries((options.protocols ?? ['chat']).map((name) => [name, {}])),
        tunnels: { transfer: { serve: () => ({ dispose: async () => {} }) }, outgoing: {} },
        filterPresence: options.filterPresence ?? true,
      },
    })
  return { storage, params, local, changed, project }
}
const names = (value: PresenceEnvelope | null) =>
  value?.profile.capabilities.map(({ protocol }) => protocol)

test('announce and query advertise the same selected services, including tunnel-only serving names', async () => {
  const f = await fixture()
  const projected = await f.project(null)
  expect(names(projected.get())).toEqual(['chat', 'transfer'])
  expect(projected.get()?.profile).toEqual({
    ...profile,
    capabilities: [profile.capabilities[0], profile.capabilities[2]],
  })
  expect(projected.get()).toEqual(projected.get())
  expect(f.changed).toHaveBeenCalledTimes(1)
})

test('no selector with a matching announcement preserves opaque capabilities without reserving a clock', async () => {
  const f = await fixture()
  const before = f.local.get()
  const projected = await f.project(before, { protocols: [], filterPresence: false })
  expect(projected.get()).toEqual(before)
  expect(f.local.get()).toEqual(before)
  await f.local.set({ ...profile, label: 'updated' })
  expect(projected.get()).toEqual(f.local.get())
})

test('changed selection after restart or hub switch advances the clock', async () => {
  const f = await fixture()
  const first = (await f.project(null)).get()
  const second = (await f.project(first, { protocols: ['files'] })).get()
  expect((second?.clock ?? '') > (first?.clock ?? '')).toBe(true)
  const detached = (await f.project(null, { protocols: ['files'] })).get()
  expect((detached?.clock ?? '') > (second?.clock ?? '')).toBe(true)
  expect((await (await f.storage.device(f.storage.base)).presence.getLocal()).clock).toBe(
    detached?.clock,
  )
})

test('only matching profiles and clocks suppress an unchanged start', async () => {
  const f = await fixture()
  const saved = (await f.project(null)).get()
  expect((await f.project(saved)).get()).toEqual(saved)
  await f.local.advanceClock()
  const afterOtherGroup = f.local.get()?.clock ?? ''
  const next = (await f.project(saved)).get()
  expect((next?.clock ?? '') > afterOtherGroup).toBe(true)
  expect((await f.project(next)).get()).toEqual(next)
})

for (const exposure of ['crash before mark', 'query only'] as const) {
  for (const returning of [false, true]) {
    test(`${exposure}, followed by ${returning ? 'the saved' : 'a different'} selection, reserves a new clock`, async () => {
      const f = await fixture()
      const saved = (await f.project(null, { protocols: ['chat'] })).get()
      const exposed = (await f.project(saved, { protocols: ['files'] })).get()
      const restarted = createLocalPresence(f.params)
      await restarted.set(profile)
      const next = await createGroupPresenceProjection({
        local: restarted,
        announced: saved,
        services: {
          protocols: returning ? { chat: {} } : {},
          tunnels: { transfer: { serve: () => ({ dispose: async () => {} }) } },
          filterPresence: true,
        },
      })
      expect((next.get()?.clock ?? '') > (exposed?.clock ?? '')).toBe(true)
      expect(names(next.get())).toEqual(returning ? ['chat', 'transfer'] : ['transfer'])
    })
  }
}

test('concurrent starts and profile updates never regress a clock', async () => {
  const f = await fixture()
  const before = f.local.get()?.clock ?? ''
  const [a, b] = await Promise.all([
    f.project(null),
    f.project(null, { protocols: ['files'] }),
    f.local.set({ ...profile, label: 'new' }),
  ])
  const current = f.local.get()?.clock ?? ''
  expect(current > before).toBe(true)
  expect(a.get()?.clock).toBe(current)
  expect(b.get()?.clock).toBe(current)
  expect(a.get()?.profile.label).toBe('new')
  const stable = a.get()
  await f.local.advanceClock()
  expect(a.get()).toEqual(stable)
})

test('a changed effective profile uses the new input clock and unchanged effective profiles stay cached', async () => {
  const f = await fixture()
  const projected = await f.project(null)
  const first = projected.get()
  await f.local.set({
    ...profile,
    capabilities: profile.capabilities.filter(({ protocol }) => protocol !== 'opaque'),
  })
  expect(projected.get()).toEqual(first)
  await f.local.set({ ...profile, label: 'changed' })
  expect(projected.get()?.clock).toBe(f.local.get()?.clock)
  expect((projected.get()?.clock ?? '') > (first?.clock ?? '')).toBe(true)
  await f.local.set(null)
  expect(projected.get()).toBeNull()
})

test('clock reservations survive a crash without emitting a profile trigger', async () => {
  const f = await fixture()
  const before = f.local.get()?.clock ?? ''
  const crashing = createCrashingStorage(f.storage)
  const local = createLocalPresence({ ...f.params, storage: crashing.storage })
  await local.set(profile)
  crashing.crashAfter(1)
  await expect(local.advanceClock()).rejects.toThrow('crash')
  const saved = await (await f.storage.device(f.storage.base)).presence.getLocal()
  expect((saved.clock ?? '') > before).toBe(true)
  expect(saved.profile).toEqual(profile)
  expect(f.changed).toHaveBeenCalledTimes(1)
})

test.each(['before', 'after'] as const)(
  'a crash %s the announcement mark preserves debt',
  async (stage) => {
    const { createDevicePresence } = await import('../src/presence.js')
    const f = await fixture()
    const own: { saved: PresenceEnvelope | null } = { saved: null }
    const accepted: Array<PresenceEnvelope> = []
    const start = async () => {
      const projection = await f.project(own.saved)
      const control = createDevicePresence({
        prepare: async () => {},
        local: projection.get,
        announcedClock: async () => own.saved?.clock ?? null,
        eligible: () => true,
        activating: () => false,
        outboxSize: async () => 0,
        send: async (value) => {
          accepted.push(value)
          if (stage === 'before' && accepted.length === 1) control.dispose()
        },
        markAnnounced: async (value) => {
          own.saved = structuredClone(value)
        },
        membership: { acceptedAt: 0 },
        now: () => 0,
      })
      control.settled()
      return control
    }
    const first = await start()
    await vi.waitFor(() => expect(accepted).toHaveLength(1))
    first.dispose()
    const exposed = accepted[0]?.clock ?? ''
    const restarted = await start()
    if (stage === 'before') {
      await vi.waitFor(() => expect(accepted).toHaveLength(2))
      expect((accepted[1]?.clock ?? '') > exposed).toBe(true)
    } else {
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(accepted).toHaveLength(1)
      expect(own.saved?.clock).toBe(exposed)
    }
    restarted.dispose()
  },
)

test('concurrent reservations and updates keep distinct durable clocks and the latest profile', async () => {
  const f = await fixture()
  const device = f.storage.device
  const written: Array<string | null> = []
  f.storage.device = async (tx) => {
    const records = await device(tx)
    return {
      ...records,
      presence: {
        ...records.presence,
        putLocal: async (value) => {
          written.push(value.clock)
          await records.presence.putLocal(value)
        },
      },
    }
  }
  await Promise.all([
    f.local.advanceClock(),
    f.local.advanceClock(),
    f.local.set({ ...profile, label: 'latest' }),
  ])
  expect(written).toHaveLength(3)
  expect(new Set(written).size).toBe(3)
  expect([...written].sort()).toEqual(written)
  expect((await (await device(f.storage.base)).presence.getLocal()).profile?.label).toBe('latest')
  expect(f.local.get()?.profile.label).toBe('latest')
})

test('removing the selector advances the clock when the announced services change', async () => {
  const f = await fixture()
  const filtered = (await f.project(null)).get()
  const open = (await f.project(filtered, { filterPresence: false })).get()
  expect(open?.profile).toEqual(profile)
  expect((open?.clock ?? '') > (filtered?.clock ?? '')).toBe(true)
  expect((await f.project(open, { filterPresence: false })).get()).toEqual(open)
})

test.each(['missing', 'different clock and profile'] as const)(
  'unfiltered presence reserves a clock for a %s announcement',
  async (scenario) => {
    const f = await fixture()
    const announced = f.local.get()
    if (announced == null) throw new Error('Missing local presence')
    await f.local.advanceClock()
    const before = f.local.get()?.clock ?? ''
    const projected = await f.project(
      scenario === 'missing' ? null : { ...announced, profile: { ...profile, label: 'older' } },
      { filterPresence: false },
    )
    expect((projected.get()?.clock ?? '') > before).toBe(true)
    expect(projected.get()?.profile).toEqual(profile)
  },
)

test('unfiltered presence with no local profile reserves no clock', async () => {
  const f = await fixture()
  await f.local.set(null)
  const advance = vi.spyOn(f.local, 'advanceClock')
  const projection = await f.project(null, { filterPresence: false })
  expect(projection.get()).toBeNull()
  expect(advance).not.toHaveBeenCalled()
})
