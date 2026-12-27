import { encodeMultibase } from '@kokuin/token'
import { expect, test } from 'vitest'

import type { GroupAnchor } from '../src/anchor.js'
import { commitFacts } from '../src/engine/commit.js'
import { foldEnvelope } from '../src/envelope-fold.js'
import type { FoldInput } from '../src/fold.js'
import { engineStateFor } from '../src/group-handle.js'
import { leavingOf, missingLeaveClosures } from '../src/leaving.js'
import { ledgerEntryDigest, verifyLedgerEntry } from '../src/ledger.js'
import { DEVICE_ENTRY_TYPE, foldControl, registryApply, registrySeed } from '../src/registry.js'
import { roleReducer } from '../src/roster.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { createFixtureIdentity } from './fixtures/device.js'
import { leaveToken, leaveWorld } from './fixtures/leaving.js'

const alice = 'did:key:zAlice'
const bob = 'did:key:zBob'
const controller = 'did:key:zController'
const anchor: GroupAnchor = { version: 1, creatorDID: alice, controller }
const requestID = ledgerEntryDigest('request')

function input(
  value: unknown,
  options: { issuer?: string; subject?: string; id?: string } = {},
): FoldInput {
  return {
    entryID: options.id ?? requestID,
    verified: {
      issuer: options.issuer ?? alice,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: 'leave',
        subject: options.subject ?? alice,
        value,
      },
    },
  }
}

async function folds(entries: Array<FoldInput>, groupAnchor = anchor) {
  const dropped: Array<string> = []
  const history = await foldControl({
    tokens: fixtureLookup(),
    entries,
    anchor: groupAnchor,
    groupID: 'leave',
    onDrop: ({ entryID }) => dropped.push(entryID),
  })
  const envelope = await foldEnvelope({
    tokens: fixtureLookup(),
    anchor: groupAnchor,
    baseRoster: roleReducer.seed(groupAnchor),
    baseRegistry: registrySeed(),
    baseHub: null,
    baseRemoved: new Set(),
    entries,
    groupID: 'leave',
    context:
      groupAnchor.controller == null
        ? undefined
        : {
            controllerID: controller,
            memberController: () => controller,
          },
  })
  return { history, envelope, dropped }
}

test('leave must be signed by its subject', async () => {
  const f = await folds([input({ op: 'leave' }, { issuer: bob })])
  expect(f.envelope.ok).toBe(false)
  expect(f.history.registry.leaves.size).toBe(0)
  expect(f.dropped).toEqual([requestID])
})

test.each([
  { version: 1, creatorDID: alice },
  { version: 1, creatorDID: alice, creatorManaged: true },
] as Array<GroupAnchor>)('leave and left are lifecycle-only: %j', async (ordinary) => {
  for (const value of [{ op: 'leave' }, { op: 'left', leave: requestID }]) {
    const f = await folds([input(value)], ordinary)
    expect(f.envelope.ok).toBe(false)
    expect(f.history.registry.leaves.size).toBe(0)
    expect(f.dropped).toEqual([requestID])
  }
})

test.each([
  { op: 'leave', capability: 'token' },
  { op: 'leave', proof: {} },
  { op: 'leave', leave: requestID },
  { op: 'left' },
  { op: 'left', leave: '' },
  { op: 'left', leave: 'invalid' },
  { op: 'left', leave: encodeMultibase(new Uint8Array([1, 2, 3])) },
  { op: 'left', leave: requestID, time: 1 },
  { op: 'clock', time: 1, leave: requestID },
])('strict leave shapes reject unrelated fields: %j', async (value) => {
  const f = await folds([input(value)])
  expect(f.envelope.ok).toBe(false)
  if (!f.envelope.ok && (value.op === 'leave' || value.op === 'left'))
    expect(f.envelope.error).toMatchObject({ detail: 'malformed' })
  expect(f.dropped).toEqual([requestID])
  expect(f.history.registry.leaves.size).toBe(0)
})

test('a second distinct wish is refused', async () => {
  const f = await folds([input({ op: 'leave' }), input({ op: 'leave' }, { id: 'second' })])
  expect(f.envelope.ok).toBe(false)
  expect(f.history.registry.leaves).toEqual(new Map([[requestID, { did: alice, closed: false }]]))
  expect(f.dropped).toEqual(['second'])
})

test('duplicate leave is inert before and after closure', async () => {
  const wish = input({ op: 'leave' })
  const f = await folds([
    wish,
    wish,
    input({ op: 'left', leave: requestID }, { id: 'closing', issuer: bob }),
    wish,
  ])
  expect(f.envelope.ok).toBe(true)
  expect(f.history.registry.leaves).toEqual(new Map([[requestID, { did: alice, closed: true }]]))
  expect(f.dropped).toEqual([])
})

test.each(['unknown', 'subject', 'replay', 'second'])(
  'left must name an open wish once: %s',
  async (kind) => {
    const closing = input({ op: 'left', leave: requestID }, { id: 'closing', issuer: bob })
    const entries =
      kind === 'unknown'
        ? [closing]
        : kind === 'subject'
          ? [
              input({ op: 'leave' }),
              input({ op: 'left', leave: requestID }, { id: 'closing', subject: bob }),
            ]
          : [
              input({ op: 'leave' }),
              closing,
              kind === 'replay'
                ? closing
                : input({ op: 'left', leave: requestID }, { id: 'another' }),
            ]
    const f = await folds(entries)
    expect(f.envelope.ok).toBe(false)
    expect(f.dropped).toEqual([entries.at(-1)?.entryID])
  },
)

test('dropped-first leave cannot gain authority on replay', async () => {
  const earlier = ledgerEntryDigest('earlier')
  const wish = input({ op: 'leave' })
  const f = await folds([
    input({ op: 'leave' }, { id: earlier }),
    wish,
    input({ op: 'left', leave: earlier }, { id: 'closing' }),
    wish,
  ])
  expect(f.history.registry.leaves).toEqual(new Map([[earlier, { did: alice, closed: true }]]))
  expect(f.dropped).toEqual([requestID])
})

test('long and short DIDs share one open wish', async () => {
  const identity = await createFixtureIdentity()
  if (identity.longForm == null) throw new Error('Missing long form')
  const wish = input({ op: 'leave' }, { issuer: identity.id, subject: identity.longForm })
  const f = await folds([
    wish,
    input({ op: 'leave' }, { issuer: identity.longForm, subject: identity.id, id: 'second' }),
  ])
  expect(f.envelope.ok).toBe(false)
  expect(f.history.registry.leaves).toEqual(
    new Map([[requestID, { did: identity.id, closed: false }]]),
  )
})

test.each(['controller', 'entryID'])(
  'registryApply requires leave context: %s',
  async (missing) => {
    await expect(
      registryApply({
        tokens: fixtureLookup(),
        state: registrySeed(),
        verified: {
          issuer: alice,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: 'leave',
            subject: alice,
            value: { op: 'leave' },
          },
        },
        ...(missing === 'controller' ? { entryID: requestID } : { controllerID: controller }),
      }),
    ).rejects.toMatchObject({
      detail: missing === 'controller' ? 'controller-required' : 'malformed',
    })
  },
)

test('leavingOf lists only current open wishes in sorted normalised order', () => {
  const registry = {
    ...registrySeed(),
    leaves: new Map([
      ['a', { did: bob, closed: false }],
      ['b', { did: alice, closed: false }],
      ['c', { did: alice, closed: false }],
      ['d', { did: 'absent', closed: false }],
      ['e', { did: 'closed', closed: true }],
    ]),
  }
  expect(
    leavingOf({
      registry,
      members: [bob, alice, 'closed'].map((id, leafIndex) => ({ id, longForm: id, leafIndex })),
    }),
  ).toEqual([alice, bob])
})

test('new wishes require a pre-commit controller-bound committer', async () => {
  const f = await leaveWorld()
  const token = await leaveToken({ group: f.group, identity: f.identity })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('Invalid wish')
  const change = commitFacts({ state: engineStateFor(f.group), proposals: [] })
  if (change.kind !== 'commit') throw new Error('Missing commit')
  const members = f.group.listMembers().map((member) => ({ ...member, controller: undefined }))
  const { vi } = await import('vitest')
  const spy = vi.spyOn(f.group, 'listMembers').mockReturnValue(members)
  try {
    expect(() =>
      missingLeaveClosures({
        group: f.group,
        change,
        entries: [{ verified, entryID: ledgerEntryDigest(token) }],
      }),
    ).toThrow('issuer-unbound')
  } finally {
    spy.mockRestore()
  }
})

test('a commit cannot open a wish during its own membership transition', async () => {
  const f = await leaveWorld()
  const token = await leaveToken({ group: f.group, identity: f.identity })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('Invalid wish')
  const change = commitFacts({
    state: engineStateFor(f.group),
    proposals: [{ kind: 'remove', removed: f.group.ownLeafIndex }],
  })
  if (change.kind !== 'commit') throw new Error('Missing commit')
  expect(() =>
    missingLeaveClosures({
      group: f.group,
      change,
      entries: [{ verified, entryID: ledgerEntryDigest(token) }],
    }),
  ).toThrow('transition-mismatch')
})
