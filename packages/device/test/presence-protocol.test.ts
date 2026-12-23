import { expect, test } from 'vitest'

import {
  assertPresenceProfile,
  parsePresence,
  presenceProtocols,
} from '../src/presence-protocol.js'

const profile = {
  label: 'device',
  availability: 'mobile',
  capabilities: [{ protocol: 'chat', version: 0, transports: null }],
}

test('presence copies known fields and rejects malformed envelopes', () => {
  expect(assertPresenceProfile({ ...profile, extra: true })).toEqual(profile)
  for (const value of [null, {}, { profile, clock: 1 }, { profile: {}, clock: 'clock' }])
    expect(parsePresence(value)).toBeNull()
})

for (const [field, limit] of [
  ['label', 128],
  ['protocol', 128],
  ['transport', 64],
] as const) {
  test(`${field} counts UTF-16 units at both boundaries`, () => {
    const input = (value: string) => ({
      ...profile,
      label: field === 'label' ? value : 'device',
      capabilities: [
        {
          protocol: field === 'protocol' ? value : 'chat',
          version: 0,
          transports: field === 'transport' ? [value] : null,
        },
      ],
    })
    for (const length of [1, limit])
      expect(() => assertPresenceProfile(input('a'.repeat(length)))).not.toThrow()
    for (const value of ['', 'a'.repeat(limit + 1), '😀'.repeat(limit / 2 + 1)])
      expect(() => assertPresenceProfile(input(value))).toThrow()
  })
}

test('capability, transport, version and query limits are enforced', () => {
  const capability = profile.capabilities[0]
  expect(() =>
    assertPresenceProfile({ ...profile, capabilities: Array(32).fill(capability) }),
  ).not.toThrow()
  expect(() =>
    assertPresenceProfile({ ...profile, capabilities: Array(33).fill(capability) }),
  ).toThrow()
  for (const version of [0, Number.MAX_SAFE_INTEGER])
    expect(() =>
      assertPresenceProfile({
        ...profile,
        capabilities: [{ ...capability, version, transports: Array(8).fill('a') }],
      }),
    ).not.toThrow()
  for (const version of [
    -1,
    0.1,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])
    expect(() =>
      assertPresenceProfile({ ...profile, capabilities: [{ ...capability, version }] }),
    ).toThrow()
  expect(() =>
    assertPresenceProfile({
      ...profile,
      capabilities: [{ ...capability, transports: Array(9).fill('a') }],
    }),
  ).toThrow()
  expect(presenceProtocols(Array(32).fill('chat'))).toEqual(['chat'])
  expect(presenceProtocols([])).toEqual([])
  expect(() => presenceProtocols(Array(33).fill('chat'))).toThrow()
})
