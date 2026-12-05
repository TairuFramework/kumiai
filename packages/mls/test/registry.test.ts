import { createInception, didFromInception } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import type { GroupAnchor } from '../src/anchor.js'
import { asControllerLog } from '../src/controller-log.js'
import type { FoldInput } from '../src/fold.js'
import {
  authority,
  beaconOf,
  type ControllerBeacon,
  controllerOf,
  DEVICE_ENTRY_TYPE,
  type DeviceValue,
  denySetOf,
  foldControl,
  isDeviceValue,
  registryApply,
  registrySeed,
} from '../src/registry.js'
import { ROLE_ENTRY_TYPE, type RoleValue } from '../src/roster.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { denyEffects, revokeChain } from './fixtures/controller-chain.js'

const GROUP = 'group-1'
const CREATOR = 'did:key:zCreator'
const PROFILE = 'did:kokuin:profileP'
const DEV_A = 'did:key:zDeviceA'
const DEV_B = 'did:key:zDeviceB'

type DeviceInputParams = {
  issuer: string
  subject: string
  value: DeviceValue
  entryID: string
  groupID?: string
}

function deviceInput({
  issuer,
  subject,
  value,
  entryID,
  groupID = GROUP,
}: DeviceInputParams): FoldInput<DeviceValue> {
  return {
    verified: {
      issuer: normalizeDID(issuer),
      entry: { type: DEVICE_ENTRY_TYPE, groupID, subject, value },
    },
    entryID,
  }
}

type RoleInputParams = {
  issuer: string
  subject: string
  value: RoleValue
  entryID: string
  groupID?: string
}

function roleInput({
  issuer,
  subject,
  value,
  entryID,
  groupID = GROUP,
}: RoleInputParams): FoldInput<RoleValue> {
  return {
    verified: {
      issuer: normalizeDID(issuer),
      entry: { type: ROLE_ENTRY_TYPE, groupID, subject, value },
    },
    entryID,
  }
}

describe('registryApply', () => {
  test('register binds a device to a controller, active', async () => {
    const r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: registrySeed(),
    })
    expect(controllerOf({ registry: r, deviceDID: DEV_A })).toBe(normalizeDID(PROFILE))
    expect(r.devices.get(normalizeDID(DEV_A))?.status).toBe('active')
  })

  test('revoke flips status and populates the deny set, keeping the controller', async () => {
    let r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: registrySeed(),
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: { type: DEVICE_ENTRY_TYPE, groupID: GROUP, subject: DEV_A, value: { op: 'revoke' } },
      },
      state: r,
    })
    expect(r.devices.get(normalizeDID(DEV_A))?.status).toBe('revoked')
    expect(controllerOf({ registry: r, deviceDID: DEV_A })).toBe(normalizeDID(PROFILE))
    expect(denySetOf(r).has(normalizeDID(DEV_A))).toBe(true)
  })

  test('revocation is terminal: a later register/add does not re-activate a revoked subject', async () => {
    let r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: registrySeed(),
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: { type: DEVICE_ENTRY_TYPE, groupID: GROUP, subject: DEV_A, value: { op: 'revoke' } },
      },
      state: r,
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: r,
    })
    expect(r.devices.get(normalizeDID(DEV_A))?.status).toBe('revoked')
    expect(denySetOf(r).has(normalizeDID(DEV_A))).toBe(true)
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'add', controller: PROFILE },
        },
      },
      state: r,
    })
    expect(r.devices.get(normalizeDID(DEV_A))?.status).toBe('revoked')
    expect(denySetOf(r).has(normalizeDID(DEV_A))).toBe(true)
  })

  test('label sets a label without changing binding or status', async () => {
    let r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: registrySeed(),
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'label', label: 'laptop' },
        },
      },
      state: r,
    })
    expect(r.devices.get(normalizeDID(DEV_A))?.label).toBe('laptop')
    expect(r.devices.get(normalizeDID(DEV_A))?.status).toBe('active')
  })
})

describe('authority', () => {
  test('resolves a bound device to its controller', async () => {
    const r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: registrySeed(),
    })
    expect(authority({ registry: r, issuer: DEV_A })).toBe(normalizeDID(PROFILE))
  })

  test('falls back to the issuer when unbound', () => {
    expect(authority({ registry: registrySeed(), issuer: DEV_A })).toBe(normalizeDID(DEV_A))
  })

  test('a revoked device confers no authority, though its raw binding and deny-set membership persist', async () => {
    let r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: registrySeed(),
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'revoke' },
        },
      },
      state: r,
    })
    expect(authority({ registry: r, issuer: DEV_A })).toBe(normalizeDID(DEV_A))
    expect(controllerOf({ registry: r, deviceDID: DEV_A })).toBe(normalizeDID(PROFILE))
    expect(denySetOf(r).has(normalizeDID(DEV_A))).toBe(true)
  })
})

describe('foldControl', () => {
  const anchor: GroupAnchor = { creatorDID: CREATOR, version: 1 }

  test('empty ledger seeds creator-admin and an empty registry', async () => {
    const { roster, registry } = await foldControl({
      tokens: fixtureLookup(),
      entries: [],
      anchor,
      groupID: GROUP,
    })
    expect(roster.roles.get(normalizeDID(CREATOR))).toBe('admin')
    expect(registry.devices.size).toBe(0)
  })

  test('admin-as-controller: a device of an admin profile authors a role entry', async () => {
    const { roster } = await foldControl({
      tokens: fixtureLookup(),
      entries: [
        roleInput({ issuer: CREATOR, subject: PROFILE, value: 'admin', entryID: 'e1' }),
        deviceInput({
          issuer: DEV_A,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
          entryID: 'e2',
        }),
        roleInput({ issuer: DEV_A, subject: DEV_B, value: 'member', entryID: 'e3' }),
      ],
      anchor,
      groupID: GROUP,
    })
    expect(roster.roles.get(normalizeDID(DEV_B))).toBe('member')
  })

  test('a device of a NON-admin profile cannot author a role entry (dropped)', async () => {
    const drops: Array<{ entryID: string }> = []
    const { roster } = await foldControl({
      tokens: fixtureLookup(),
      entries: [
        deviceInput({
          issuer: DEV_A,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
          entryID: 'e1',
        }),
        roleInput({ issuer: DEV_A, subject: DEV_B, value: 'admin', entryID: 'e2' }),
      ],
      anchor,
      groupID: GROUP,
      onDrop: (d) => drops.push(d),
    })
    expect(roster.roles.get(normalizeDID(DEV_B))).toBeUndefined()
    expect(drops.map((d) => d.entryID)).toContain('e2')
  })

  test('registry-so-far, not final: a role entry authored BEFORE its issuer registers is dropped', async () => {
    const { roster } = await foldControl({
      tokens: fixtureLookup(),
      entries: [
        roleInput({ issuer: CREATOR, subject: PROFILE, value: 'admin', entryID: 'a0' }),
        roleInput({ issuer: DEV_A, subject: DEV_B, value: 'member', entryID: 'e1' }),
        deviceInput({
          issuer: DEV_A,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
          entryID: 'e2',
        }),
      ],
      anchor,
      groupID: GROUP,
    })
    expect(roster.roles.get(normalizeDID(DEV_B))).toBeUndefined()
  })

  test('a role entry that would empty the admin set is dropped; the last admin survives', async () => {
    const drops: Array<{ entryID: string }> = []
    const { roster } = await foldControl({
      tokens: fixtureLookup(),
      entries: [roleInput({ issuer: CREATOR, subject: CREATOR, value: 'member', entryID: 'e1' })],
      anchor,
      groupID: GROUP,
      onDrop: (d) => drops.push(d),
    })
    expect(roster.roles.get(normalizeDID(CREATOR))).toBe('admin')
    expect(drops.map((d) => d.entryID)).toContain('e1')
  })

  test('a cross-group entry is dropped by both projections', async () => {
    const { roster, registry } = await foldControl({
      tokens: fixtureLookup(),
      entries: [
        deviceInput({
          issuer: DEV_A,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
          entryID: 'e1',
          groupID: 'other-group',
        }),
      ],
      anchor,
      groupID: GROUP,
    })
    expect(registry.devices.size).toBe(0)
    expect(roster.roles.get(normalizeDID(CREATOR))).toBe('admin')
  })
})

describe('beacon', () => {
  test('a beacon op records the controller log head in the controllers projection', async () => {
    const r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: PROFILE,
          value: { op: 'beacon', logLength: 7, headDigest: 'zHead1' },
        },
      },
      state: registrySeed(),
    })
    const expected: ControllerBeacon = { logLength: 7, headDigest: 'zHead1' }
    expect(beaconOf({ registry: r, controllerDID: PROFILE })).toEqual(expected)
    expect(r.devices.size).toBe(0)
    expect(denySetOf(r).size).toBe(0)
  })

  test('a later beacon overwrites the earlier one (last-write-wins)', async () => {
    let r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: PROFILE,
          value: { op: 'beacon', logLength: 3, headDigest: 'zOld' },
        },
      },
      state: registrySeed(),
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: PROFILE,
          value: { op: 'beacon', logLength: 9, headDigest: 'zNew' },
        },
      },
      state: r,
    })
    expect(beaconOf({ registry: r, controllerDID: PROFILE })).toEqual({
      logLength: 9,
      headDigest: 'zNew',
    })
  })

  test('a device register/revoke leaves the controllers projection untouched', async () => {
    let r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: DEV_A,
          value: { op: 'register', controller: PROFILE },
        },
      },
      state: registrySeed(),
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(DEV_A),
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: GROUP,
          subject: PROFILE,
          value: { op: 'beacon', logLength: 2, headDigest: 'zH' },
        },
      },
      state: r,
    })
    r = await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: normalizeDID(PROFILE),
        entry: { type: DEVICE_ENTRY_TYPE, groupID: GROUP, subject: DEV_A, value: { op: 'revoke' } },
      },
      state: r,
    })
    expect(beaconOf({ registry: r, controllerDID: PROFILE })).toEqual({
      logLength: 2,
      headDigest: 'zH',
    })
    expect(r.devices.get(normalizeDID(DEV_A))?.status).toBe('revoked')
  })

  test('isDeviceValue accepts a well-formed beacon and rejects a malformed one', () => {
    expect(isDeviceValue({ op: 'beacon', logLength: 1, headDigest: 'z' })).toBe(true)
    expect(isDeviceValue({ op: 'beacon', logLength: 1 })).toBe(false)
    expect(isDeviceValue({ op: 'beacon', headDigest: 'z' })).toBe(false)
    expect(isDeviceValue({ op: 'beacon', logLength: '1', headDigest: 'z' })).toBe(false)
  })
})

describe('authenticated lifecycle projections', async () => {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed: seed, profile: 0 })
  const controller = didFromInception(inception.event)
  const rev = await revokeChain({
    seed: seed,
    profile: 0,
    did: controller,
    chain: [inception],
    subject: DEV_A,
  })
  const anchor: GroupAnchor = { creatorDID: CREATOR, version: 1, controller }

  test('records a leafless revocation from authenticated ledger data alone', async () => {
    const entries = [
      deviceInput({
        issuer: DEV_B,
        subject: controller,
        value: {
          effects: denyEffects([inception, rev], DEV_A),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([inception, rev]),
          revoked: [{ did: DEV_A }],
        },
        entryID: 'revoke',
      }),
    ]
    const { registry } = await foldControl({
      tokens: fixtureLookup(),
      entries,
      anchor,
      groupID: GROUP,
    })
    expect(registry.devices.get(DEV_A)).toEqual({
      controller,
      status: 'revoked',
      proofRef: { chainIndex: 1 },
    })
    expect(registry.controllers.get(controller)).toEqual({
      recordedLog: { chain: [inception, rev], events: [] },
      genFloor: 0,
      timeFloor: 0,
      attestations: new Map(),
      removedMembers: new Map(),
      survivorGrants: new Map(),
    })
    expect(denySetOf(registry)).toEqual(new Set([DEV_A]))
  })

  test('replays clock floors and keeps beacons independent of recorded proof', async () => {
    const entries = [
      deviceInput({
        issuer: DEV_B,
        subject: controller,
        value: {
          effects: denyEffects([inception, rev], DEV_A),
          removed: [],
          op: 'revoke',
          proof: asControllerLog([inception, rev]),
          revoked: [{ did: DEV_A }],
        },
        entryID: 'r',
      }),
      deviceInput({
        issuer: DEV_B,
        subject: controller,
        value: { op: 'clock', time: 100 },
        entryID: 'c',
      }),
      deviceInput({
        issuer: DEV_B,
        subject: controller,
        value: { op: 'beacon', logLength: 999, headDigest: 'advisory' },
        entryID: 'b',
      }),
    ]
    const { registry } = await foldControl({
      tokens: fixtureLookup(),
      entries,
      anchor,
      groupID: GROUP,
    })
    expect(registry.controllers.get(controller)).toMatchObject({
      recordedLog: { chain: [inception, rev], events: [] },
      genFloor: 0,
      timeFloor: 100,
    })
    expect(beaconOf({ registry, controllerDID: controller })).toEqual({
      logLength: 999,
      headDigest: 'advisory',
    })
    expect(denySetOf(registry)).toEqual(new Set([DEV_A]))
  })

  test('a lifecycle replay cannot add a discretionary role or device binding', async () => {
    const { roster, registry } = await foldControl({
      tokens: fixtureLookup(),
      entries: [
        roleInput({ issuer: controller, subject: DEV_A, value: 'admin', entryID: 'role' }),
        deviceInput({
          issuer: DEV_A,
          subject: DEV_A,
          value: { op: 'register', controller },
          entryID: 'register',
        }),
      ],
      anchor,
      groupID: GROUP,
    })
    expect(roster.roles).toEqual(new Map([[controller, 'admin']]))
    expect(registry.devices.size).toBe(0)
  })
})

describe('device proof field placement', () => {
  test.each(['register', 'add', 'label', 'clock', 'beacon'] as const)(
    '%s cannot carry proof or revoked fields',
    (op) => {
      const value = { op, controller: PROFILE, time: 100, logLength: 1, headDigest: 'advisory' }
      expect(isDeviceValue({ ...value, proof: [] })).toBe(false)
      expect(isDeviceValue({ ...value, revoked: [] })).toBe(false)
      expect(isDeviceValue({ ...value, proof: [], revoked: [] })).toBe(false)
    },
  )

  test('a management revoke cannot carry declared proof effects', () => {
    expect(isDeviceValue({ op: 'revoke', capability: 'management', revoked: [] })).toBe(false)
  })

  test('proof-bearing revokes and resets still carry proof and declared effects', () => {
    expect(
      isDeviceValue({
        op: 'revoke',
        proof: asControllerLog([]),
        effects: [],
        revoked: [],
        removed: [],
      }),
    ).toBe(true)
    expect(
      isDeviceValue({
        effects: [],
        removed: [],
        op: 'reset',
        proof: asControllerLog([]),
        revoked: [],
      }),
    ).toBe(true)
  })
})
