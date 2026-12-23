import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import { buildCurrentGroupAnchorExtension, type GroupAnchor } from '../src/anchor.js'
import { type EnvelopeFoldResult, foldEnvelope } from '../src/envelope-fold.js'
import type { FoldDrop, FoldInput } from '../src/fold.js'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  processWelcome,
  removeMember,
} from '../src/group.js'
import type { LedgerLogEntry } from '../src/group-handle.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { HUB_ENTRY_TYPE } from '../src/hub-entry.js'
import {
  type LedgerEntry,
  ledgerEntryDigest,
  signLedgerEntry,
  verifyLedgerEntry,
} from '../src/ledger.js'
import { DEVICE_ENTRY_TYPE, type FoldControlResult, foldControl } from '../src/registry.js'
import { REMOVAL_ENTRY_TYPE } from '../src/removal-entry.js'
import {
  foldAdminRoster,
  foldRoster,
  type GroupPermission,
  ROLE_ENTRY_TYPE,
  selectRoleEntries,
} from '../src/roster.js'
import { fixtureLookup, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { publish } from './fixtures/lifecycle-ledger.js'

const GROUP_ID = 'creator-managed'
const HUB = { hubURL: 'https://a.example/hub', hubStoreID: 'store-a', serverDID: 'did:key:zHubA' }

const creator = await randomIdentity()
const manager = await randomIdentity()
const manager2 = await randomIdentity()
const member = await randomIdentity()
const member2 = await randomIdentity()
const outsider = await randomIdentity()

const MANAGED: GroupAnchor = { creatorDID: creator.id, version: 1, creatorManaged: true }
const PLAIN: GroupAnchor = { creatorDID: creator.id, version: 1 }

type Draft = Pick<LedgerEntry, 'type' | 'subject' | 'value'>

function role(subject: MultiKeyIdentity, value: GroupPermission): Draft {
  return { type: ROLE_ENTRY_TYPE, subject: subject.id, value }
}

function removal(subject: MultiKeyIdentity, value: unknown = 'removed'): Draft {
  return { type: REMOVAL_ENTRY_TYPE, subject: subject.id, value }
}

function hub(): Draft {
  return { type: HUB_ENTRY_TYPE, subject: GROUP_ID, value: HUB }
}

function register(device: MultiKeyIdentity, controller: MultiKeyIdentity): Draft {
  return {
    type: DEVICE_ENTRY_TYPE,
    subject: device.id,
    value: { op: 'register', controller: controller.id },
  }
}

async function sign(issuer: MultiKeyIdentity, draft: Draft): Promise<LedgerLogEntry> {
  const token = await signLedgerEntry({ identity: issuer, entry: { ...draft, groupID: GROUP_ID } })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('expected a verified entry')
  return { entryID: ledgerEntryDigest(token), token, verified }
}

const setup = await Promise.all([
  sign(creator, role(manager, 'admin')),
  sign(creator, role(manager2, 'admin')),
  sign(creator, role(member, 'member')),
  sign(creator, role(member2, 'member')),
])

type FoldAllParams = { anchor: GroupAnchor; entries: Array<LedgerLogEntry> }

type FoldAllResult = {
  before: FoldControlResult
  live: EnvelopeFoldResult
  replayed: FoldControlResult
  replayDrops: Array<FoldDrop>
  roster: ReadonlyMap<string, GroupPermission>
  rosterDrops: Array<FoldDrop>
  admins: Set<string>
}

async function foldAll({ anchor, entries }: FoldAllParams): Promise<FoldAllResult> {
  const common = { tokens: fixtureLookup(), anchor, groupID: GROUP_ID }
  const before = await foldControl({ ...common, entries: setup })
  const ledger = [...setup, ...entries]
  const replayDrops: Array<FoldDrop> = []
  const rosterDrops: Array<FoldDrop> = []
  const selected = selectRoleEntries(ledger)
  return {
    before,
    live: await foldEnvelope({
      ...common,
      baseRoster: before.roster,
      baseRegistry: before.registry,
      baseHub: before.hub,
      baseRemoved: before.removed,
      entries,
    }),
    replayed: await foldControl({
      ...common,
      entries: ledger,
      onDrop: (drop) => replayDrops.push(drop),
    }),
    replayDrops,
    roster: foldRoster({
      entries: selected,
      anchor,
      groupID: GROUP_ID,
      onDrop: (drop) => rosterDrops.push(drop),
    }).roles,
    rosterDrops,
    admins: foldAdminRoster({ entries: selected, anchor, groupID: GROUP_ID }).admins,
  }
}

function dids(...identities: Array<MultiKeyIdentity>): Set<string> {
  return new Set(identities.map(({ id }) => normalizeDID(id)))
}

type ExpectLastRefusedParams = FoldAllParams & { reason: RegExp }

async function expectLastRefused({
  anchor,
  entries,
  reason,
}: ExpectLastRefusedParams): Promise<void> {
  const accepted = await foldAll({ anchor, entries: entries.slice(0, -1) })
  const refused = await foldAll({ anchor, entries })
  const last = entries.at(-1) as FoldInput
  const drop = {
    entryID: last.entryID,
    type: last.verified.entry.type,
    reason: expect.stringMatching(reason),
  }
  expect(accepted.live).toMatchObject({ ok: true })
  expect(accepted.replayDrops).toEqual([])
  expect(refused.live).toMatchObject({ ok: false, entryID: drop.entryID, reason: drop.reason })
  expect(refused.replayDrops).toEqual([drop])
  expect(refused.replayed).toEqual(accepted.replayed)
  expect(refused.roster).toEqual(accepted.roster)
  expect(refused.roster).toEqual(refused.replayed.roster.roles)
  expect(refused.admins).toEqual(accepted.admins)
  if (drop.type === ROLE_ENTRY_TYPE || drop.type === REMOVAL_ENTRY_TYPE) {
    expect(refused.rosterDrops).toEqual([drop])
  }
}

describe('a group managed by its creator', () => {
  test.each<[string, MultiKeyIdentity, Draft, RegExp]>([
    ['a manager appoints a member', manager, role(member, 'admin'), /only the creator/],
    ['a manager demotes another manager', manager, role(manager2, 'member'), /only the creator/],
    ['a manager demotes the creator', manager, role(creator, 'member'), /only the creator/],
    ['the creator demotes itself', creator, role(creator, 'member'), /creator stays an admin/],
    ['a manager gives a new device a role', manager, role(outsider, 'member'), /only the creator/],
    ['a manager notes another manager', manager, removal(manager2), /ordinary member/],
    ['a manager notes the creator', manager, removal(creator), /ordinary member/],
    ['a manager notes a stranger', manager, removal(outsider), /ordinary member/],
    ['a manager notes with another value', manager, removal(member, 'gone'), /invalid removal/],
    ['the creator writes a note', creator, removal(member), /admin other than the creator/],
    ['a member writes a note', member, removal(member2), /admin other than the creator/],
    ['a stranger writes a note', outsider, removal(member), /admin other than the creator/],
    ['a manager changes the hub', manager, hub(), /only the creator/],
    ['the creator registers a device', creator, register(outsider, creator), /device entries/],
    [
      'a device registers with the creator',
      outsider,
      register(outsider, creator),
      /device entries/,
    ],
  ])('%s: refused live and dropped on replay', async (_name, issuer, draft, reason) => {
    await expectLastRefused({ anchor: MANAGED, entries: [await sign(issuer, draft)], reason })
  })

  test('the creator changes admins and the hub', async () => {
    const { live, replayed, replayDrops, roster, admins } = await foldAll({
      anchor: MANAGED,
      entries: [
        await sign(creator, role(member, 'admin')),
        await sign(creator, role(manager2, 'member')),
        await sign(creator, role(outsider, 'member')),
        await sign(creator, role(creator, 'admin')),
        await sign(creator, hub()),
      ],
    })
    expect(live).toMatchObject({ ok: true, hub: HUB })
    if (!live.ok) throw new Error(live.reason)
    expect(live.roster).toEqual(replayed.roster)
    expect(replayDrops).toEqual([])
    expect(replayed.hub).toEqual(HUB)
    expect(roster).toEqual(replayed.roster.roles)
    expect(roster.get(normalizeDID(outsider.id))).toBe('member')
    expect(admins).toEqual(dids(creator, manager, member))
  })

  test('a manager still writes app entries, and a member does not', async () => {
    const app = { type: 'circle.member', subject: member.id, value: { note: 'welcome' } }
    const entry = await sign(manager, app)
    const { live } = await foldAll({ anchor: MANAGED, entries: [entry] })
    expect(live).toMatchObject({ ok: true, surfaced: [entry.verified] })
    const refused = await foldAll({ anchor: MANAGED, entries: [await sign(member, app)] })
    expect(refused.live).toMatchObject({ ok: false, reason: expect.stringMatching(/non-admin/) })
  })

  test('a note marks an ordinary member, and a later role for it is refused', async () => {
    const note = await sign(manager, removal(member))
    const folded = await foldAll({ anchor: MANAGED, entries: [note] })
    if (!folded.live.ok) throw new Error(folded.live.reason)
    expect(folded.live.removed).toEqual(dids(member))
    expect(folded.live.surfaced).toEqual([])
    expect(folded.live.roster).toEqual(folded.before.roster)
    expect(folded.before.removed).toEqual(new Set())
    expect(folded.replayed.removed).toEqual(dids(member))
    expect(folded.replayDrops).toEqual([])
    expect(folded.rosterDrops).toEqual([])

    for (const permission of ['admin', 'member'] as const) {
      await expectLastRefused({
        anchor: MANAGED,
        entries: [note, await sign(creator, role(member, permission))],
        reason: /removal note/,
      })
    }
    await expectLastRefused({
      anchor: MANAGED,
      entries: [note, await sign(manager2, removal(member))],
      reason: /removal note/,
    })
  })

  test('a note from an earlier change still refuses a role', async () => {
    const { replayed } = await foldAll({
      anchor: MANAGED,
      entries: [await sign(manager, removal(member))],
    })
    const later = await foldEnvelope({
      tokens: fixtureLookup(),
      anchor: MANAGED,
      groupID: GROUP_ID,
      baseRoster: replayed.roster,
      baseRegistry: replayed.registry,
      baseHub: replayed.hub,
      baseRemoved: replayed.removed,
      entries: [await sign(creator, role(member, 'admin'))],
    })
    expect(later).toMatchObject({ ok: false, reason: expect.stringMatching(/removal note/) })
  })

  test('a manager loses the right to write notes with its role', async () => {
    await expectLastRefused({
      anchor: MANAGED,
      entries: [await sign(creator, role(manager, 'member')), await sign(manager, removal(member))],
      reason: /admin other than the creator/,
    })
  })
})

test('without the setting, any admin changes roles and the hub, and a note is refused', async () => {
  const { live, replayed, replayDrops, admins } = await foldAll({
    anchor: PLAIN,
    entries: [
      await sign(manager, role(member, 'admin')),
      await sign(manager, role(creator, 'member')),
      await sign(manager, hub()),
    ],
  })
  expect(live).toMatchObject({ ok: true, hub: HUB, removed: new Set() })
  expect(replayDrops).toEqual([])
  expect(replayed.hub).toEqual(HUB)
  expect(replayed.removed).toEqual(new Set())
  expect(admins).toEqual(dids(manager, manager2, member))

  await expectLastRefused({
    anchor: PLAIN,
    entries: [await sign(manager, removal(member2))],
    reason: /managed by its creator/,
  })
})

type AddParams = {
  group: GroupHandle
  invitee: MultiKeyIdentity
  permission?: GroupPermission
  bodies: Map<string, string>
}

async function add({ group, invitee, permission = 'member', bodies }: AddParams) {
  const identity = identityForGroup(group)
  const { invite } = await createInvite({ group, identity, recipientDID: invitee.id, permission })
  publish(bodies, invite.ledgerEntries)
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: invitee }))
  const { newGroup, commitMessage, welcomeMessage } = await commitInvite({
    identity,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    identity: invitee,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bundle,
    options: optionsFor(bodies),
  })
  return { group: newGroup, joined, message: commitMessage }
}

function optionsFor(bodies: Map<string, string>) {
  return {
    resolveControllerChain: fixtureResolveControllerChain,
    resolveLedgerEntries: async (ids: Array<string>) => {
      return ids.flatMap((id) => bodies.get(id) ?? [])
    },
  }
}

async function managedGroup(bodies: Map<string, string>): Promise<GroupHandle> {
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: creator,
      groupID: GROUP_ID,
      extensions: [
        buildCurrentGroupAnchorExtension({ creatorDID: creator.id, creatorManaged: true }),
      ],
      ...optionsFor(bodies),
    }),
  )
  return group
}

describe('GroupHandle.removedDIDs', () => {
  test('every way to hold the group reads the note, and a failed persist does not', async () => {
    const bodies = new Map<string, string>()
    const withManager = await add({
      group: await managedGroup(bodies),
      invitee: manager,
      permission: 'admin',
      bodies,
    })
    const withMember = await add({ group: withManager.group, invitee: member, bodies })
    await withManager.joined.processMessage({ message: withMember.message })
    const author = withManager.joined
    const receiver = withMember.group
    expect(author.anchor.creatorManaged).toBe(true)
    expect(author.removedDIDs).toEqual(new Set())

    const { token } = await sign(manager, removal(member))
    publish(bodies, [token])
    const leafIndex = author.findMemberLeafIndex(member.id)
    if (leafIndex == null) throw new Error('expected a leaf')
    const removed = await removeMember({
      group: author,
      identity: manager,
      leafIndex,
      ledgerEntries: [token],
    })
    const message = removed.commitMessage
    expect(removed.newGroup.removedDIDs).toEqual(dids(member))
    expect(author.removedDIDs).toEqual(new Set())

    const persist = async () => {
      throw new Error('disk failed')
    }
    await expect(receiver.processMessage({ message, persist })).rejects.toThrow('disk failed')
    expect(receiver.removedDIDs).toEqual(new Set())
    await receiver.processMessage({ message })
    expect(receiver.removedDIDs).toEqual(dids(member))
    expect(receiver.clone().removedDIDs).toEqual(dids(member))

    const restored = await restoreGroupState({
      serialized: serializeGroupState(receiver),
      resolveControllerChain: fixtureResolveControllerChain,
    })
    expect(restored.removedDIDs).toEqual(dids(member))

    const later = await add({ group: receiver, invitee: member2, bodies })
    expect(later.joined.removedDIDs).toEqual(dids(member))

    const { groupInfo } = await exportGroupInfo({ group: later.group })
    const { group: rejoined } = await joinGroupExternal({
      now: Date.now,
      identity: member2,
      groupInfo,
      credential: later.joined.credential,
      resync: true,
      options: optionsFor(bodies),
    })
    const tokens = await later.group.getLedger()
    expect(rejoined.removedDIDs).toEqual(new Set())
    await expect(rejoined.bootstrapLedger({ tokens, persist })).rejects.toThrow('disk failed')
    expect(rejoined.removedDIDs).toEqual(new Set())
    await rejoined.bootstrapLedger({ tokens })
    expect(rejoined.removedDIDs).toEqual(dids(member))
  })

  test('a manager cannot build a role change', async () => {
    const bodies = new Map<string, string>()
    const { joined } = await add({
      group: await managedGroup(bodies),
      invitee: manager,
      permission: 'admin',
      bodies,
    })
    const { token } = await sign(manager, role(member, 'admin'))
    await expect(
      commitLedgerEntries({ identity: manager, group: joined, tokens: [token] }),
    ).rejects.toThrow(/only the creator/)
  })
})
