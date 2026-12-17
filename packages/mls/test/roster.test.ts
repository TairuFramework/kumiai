import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import type { GroupAnchor } from '../src/anchor.js'
import type { FoldDrop, FoldInput } from '../src/fold.js'
import type { LedgerLogEntry } from '../src/group-handle.js'
import {
  type LedgerEntry,
  ledgerEntryDigest,
  signLedgerEntry,
  verifyLedgerEntry,
} from '../src/ledger.js'
import {
  foldAdminRoster,
  foldRoster,
  type PositionedFoldInput,
  ROLE_ENTRY_TYPE,
  type RoleValue,
  selectRoleEntries,
} from '../src/roster.js'
import { createFixtureIdentity } from './fixtures/device.js'

const GROUP = 'group-1'

async function makeSigner(): Promise<Promise<MultiKeyIdentity>> {
  return await createFixtureIdentity({})
}

type RoleEntryParams = {
  issuer: string
  groupID: string
  subject: string
  value: RoleValue
  entryID: string
}

function roleEntry({
  issuer,
  groupID,
  subject,
  value,
  entryID,
}: RoleEntryParams): FoldInput<RoleValue> {
  return {
    verified: {
      issuer: normalizeDID(issuer),
      entry: { type: ROLE_ENTRY_TYPE, groupID, subject, value },
    },
    entryID,
  }
}

describe('foldRoster', () => {
  test('an empty ledger seeds the creator as admin and nobody else', async () => {
    const alice = await makeSigner()
    const stranger = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const roster = foldRoster({ entries: [], anchor, groupID: GROUP })

    expect(roster.roles.get(normalizeDID(alice.id))).toBe('admin')
    expect(roster.roles.get(normalizeDID(stranger.id))).toBeUndefined()
  })

  test('an admin promotes a member to admin (through real signing)', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const token = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: GROUP,
        subject: bob.id,
        value: 'admin',
      },
    })
    const verified = await verifyLedgerEntry<RoleValue>({ token })
    expect(verified).not.toBeNull()
    if (verified == null) throw new Error('expected a verified entry')

    const roster = foldRoster({
      entries: [{ verified, entryID: ledgerEntryDigest(token) }],
      anchor,
      groupID: GROUP,
    })

    expect(roster.roles.get(normalizeDID(bob.id))).toBe('admin')
  })

  test('any admin may demote another admin, leaving the demoter untouched', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const carol = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const roster = foldRoster({
      entries: [
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'admin',
          entryID: 'e1',
        }),
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: carol.id,
          value: 'admin',
          entryID: 'e2',
        }),
        roleEntry({
          issuer: bob.id,
          groupID: GROUP,
          subject: carol.id,
          value: 'member',
          entryID: 'e3',
        }),
      ],
      anchor,
      groupID: GROUP,
    })

    expect(roster.roles.get(normalizeDID(carol.id))).toBe('member')
    expect(roster.roles.get(normalizeDID(bob.id))).toBe('admin')
  })

  test('a grant survives its issuer being demoted later (state-so-far, not final)', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const carol = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const roster = foldRoster({
      entries: [
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'admin',
          entryID: 'e1',
        }),
        roleEntry({
          issuer: bob.id,
          groupID: GROUP,
          subject: carol.id,
          value: 'admin',
          entryID: 'e2',
        }),
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'member',
          entryID: 'e3',
        }),
      ],
      anchor,
      groupID: GROUP,
    })

    expect(roster.roles.get(normalizeDID(carol.id))).toBe('admin')
    expect(roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('a role entry from a non-admin issuer is dropped', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const carol = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const drops: Array<FoldDrop> = []
    const roster = foldRoster({
      entries: [
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'member',
          entryID: 'e1',
        }),
        roleEntry({
          issuer: bob.id,
          groupID: GROUP,
          subject: carol.id,
          value: 'admin',
          entryID: 'e2',
        }),
      ],
      anchor,
      groupID: GROUP,
      onDrop: (drop) => drops.push(drop),
    })

    expect(drops).toHaveLength(1)
    expect(roster.roles.get(normalizeDID(carol.id))).toBeUndefined()
    expect(roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('an entry signed for another group is dropped', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const drops: Array<FoldDrop> = []
    const roster = foldRoster({
      entries: [
        roleEntry({
          issuer: alice.id,
          groupID: 'other-group',
          subject: bob.id,
          value: 'admin',
          entryID: 'e1',
        }),
      ],
      anchor,
      groupID: GROUP,
      onDrop: (drop) => drops.push(drop),
    })

    expect(drops).toHaveLength(1)
    expect(roster.roles.get(normalizeDID(bob.id))).toBeUndefined()
  })

  test('an entry may name a DID not otherwise present (DID-keyed, not leaf-keyed)', async () => {
    const alice = await makeSigner()
    const dave = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const roster = foldRoster({
      entries: [
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: dave.id,
          value: 'admin',
          entryID: 'e1',
        }),
      ],
      anchor,
      groupID: GROUP,
    })

    expect(roster.roles.get(normalizeDID(dave.id))).toBe('admin')
  })

  test('the last admin cannot demote themselves to zero admins', async () => {
    const alice = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const drops: Array<FoldDrop> = []
    const roster = foldRoster({
      entries: [
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: alice.id,
          value: 'member',
          entryID: 'e1',
        }),
      ],
      anchor,
      groupID: GROUP,
      onDrop: (drop) => drops.push(drop),
    })

    expect(drops).toHaveLength(1)
    expect(roster.roles.get(normalizeDID(alice.id))).toBe('admin')
  })

  test('demoting the only other admin is allowed while one admin remains', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const roster = foldRoster({
      entries: [
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'admin',
          entryID: 'e1',
        }),
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'member',
          entryID: 'e2',
        }),
      ],
      anchor,
      groupID: GROUP,
    })

    expect(roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(roster.roles.get(normalizeDID(alice.id))).toBe('admin')
  })
})

function positioned(input: FoldInput<RoleValue>, position: number): PositionedFoldInput<RoleValue> {
  return { ...input, position }
}

async function logEntry(identity: MultiKeyIdentity, entry: LedgerEntry): Promise<LedgerLogEntry> {
  const token = await signLedgerEntry({ identity, entry })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('expected a verified entry')
  return { token, verified, entryID: ledgerEntryDigest(token) }
}

describe('foldAdminRoster', () => {
  test('the creator is the only admin at genesis', async () => {
    const alice = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }

    const { admins } = foldAdminRoster({ entries: [], anchor, groupID: GROUP })

    expect(admins).toEqual(new Set([normalizeDID(alice.id)]))
  })

  test('a grant then a demotion, and the roster as it stood before the demotion', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }
    const entries = [
      positioned(
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'admin',
          entryID: 'e1',
        }),
        0,
      ),
      positioned(
        roleEntry({
          issuer: alice.id,
          groupID: GROUP,
          subject: bob.id,
          value: 'member',
          entryID: 'e2',
        }),
        1,
      ),
    ]

    expect(foldAdminRoster({ entries, anchor, groupID: GROUP }).admins).toEqual(
      new Set([normalizeDID(alice.id)]),
    )
    expect(foldAdminRoster({ entries, anchor, groupID: GROUP, throughPosition: 0 }).admins).toEqual(
      new Set([normalizeDID(alice.id), normalizeDID(bob.id)]),
    )
  })
})

describe('selectRoleEntries', () => {
  test('keeps whole-ledger positions across non-role entries', async () => {
    const alice = await makeSigner()
    const bob = await makeSigner()
    const anchor: GroupAnchor = { creatorDID: alice.id, version: 1 }
    const ledger = [
      await logEntry(alice, {
        type: ROLE_ENTRY_TYPE,
        groupID: GROUP,
        subject: bob.id,
        value: 'admin',
      }),
      await logEntry(alice, { type: 'test.other', groupID: GROUP, subject: bob.id, value: 1 }),
      await logEntry(alice, { type: 'test.other', groupID: GROUP, subject: bob.id, value: 2 }),
      await logEntry(alice, {
        type: ROLE_ENTRY_TYPE,
        groupID: GROUP,
        subject: bob.id,
        value: 'member',
      }),
    ]

    const entries = selectRoleEntries(ledger)

    expect(entries.map(({ position }) => position)).toEqual([0, 3])
    expect(entries.map(({ entryID }) => entryID)).toEqual([ledger[0]?.entryID, ledger[3]?.entryID])
    expect(foldAdminRoster({ entries, anchor, groupID: GROUP, throughPosition: 2 }).admins).toEqual(
      new Set([normalizeDID(alice.id), normalizeDID(bob.id)]),
    )
    expect(foldAdminRoster({ entries, anchor, groupID: GROUP, throughPosition: 3 }).admins).toEqual(
      new Set([normalizeDID(alice.id)]),
    )
  })
})
