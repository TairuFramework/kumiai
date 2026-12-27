import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

import type { GroupAnchor } from '../src/anchor.js'
import { foldEnvelope } from '../src/envelope-fold.js'
import type { FoldDrop, FoldInput } from '../src/fold.js'
import {
  CommitRejectedError,
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  processWelcome,
} from '../src/group.js'
import { commitWithEntries } from '../src/group-commit.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { HUB_ENTRY_TYPE, type HubValue, isHubValue } from '../src/hub-entry.js'
import { signLedgerEntry } from '../src/ledger.js'
import { DEVICE_ENTRY_TYPE, foldControl, registrySeed } from '../src/registry.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
} from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  addMember,
  agent,
  bindingFor,
  lifecycleGroup,
  publish,
  rawEnact,
} from './fixtures/lifecycle-ledger.js'

const HUB_A: HubValue = {
  hubURL: 'https://a.example/hub',
  hubStoreID: 'store-a',
  serverDID: 'did:key:zHubA',
}
const HUB_B: HubValue = {
  hubURL: 'https://b.example/hub?tier=1',
  hubStoreID: 'store-b',
  serverDID: 'did:key:zHubB',
}

type SignHubParams = {
  identity: MultiKeyIdentity
  groupID: string
  value?: unknown
  subject?: string
}

async function signHub({
  identity,
  groupID,
  value = HUB_A,
  subject = groupID,
}: SignHubParams): Promise<string> {
  return await signLedgerEntry({
    identity,
    entry: { type: HUB_ENTRY_TYPE, groupID, subject, value },
  })
}

type SignRoleParams = {
  identity: MultiKeyIdentity
  groupID: string
  subject: string
  value: 'admin' | 'member'
}

async function signRole({ identity, ...entry }: SignRoleParams): Promise<string> {
  return await signLedgerEntry({ identity, entry: { type: ROLE_ENTRY_TYPE, ...entry } })
}

type World = {
  bodies: Map<string, string>
  notified: ReturnType<typeof vi.fn>
  options: {
    resolveControllerChain: typeof fixtureResolveControllerChain
    resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
    onLedgerEntries: () => void
  }
}

type JoinParams = {
  world: World
  group: GroupHandle
  invitee: MultiKeyIdentity
  extra?: Array<string>
}

async function join({ world, group, invitee, extra = [] }: JoinParams) {
  const { invite: base } = await createInvite({
    group,
    identity: identityForGroup(group),
    recipientDID: invitee.id,
    permission: 'member',
  })
  const invite = { ...base, ledgerEntries: [...base.ledgerEntries, ...extra] }
  publish(world.bodies, invite.ledgerEntries)
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: invitee }))
  const commit = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    identity: invitee,
    invite,
    welcome: commit.welcomeMessage,
    keyPackageBundle: bundle,
    options: world.options,
  })
  return { group: commit.newGroup, joined, message: commit.commitMessage }
}

async function createWorld(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const bodies = new Map<string, string>()
  const notified = vi.fn()
  const world: World = {
    bodies,
    notified,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: async (ids) =>
        ids.flatMap((id) => {
          const token = bodies.get(id)
          return token == null ? [] : [token]
        }),
      onLedgerEntries: notified,
    },
  }
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity: alice, groupID, ...world.options }),
  )
  const added = await join({ world, group, invitee: bob })
  return { world, alice, bob, groupID, bodies, aliceGroup: added.group, bobGroup: added.joined }
}

type CommitParams = {
  world: World
  group: GroupHandle
  tokens: Array<string>
  receivers?: Array<GroupHandle>
}

async function commit({ world, group, tokens, receivers = [] }: CommitParams) {
  publish(world.bodies, tokens)
  const result = await commitLedgerEntries({ identity: identityForGroup(group), group, tokens })
  for (const receiver of receivers) await receiver.processMessage({ message: result.commitMessage })
  return result.newGroup
}

async function restore(group: GroupHandle): Promise<GroupHandle> {
  return await restoreGroupState({
    serialized: serializeGroupState(group),
    resolveControllerChain: fixtureResolveControllerChain,
  })
}

type RejoinParams = { world: World; stale: GroupHandle; live: GroupHandle }

async function rejoin({ world, stale, live }: RejoinParams): Promise<GroupHandle> {
  const { groupInfo } = await exportGroupInfo({ group: live })
  const { commitMessage, group } = await joinGroupExternal({
    now: Date.now,
    identity: identityForGroup(stale),
    groupInfo,
    credential: stale.credential,
    resync: true,
    options: world.options,
  })
  await live.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
    message: commitMessage,
  })
  return group
}

async function expectRefused(receiver: GroupHandle, message: Uint8Array): Promise<void> {
  const { epoch, hub, ledgerTokens } = receiver
  const roles = [...receiver.roster.roles]
  await expect(receiver.processMessage({ message })).rejects.toBeInstanceOf(CommitRejectedError)
  expect(receiver.epoch).toBe(epoch)
  expect([...receiver.roster.roles]).toEqual(roles)
  expect(receiver.ledgerTokens).toEqual(ledgerTokens)
  expect(receiver.hub).toEqual(hub)
}

const URL_PREFIX = 'https://a.example/'

describe('isHubValue', () => {
  test.each<[string, unknown]>([
    ['an HTTPS hub', HUB_A],
    ['a query', HUB_B],
    ['plain HTTP', { ...HUB_A, hubURL: 'http://localhost:3000' }],
    ['a port and an IPv6 address', { ...HUB_A, hubURL: 'http://[::1]:3000/hub' }],
    ['a URL of 2048 characters', { ...HUB_A, hubURL: URL_PREFIX.padEnd(2048, 'a') }],
    ['a store ID of 1 character', { ...HUB_A, hubStoreID: 's' }],
    ['a store ID of 256 characters', { ...HUB_A, hubStoreID: 's'.repeat(256) }],
    ['a server DID of 2048 characters', { ...HUB_A, serverDID: 'did:'.padEnd(2048, 'a') }],
  ])('accepts %s', (_name, value) => {
    expect(isHubValue(value)).toBe(true)
  })

  test.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a string', HUB_A.hubURL],
    ['an array', [HUB_A.hubURL, HUB_A.hubStoreID, HUB_A.serverDID]],
    ['a missing URL', { hubStoreID: HUB_A.hubStoreID, serverDID: HUB_A.serverDID }],
    ['a missing store ID', { hubURL: HUB_A.hubURL, serverDID: HUB_A.serverDID }],
    ['a missing server DID', { hubURL: HUB_A.hubURL, hubStoreID: HUB_A.hubStoreID }],
    ['an extra key', { ...HUB_A, note: 'x' }],
    ['a URL that is not a string', { ...HUB_A, hubURL: new URL(HUB_A.hubURL) }],
    ['a store ID that is not a string', { ...HUB_A, hubStoreID: ['s'] }],
    ['a server DID that is not a string', { ...HUB_A, serverDID: 1 }],
    ['a URL that does not parse', { ...HUB_A, hubURL: 'a.example' }],
    ['another protocol', { ...HUB_A, hubURL: 'wss://a.example' }],
    ['a user name', { ...HUB_A, hubURL: 'https://user@a.example' }],
    ['a password', { ...HUB_A, hubURL: 'https://:secret@a.example' }],
    ['a fragment', { ...HUB_A, hubURL: 'https://a.example/#x' }],
    ['an empty fragment', { ...HUB_A, hubURL: 'https://a.example/#' }],
    ['a protocol without slashes', { ...HUB_A, hubURL: 'https:a.example' }],
    ['an upper case protocol', { ...HUB_A, hubURL: 'HTTPS://a.example/' }],
    ['a URL without a host', { ...HUB_A, hubURL: 'https:///path' }],
    ['a leading space', { ...HUB_A, hubURL: ' https://a.example/' }],
    ['a trailing line break', { ...HUB_A, hubURL: 'https://a.example/\n' }],
    ['a backslash', { ...HUB_A, hubURL: 'https://a.example\\@b.example/' }],
    ['a host outside ASCII', { ...HUB_A, hubURL: 'https://ä.example/' }],
    ['a URL of 2049 characters', { ...HUB_A, hubURL: URL_PREFIX.padEnd(2049, 'a') }],
    ['an empty store ID', { ...HUB_A, hubStoreID: '' }],
    ['a store ID of 257 characters', { ...HUB_A, hubStoreID: 's'.repeat(257) }],
    ['a server ID that is not a DID', { ...HUB_A, serverDID: 'key:zHubA' }],
    ['a server DID of 2049 characters', { ...HUB_A, serverDID: 'did:'.padEnd(2049, 'a') }],
  ])('refuses %s', (_name, value) => {
    expect(isHubValue(value)).toBe(false)
  })
})

const GROUP_ID = 'group-1'
const CREATOR = 'did:key:zCreator'
const MEMBER = 'did:key:zMember'

type HubInputParams = {
  issuer?: string
  value?: unknown
  subject?: string
  entryID?: string
}

function hubInput({
  issuer = CREATOR,
  value = HUB_A,
  subject = GROUP_ID,
  entryID = 'hub',
}: HubInputParams = {}): FoldInput {
  return {
    verified: {
      issuer: normalizeDID(issuer),
      entry: { type: HUB_ENTRY_TYPE, groupID: GROUP_ID, subject, value },
    },
    entryID,
  }
}

const REFUSED: Array<[string, FoldInput, RegExp]> = [
  ['an invalid value', hubInput({ value: { ...HUB_A, hubStoreID: '' } }), /invalid hub value/],
  ['another subject', hubInput({ subject: 'group-2' }), /subject/],
  ['a signer without the role', hubInput({ issuer: MEMBER }), /admin/],
]

describe('foldEnvelope and kumiai.hub', () => {
  const base = {
    tokens: fixtureLookup(),
    anchor: { version: 1, creatorDID: CREATOR },
    baseRemoved: new Set<string>(),
    baseRoster: { roles: new Map([[normalizeDID(CREATOR), 'admin' as const]]) },
    baseRegistry: registrySeed(),
    groupID: GROUP_ID,
  }

  test('the last entry replaces the base hub and is not surfaced', async () => {
    const result = await foldEnvelope({
      ...base,
      baseHub: HUB_B,
      entries: [hubInput({ value: HUB_B, entryID: 'first' }), hubInput()],
    })
    expect(result).toMatchObject({ ok: true, hub: HUB_A, surfaced: [] })
  })

  test('a fold without a hub entry keeps the base hub', async () => {
    const result = await foldEnvelope({ ...base, baseHub: HUB_B, entries: [] })
    expect(result).toMatchObject({ ok: true, hub: HUB_B })
  })

  test.each(REFUSED)('refuses the whole commit for %s', async (_name, entry, reason) => {
    const result = await foldEnvelope({ ...base, baseHub: null, entries: [entry] })
    expect(result).toMatchObject({
      ok: false,
      entryID: 'hub',
      reason: expect.stringMatching(reason),
    })
  })
})

describe('foldControl and kumiai.hub', () => {
  const anchor: GroupAnchor = { version: 1, creatorDID: CREATOR }

  test.each(REFUSED)('drops %s and keeps the last valid entry', async (_name, entry, reason) => {
    const drops: Array<FoldDrop> = []
    const { hub } = await foldControl({
      tokens: fixtureLookup(),
      entries: [hubInput({ value: HUB_B, entryID: 'valid' }), entry],
      anchor,
      groupID: GROUP_ID,
      onDrop: (drop) => drops.push(drop),
    })
    expect(hub).toEqual(HUB_B)
    expect(drops).toEqual([
      { entryID: 'hub', type: HUB_ENTRY_TYPE, reason: expect.stringMatching(reason) },
    ])
  })

  test('drops a controller hub entry without recorded management authority', async () => {
    const drops: Array<FoldDrop> = []
    const { hub } = await foldControl({
      tokens: fixtureLookup(),
      entries: [hubInput()],
      anchor: { version: 1, creatorDID: CREATOR, controller: CREATOR },
      groupID: GROUP_ID,
      onDrop: (drop) => drops.push(drop),
    })
    expect(hub).toBeNull()
    expect(drops.map(({ entryID }) => entryID)).toEqual(['hub'])
  })
})

type ControlInputParams = {
  type: string
  subject: string
  value: unknown
  entryID: string
}

function controlInput({ type, subject, value, entryID }: ControlInputParams): FoldInput {
  return {
    verified: {
      issuer: normalizeDID(CREATOR),
      entry: { type, groupID: GROUP_ID, subject, value },
    },
    entryID,
  }
}

describe('authority that changes before a hub entry', () => {
  const anchor: GroupAnchor = { version: 1, creatorDID: CREATOR }
  const Device = 'did:key:zDevice'
  const register = controlInput({
    type: DEVICE_ENTRY_TYPE,
    subject: Device,
    value: { op: 'register', controller: CREATOR },
    entryID: 'register',
  })
  const recorded = hubInput({ issuer: Device, entryID: 'recorded' })
  const revoke = controlInput({
    type: DEVICE_ENTRY_TYPE,
    subject: Device,
    value: { op: 'revoke' },
    entryID: 'revoke',
  })
  const late = hubInput({ issuer: Device, value: HUB_B, entryID: 'late' })

  test('a commit takes the hub of a device of an admin until the device is revoked', async () => {
    const base = {
      tokens: fixtureLookup(),
      anchor,
      baseRemoved: new Set<string>(),
      groupID: GROUP_ID,
    }
    const accepted = await foldEnvelope({
      ...base,
      baseRoster: { roles: new Map([[normalizeDID(CREATOR), 'admin']]) },
      baseRegistry: registrySeed(),
      baseHub: null,
      entries: [register, recorded],
    })
    expect(accepted).toMatchObject({ ok: true, hub: HUB_A })
    if (!accepted.ok) throw new Error(accepted.reason)
    const refused = await foldEnvelope({
      ...base,
      baseRoster: accepted.roster,
      baseRegistry: accepted.registry,
      baseHub: accepted.hub,
      entries: [revoke, late],
    })
    expect(refused).toMatchObject({
      ok: false,
      entryID: 'late',
      reason: expect.stringMatching(/admin/),
    })
  })

  test('a full fold keeps the hub of a device of an admin and drops one after its revocation', async () => {
    const drops: Array<FoldDrop> = []
    const { hub } = await foldControl({
      tokens: fixtureLookup(),
      entries: [register, recorded, revoke, late],
      anchor,
      groupID: GROUP_ID,
      onDrop: (drop) => drops.push(drop),
    })
    expect(hub).toEqual(HUB_A)
    expect(drops.map(({ entryID }) => entryID)).toEqual(['late'])
  })

  test('a full fold drops the hub of a member who was an admin before', async () => {
    const drops: Array<FoldDrop> = []
    const { hub } = await foldControl({
      tokens: fixtureLookup(),
      entries: [
        controlInput({
          type: ROLE_ENTRY_TYPE,
          subject: MEMBER,
          value: 'admin',
          entryID: 'promote',
        }),
        controlInput({
          type: ROLE_ENTRY_TYPE,
          subject: MEMBER,
          value: 'member',
          entryID: 'demote',
        }),
        hubInput({ issuer: MEMBER }),
      ],
      anchor,
      groupID: GROUP_ID,
      onDrop: (drop) => drops.push(drop),
    })
    expect(hub).toBeNull()
    expect(drops.map(({ entryID }) => entryID)).toEqual(['hub'])
  })
})

describe('GroupHandle.hub', () => {
  test('every way to hold the group reads the committed hub', async () => {
    const { world, alice, groupID, aliceGroup, bobGroup } = await createWorld('hub-paths')
    expect(aliceGroup.hub).toBeNull()
    expect(bobGroup.hub).toBeNull()

    const committed = await commit({
      world,
      group: aliceGroup,
      tokens: [await signHub({ identity: alice, groupID })],
      receivers: [bobGroup],
    })
    expect(committed.hub).toEqual(HUB_A)
    expect(bobGroup.hub).toEqual(HUB_A)

    const { group: withCarol, joined } = await join({
      world,
      group: committed,
      invitee: await randomIdentity(),
    })
    expect(withCarol.hub).toEqual(HUB_A)
    expect(joined.hub).toEqual(HUB_A)
    expect((await restore(withCarol)).hub).toEqual(HUB_A)

    const recovered = await rejoin({ world, stale: joined, live: withCarol })
    expect(recovered.hub).toBeNull()
    await recovered.bootstrapLedger({ tokens: await withCarol.getLedger() })
    expect(recovered.hub).toEqual(HUB_A)
  })

  test('onLedgerEntries does not report it, received or bootstrapped', async () => {
    const { world, alice, groupID, aliceGroup, bobGroup } = await createWorld('hub-unsurfaced')
    const committed = await commit({
      world,
      group: aliceGroup,
      tokens: [await signHub({ identity: alice, groupID })],
      receivers: [bobGroup],
    })
    expect(bobGroup.hub).toEqual(HUB_A)
    const recovered = await rejoin({ world, stale: bobGroup, live: committed })
    await recovered.bootstrapLedger({ tokens: await committed.getLedger() })
    expect(recovered.hub).toEqual(HUB_A)
    expect(world.notified).not.toHaveBeenCalled()
  })

  test('the last entry wins within one commit and across two', async () => {
    const { world, alice, groupID, aliceGroup, bobGroup } = await createWorld('hub-last')
    const once = await commit({
      world,
      group: aliceGroup,
      tokens: [
        await signHub({ identity: alice, groupID, value: HUB_B }),
        await signHub({ identity: alice, groupID, value: HUB_A }),
      ],
      receivers: [bobGroup],
    })
    expect(once.hub).toEqual(HUB_A)
    expect(bobGroup.hub).toEqual(HUB_A)

    const twice = await commit({
      world,
      group: once,
      tokens: [await signHub({ identity: alice, groupID, value: HUB_B })],
      receivers: [bobGroup],
    })
    expect(twice.hub).toEqual(HUB_B)
    expect(bobGroup.hub).toEqual(HUB_B)
    expect((await restore(bobGroup)).hub).toEqual(HUB_B)
  })

  test('a caller cannot change the handle through hub or the ledger', async () => {
    const { alice, groupID, aliceGroup } = await createWorld('hub-copy')
    await aliceGroup.applyLedgerEntries([await signHub({ identity: alice, groupID })])
    const read = aliceGroup.hub
    if (read == null) throw new Error('Missing hub')
    read.hubURL = HUB_B.hubURL
    const value = aliceGroup.ledger.at(-1)?.verified.entry.value as HubValue
    expect(value).toEqual(HUB_A)
    expect(() => {
      value.hubURL = HUB_B.hubURL
    }).toThrow(TypeError)
    expect(aliceGroup.hub).toEqual(HUB_A)
  })

  test('a clone keeps its hub when the original changes', async () => {
    const { alice, groupID, aliceGroup } = await createWorld('hub-clone')
    await aliceGroup.applyLedgerEntries([await signHub({ identity: alice, groupID })])
    const clone = aliceGroup.clone()
    await aliceGroup.applyLedgerEntries([await signHub({ identity: alice, groupID, value: HUB_B })])
    expect(aliceGroup.hub).toEqual(HUB_B)
    expect(clone.hub).toEqual(HUB_A)
  })
})

describe('who may sign kumiai.hub', () => {
  test('a member cannot build it, and a received commit with it changes nothing', async () => {
    const { world, alice, bob, groupID, bodies, aliceGroup, bobGroup } =
      await createWorld('hub-member')
    const current = await commit({
      world,
      group: aliceGroup,
      tokens: [await signHub({ identity: alice, groupID })],
      receivers: [bobGroup],
    })
    const token = await signHub({ identity: bob, groupID, value: HUB_B })
    publish(bodies, [token])
    await expect(
      commitLedgerEntries({ identity: bob, group: bobGroup, tokens: [token] }),
    ).rejects.toThrow(/admin/)
    await expect(
      commitLedgerEntries({ identity: alice, group: current, tokens: [token] }),
    ).rejects.toThrow(/non-admin issuer/)
    const fromMember = await rawEnact(bobGroup, [token])
    const fromAdmin = await rawEnact(current, [token])
    await expectRefused(current, fromMember)
    await expectRefused(bobGroup, fromAdmin)
  })

  test.each<[string, Pick<SignHubParams, 'value' | 'subject'>, RegExp]>([
    ['value', { value: { ...HUB_B, hubURL: 'ftp://b.example' } }, /invalid hub value/],
    ['subject', { value: HUB_B, subject: 'did:key:zOther' }, /subject/],
  ])(
    'an invalid %s refuses the commit when built and when received',
    async (name, entry, reason) => {
      const { alice, groupID, bodies, aliceGroup, bobGroup } = await createWorld(
        `hub-invalid-${name}`,
      )
      const token = await signHub({ identity: alice, groupID, ...entry })
      publish(bodies, [token])
      await expect(
        commitLedgerEntries({ identity: alice, group: aliceGroup, tokens: [token] }),
      ).rejects.toThrow(reason)
      await expectRefused(bobGroup, await rawEnact(aliceGroup, [token]))
    },
  )

  test('a role given earlier in the same commit counts', async () => {
    const { world, alice, bob, groupID, aliceGroup, bobGroup } = await createWorld('hub-promoted')
    const committed = await commit({
      world,
      group: aliceGroup,
      tokens: [
        await signRole({ identity: alice, groupID, subject: bob.id, value: 'admin' }),
        await signHub({ identity: bob, groupID }),
      ],
      receivers: [bobGroup],
    })
    expect(committed.hub).toEqual(HUB_A)
    expect(bobGroup.hub).toEqual(HUB_A)
  })

  test('a role taken away earlier in the same commit does not count', async () => {
    const { world, alice, bob, groupID, bodies, aliceGroup, bobGroup } =
      await createWorld('hub-demoted')
    const current = await commit({
      world,
      group: aliceGroup,
      tokens: [await signRole({ identity: alice, groupID, subject: bob.id, value: 'admin' })],
      receivers: [bobGroup],
    })
    const tokens = [
      await signRole({ identity: alice, groupID, subject: bob.id, value: 'member' }),
      await signHub({ identity: bob, groupID }),
    ]
    publish(bodies, tokens)
    await expect(commitLedgerEntries({ identity: alice, group: current, tokens })).rejects.toThrow(
      /non-admin issuer/,
    )
    await expectRefused(bobGroup, await rawEnact(current, tokens))
  })

  test('the entry outlives the role of its signer', async () => {
    const { world, alice, bob, groupID, aliceGroup, bobGroup } = await createWorld('hub-outlives')
    const recorded = await commit({
      world,
      group: aliceGroup,
      tokens: [
        await signRole({ identity: alice, groupID, subject: bob.id, value: 'admin' }),
        await signHub({ identity: bob, groupID }),
      ],
      receivers: [bobGroup],
    })
    const demoted = await commit({
      world,
      group: recorded,
      tokens: [await signRole({ identity: alice, groupID, subject: bob.id, value: 'member' })],
      receivers: [bobGroup],
    })
    expect(demoted.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    const { joined } = await join({ world, group: demoted, invitee: await randomIdentity() })
    expect(joined.hub).toEqual(HUB_A)
    expect((await restore(bobGroup)).hub).toEqual(HUB_A)
  })

  test('a controller group refuses an ordinary hub signer and invites still take consumer entries', async () => {
    const { group, identity, tokens } = await lifecycleGroup()
    const recipient = await agent(51)
    const members = await addMember({
      group,
      identity: recipient,
      binding: await bindingFor({ identity: recipient }),
    })
    const token = await signHub({ identity, groupID: group.groupID })
    publish(tokens, [token])
    await expect(
      commitWithEntries({
        identity,
        group: members.group,
        proposals: [],
        enacted: [token],
        requireAdmin: false,
      }),
    ).rejects.toThrow(/management device/)
    await expectRefused(members.joined, await rawEnact(members.group, [token]))
    await expect(
      createInvite({
        group: members.group,
        identity,
        recipientDID: (await agent(52)).id,
        entries: [token],
      }),
    ).rejects.toThrow(/consumer entries/)
    await members.joined.applyLedgerEntries([token])
    expect(members.joined.hub).toBeNull()
  })

  test('an invite may add a hub entry of the inviter', async () => {
    const { world, alice, groupID, aliceGroup, bobGroup } = await createWorld('hub-invite')
    const { group, joined, message } = await join({
      world,
      group: aliceGroup,
      invitee: await randomIdentity(),
      extra: [await signHub({ identity: alice, groupID })],
    })
    await bobGroup.processMessage({ message })
    expect(group.hub).toEqual(HUB_A)
    expect(joined.hub).toEqual(HUB_A)
    expect(bobGroup.hub).toEqual(HUB_A)
  })
})

describe('a failed persist keeps the old hub', () => {
  const persist = async () => {
    throw new Error('disk failed')
  }

  test('in processMessage', async () => {
    const { world, alice, groupID, bodies, aliceGroup, bobGroup } =
      await createWorld('hub-persist-commit')
    const current = await commit({
      world,
      group: aliceGroup,
      tokens: [await signHub({ identity: alice, groupID })],
      receivers: [bobGroup],
    })
    const token = await signHub({ identity: alice, groupID, value: HUB_B })
    publish(bodies, [token])
    const { commitMessage: message } = await commitLedgerEntries({
      identity: alice,
      group: current,
      tokens: [token],
    })
    await expect(bobGroup.processMessage({ message, persist })).rejects.toThrow('disk failed')
    expect(bobGroup.hub).toEqual(HUB_A)
    await bobGroup.processMessage({ message })
    expect(bobGroup.hub).toEqual(HUB_B)
  })

  test('in bootstrapLedger', async () => {
    const { world, alice, groupID, aliceGroup, bobGroup } =
      await createWorld('hub-persist-bootstrap')
    const current = await commit({
      world,
      group: aliceGroup,
      tokens: [await signHub({ identity: alice, groupID })],
      receivers: [bobGroup],
    })
    const recovered = await rejoin({ world, stale: bobGroup, live: current })
    const tokens = await current.getLedger()
    await recovered.applyLedgerEntries([await signHub({ identity: alice, groupID, value: HUB_B })])
    await expect(recovered.bootstrapLedger({ tokens, persist })).rejects.toThrow('disk failed')
    expect(recovered.hub).toEqual(HUB_B)
    await recovered.bootstrapLedger({ tokens })
    expect(recovered.hub).toEqual(HUB_A)
  })
})
