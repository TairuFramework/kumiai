import { normalizeDID } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import type { GroupAnchor } from '../src/anchor.js'
import { foldEnvelope } from '../src/envelope-fold.js'
import type { FoldInput } from '../src/fold.js'
import {
  authority as _authority,
  beaconOf,
  DEVICE_ENTRY_TYPE,
  registrySeed,
} from '../src/registry.js'
import {
  type GroupPermission,
  ROLE_ENTRY_TYPE,
  type RosterState,
  roleReducer,
} from '../src/roster.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

const GROUP_ID = 'group-1'
const OTHER_GROUP = 'group-2'

const CREATOR_DID = 'did:key:zCreator'
const BOB_DID = 'did:key:zBob'
const MEMBER_DID = 'did:key:zMember'

function roster(entries: Array<[string, GroupPermission]>): RosterState {
  return { roles: new Map(entries.map(([did, permission]) => [normalizeDID(did), permission])) }
}

const EMPTY_REGISTRY = registrySeed()
const ANCHOR: GroupAnchor = { creatorDID: CREATOR_DID, version: 1 }

type EntryParams = {
  issuer: string
  type: string
  value?: unknown
  subject?: string
  groupID?: string
  entryID: string
}

function input({
  issuer,
  type,
  value,
  subject = '',
  groupID = GROUP_ID,
  entryID,
}: EntryParams): FoldInput {
  return {
    verified: { issuer: normalizeDID(issuer), entry: { type, groupID, subject, value } },
    entryID,
  }
}

describe('foldEnvelope', () => {
  test('stores and surfaces an admin-issued app entry, roster unchanged', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const appEntry = input({
      issuer: CREATOR_DID,
      type: 'circle.member',
      value: { note: 'welcome' },
      entryID: 'e1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [appEntry],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.roster.roles).toEqual(base.roles)
      expect(result.surfaced).toEqual([appEntry.verified])
    }
  })

  test('rejects the whole fold when a member issues an app entry', async () => {
    const base = roster([
      [CREATOR_DID, 'admin'],
      [MEMBER_DID, 'member'],
    ])
    const memberEntry = input({
      issuer: MEMBER_DID,
      type: 'circle.member',
      value: { note: 'nope' },
      entryID: 'bad',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [memberEntry],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.entryID).toBe('bad')
      expect(result.reason).toContain(normalizeDID(MEMBER_DID))
    }
  })

  test('reads state-so-far: a promoted subject may author a later entry in the same envelope', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const promoteBob = input({
      issuer: CREATOR_DID,
      type: ROLE_ENTRY_TYPE,
      subject: BOB_DID,
      value: 'admin',
      entryID: 'promote',
    })
    const bobEntry = input({
      issuer: BOB_DID,
      type: 'circle.member',
      value: { note: 'from bob' },
      entryID: 'bob-app',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [promoteBob, bobEntry],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.roster.roles.get(normalizeDID(BOB_DID))).toBe('admin')
      expect(result.surfaced).toEqual([bobEntry.verified])
    }
  })

  test('rejects when the same entries are reordered so the issuer is not yet admin', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const promoteBob = input({
      issuer: CREATOR_DID,
      type: ROLE_ENTRY_TYPE,
      subject: BOB_DID,
      value: 'admin',
      entryID: 'promote',
    })
    const bobEntry = input({
      issuer: BOB_DID,
      type: 'circle.member',
      value: { note: 'from bob' },
      entryID: 'bob-app',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [bobEntry, promoteBob],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.entryID).toBe('bob-app')
    }
  })

  test('rejects an unknown kumiai.* type', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const mystery = input({
      issuer: CREATOR_DID,
      type: 'kumiai.mystery',
      value: 42,
      entryID: 'm1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [mystery],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('unknown kumiai.* type')
      expect(result.entryID).toBe('m1')
    }
  })

  test('surfaces a host entry under the freed `group.` prefix, no longer reserved', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const hostEntry = input({
      issuer: CREATOR_DID,
      type: 'group.settings',
      value: { theme: 'dark' },
      entryID: 'h1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [hostEntry],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.roster.roles).toEqual(base.roles)
      expect(result.surfaced).toEqual([hostEntry.verified])
    }
  })

  test('passes a non-group entry through unread, never inspecting its value', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const arbitrary = input({
      issuer: CREATOR_DID,
      type: 'app.anything',
      value: { deeply: { nested: ['whatever'] } },
      entryID: 'a1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [arbitrary],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.surfaced).toEqual([arbitrary.verified])
      expect(result.surfaced[0]?.entry.value).toBe(arbitrary.verified.entry.value)
    }
  })

  test('rejects an entry signed for a different group even when otherwise authorized', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const crossGroup = input({
      issuer: CREATOR_DID,
      type: 'circle.member',
      value: { note: 'replay' },
      groupID: OTHER_GROUP,
      entryID: 'x1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [crossGroup],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('cross-group entry')
      expect(result.entryID).toBe('x1')
    }
  })

  test('rejects a self-demotion that would empty the admin set', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const selfDemote = input({
      issuer: CREATOR_DID,
      type: ROLE_ENTRY_TYPE,
      subject: CREATOR_DID,
      value: 'member',
      entryID: 'd1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [selfDemote],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('would empty the admin set')
      expect(result.entryID).toBe('d1')
    }
  })

  test('accepts a demotion when a second admin remains', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const promoteBob = input({
      issuer: CREATOR_DID,
      type: ROLE_ENTRY_TYPE,
      subject: BOB_DID,
      value: 'admin',
      entryID: 'promote',
    })
    const selfDemote = input({
      issuer: CREATOR_DID,
      type: ROLE_ENTRY_TYPE,
      subject: CREATOR_DID,
      value: 'member',
      entryID: 'demote',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [promoteBob, selfDemote],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.roster.roles.get(normalizeDID(CREATOR_DID))).toBe('member')
      expect(result.roster.roles.get(normalizeDID(BOB_DID))).toBe('admin')
    }
  })

  test('rejects a kumiai.role whose value is neither admin nor member', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const bogus = input({
      issuer: CREATOR_DID,
      type: ROLE_ENTRY_TYPE,
      subject: BOB_DID,
      value: 'superuser',
      entryID: 'r1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [bogus],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('invalid role value')
      expect(result.entryID).toBe('r1')
    }
  })

  test('an empty envelope changes no roster and surfaces nothing', async () => {
    const base = roster([[CREATOR_DID, 'admin']])

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.roster.roles).toEqual(base.roles)
      expect(result.surfaced).toEqual([])
    }
  })

  test('a demoted admin cannot relay a ledger entry back in through a colluding admin', async () => {
    const base = roster([
      [CREATOR_DID, 'admin'],
      [BOB_DID, 'member'],
    ])
    const colluderEntry = input({
      issuer: CREATOR_DID,
      type: 'circle.member',
      value: { note: 'cover' },
      entryID: 'cover',
    })
    const relayed = input({
      issuer: BOB_DID,
      type: 'circle.member',
      value: { note: 'relayed' },
      entryID: 'relayed',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [colluderEntry, relayed],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toContain(normalizeDID(BOB_DID))
      expect(result.entryID).toBe('relayed')
    }
  })

  test('never throws across any of these inputs', async () => {
    const base = roster([
      [CREATOR_DID, 'admin'],
      [MEMBER_DID, 'member'],
    ])
    const cases: Array<Array<FoldInput>> = [
      [],
      [input({ issuer: CREATOR_DID, type: 'circle.member', value: {}, entryID: 'c1' })],
      [input({ issuer: MEMBER_DID, type: 'circle.member', value: {}, entryID: 'c2' })],
      [input({ issuer: CREATOR_DID, type: 'kumiai.mystery', value: 1, entryID: 'c3' })],
      [
        input({
          issuer: CREATOR_DID,
          type: ROLE_ENTRY_TYPE,
          subject: BOB_DID,
          value: 'x',
          entryID: 'c4',
        }),
      ],
      [input({ issuer: CREATOR_DID, type: 'x', value: null, groupID: OTHER_GROUP, entryID: 'c5' })],
    ]
    for (const entries of cases) {
      await expect(
        foldEnvelope({
          tokens: fixtureLookup(),
          anchor: ANCHOR,
          baseRoster: base,
          baseRegistry: EMPTY_REGISTRY,
          baseHub: null,
          baseRemoved: new Set(),
          entries: entries,
          groupID: GROUP_ID,
        }),
      ).resolves.not.toThrow()
    }
  })
})

describe('foldEnvelope — kumiai.device branch', () => {
  const profile = 'did:kokuin:profileP'
  const dev = 'did:key:zDev'

  test('a device entry bypasses the admin invariant and folds into the registry', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const register = input({
      issuer: dev,
      type: DEVICE_ENTRY_TYPE,
      subject: dev,
      value: { op: 'register', controller: profile },
      entryID: 'd1',
    })
    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [register],
      groupID: GROUP_ID,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(_authority({ registry: result.registry, issuer: dev })).toBe(normalizeDID(profile))
      expect(result.surfaced).toEqual([])
    }
  })

  test('a malformed device value rejects the whole fold', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const bad = input({
      issuer: dev,
      type: DEVICE_ENTRY_TYPE,
      subject: dev,
      value: { op: 'nope' },
      entryID: 'd-bad',
    })
    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [bad],
      groupID: GROUP_ID,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.entryID).toBe('d-bad')
  })

  test('admin-as-controller: a device of an admin profile authors a role entry in the same envelope', async () => {
    const base = roster([[normalizeDID(profile), 'admin']])
    const register = input({
      issuer: dev,
      type: DEVICE_ENTRY_TYPE,
      subject: dev,
      value: { op: 'register', controller: profile },
      entryID: 'd1',
    })
    const grant = input({
      issuer: dev,
      type: ROLE_ENTRY_TYPE,
      subject: 'did:key:zNew',
      value: 'member',
      entryID: 'r1',
    })
    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [register, grant],
      groupID: GROUP_ID,
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.roster.roles.get(normalizeDID('did:key:zNew'))).toBe('member')
  })

  test('an unknown kumiai.* type still fails closed', async () => {
    const base = roster([[CREATOR_DID, 'admin']])
    const mystery = input({ issuer: CREATOR_DID, type: 'kumiai.mystery', value: {}, entryID: 'm1' })
    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster: base,
      baseRegistry: EMPTY_REGISTRY,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [mystery],
      groupID: GROUP_ID,
    })
    expect(result.ok).toBe(false)
  })
})

describe('foldEnvelope beacon', () => {
  const profile = 'did:kokuin:profileP'
  const devA = 'did:key:zDeviceA'
  const baseRoster = roleReducer.seed({ creatorDID: CREATOR_DID, version: 1 })

  test('a beacon entry folds into the candidate registry controllers projection', async () => {
    const beacon = input({
      issuer: devA,
      type: DEVICE_ENTRY_TYPE,
      subject: profile,
      value: { op: 'beacon', logLength: 5, headDigest: 'zH' },
      entryID: 'e1',
    })

    const result = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster,
      baseRegistry: registrySeed(),
      baseHub: null,
      baseRemoved: new Set(),
      entries: [beacon],
      groupID: GROUP_ID,
    })

    expect(result.ok).toBe(true)
    if (result.ok)
      expect(beaconOf({ registry: result.registry, controllerDID: profile })).toEqual({
        logLength: 5,
        headDigest: 'zH',
      })
  })

  test('a base registry beacon survives folding an unrelated device entry', async () => {
    const seedBeacon = input({
      issuer: devA,
      type: DEVICE_ENTRY_TYPE,
      subject: profile,
      value: { op: 'beacon', logLength: 2, headDigest: 'zOld' },
      entryID: 'b0',
    })
    const seeded = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster,
      baseRegistry: registrySeed(),
      baseHub: null,
      baseRemoved: new Set(),
      entries: [seedBeacon],
      groupID: GROUP_ID,
    })
    expect(seeded.ok).toBe(true)
    if (!seeded.ok) return

    const registerDevice = input({
      issuer: devA,
      type: DEVICE_ENTRY_TYPE,
      subject: devA,
      value: { op: 'register', controller: profile },
      entryID: 'r1',
    })
    const next = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: ANCHOR,
      baseRoster,
      baseRegistry: seeded.registry,
      baseHub: null,
      baseRemoved: new Set(),
      entries: [registerDevice],
      groupID: GROUP_ID,
    })

    expect(next.ok).toBe(true)
    if (next.ok)
      expect(beaconOf({ registry: next.registry, controllerDID: profile })).toEqual({
        logLength: 2,
        headDigest: 'zOld',
      })
  })
})

test('lifecycle envelope folds an effect-free log into the candidate registry', async () => {
  const { buildEpoch } = await import('./fixtures/controller-epoch.js')
  const { recordedLogOf, registryForLog } = await import('../src/registry.js')
  const f = await buildEpoch({ members: 1 })
  const entry = input({
    issuer: CREATOR_DID,
    type: DEVICE_ENTRY_TYPE,
    subject: f.did,
    value: { op: 'log', proof: { chain: [], events: f.log.events } },
    entryID: 'log',
  })
  const result = await foldEnvelope({
    tokens: fixtureLookup(),
    anchor: ANCHOR,
    baseRoster: roster([]),
    baseHub: null,
    baseRemoved: new Set(),
    baseRegistry: await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: f.did,
      log: { chain: f.log.chain, events: [] },
    }),
    entries: [entry],
    groupID: GROUP_ID,
    context: { controllerID: f.did, memberController: () => f.did },
  })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.reason)
  expect(recordedLogOf({ registry: result.registry, controller: f.did })?.events).toEqual(
    f.log.events,
  )
})
