import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HLC } from '@sozai/hlc'
import { expect, test } from 'vitest'

import { acceptsPresenceClock, nextPresenceClock } from '../src/presence-clock.js'

const did = 'did:example:sender'
const now = Date.UTC(2026, 11, 23)

test('a restart with a backwards clock stays greater in the real store', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const store = (await storage.device(storage.base)).presence
  const first = nextPresenceClock({ did, now, stored: null })
  const second = nextPresenceClock({ did, now: now - 1, stored: first })
  expect(second > first).toBe(true)
  const value = {
    groupID: 'group',
    memberDID: did,
    profile: { label: 'sender', availability: 'mobile' as const, capabilities: [] },
  }
  expect(await store.putAnnouncement({ ...value, clock: second })).toBe(true)
  expect(await store.putAnnouncement({ ...value, clock: first })).toBe(false)
  expect(acceptsPresenceClock({ clock: second, memberDID: did, now })).toBe(true)
})

test('only canonical bounded clocks belonging to the sender are accepted', () => {
  const clock = nextPresenceClock({ did, now, stored: null })
  for (const invalid of [
    clock.replace(':00000000:', ':000000000:'),
    clock.replace(':00000000:', ':100000000:'),
    clock.replace('2026', '+002026'),
    clock.replace('.000Z', 'Z'),
    clock + 'a'.repeat(512),
  ])
    expect(acceptsPresenceClock({ clock: invalid, memberDID: did, now })).toBe(false)
  expect(acceptsPresenceClock({ clock, memberDID: 'did:example:other', now })).toBe(false)
  for (const delta of [300_000, 300_001])
    expect(
      acceptsPresenceClock({
        clock: HLC.serialize({ nodeID: did, wallTime: now + delta, counter: 0 }),
        memberDID: did,
        now,
      }),
    ).toBe(delta === 300_000)
  const rolled = nextPresenceClock({
    did,
    stored: HLC.serialize({ nodeID: did, wallTime: now, counter: 99_999_999 }),
    now: now - 1,
  })
  expect(HLC.tryParse(rolled)).toMatchObject({ wallTime: now + 1, counter: 0 })
})

test('clock length is bounded even when the sender owns its full node ID', () => {
  const memberDID = `did:example:${'a'.repeat(490)}`
  const clock = HLC.serialize({ nodeID: memberDID, wallTime: now, counter: 0 })
  expect(acceptsPresenceClock({ clock, memberDID, now })).toBe(false)
})
