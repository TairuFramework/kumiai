import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import { describe, expect, test, vi } from 'vitest'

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
import { computeHead, genesisHead, LedgerIncompleteError, readLedgerHead } from '../src/head.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { fixtureCarriedTokens, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineState, restoreFromState } from './fixtures/engine.js'

type Fixture = {
  publish: (invite: Invite) => void
  record: (token: string) => void
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
}

function createFixture(): Fixture {
  const tokens = new Map<string, string>()
  return {
    publish: (invite: Invite) => {
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
    },
    record: (token: string) => {
      tokens.set(ledgerEntryDigest(token), token)
    },
    resolveLedgerEntries: async (ids: Array<string>) =>
      ids.map((id) => {
        const token = tokens.get(id)
        if (token == null) throw new Error(`unknown ledger entry ${id}`)
        return token
      }),
  }
}

type InviteMemberParams = {
  fixture: Fixture
  admin: GroupHandle
  adminIdentity: MultiKeyIdentity
  invitee: MultiKeyIdentity
  others?: Array<GroupHandle>
}

async function inviteMember({
  fixture,
  admin,
  adminIdentity,
  invitee,
  others = [],
}: InviteMemberParams): Promise<{ admin: GroupHandle; group: GroupHandle }> {
  const { invite } = await createInvite({
    group: admin,
    identity: adminIdentity,
    recipientDID: invitee.id,
    permission: 'member',
  })
  fixture.publish(invite)
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: invitee }))
  const commit = await commitInvite({
    identity: identityForGroup(admin),
    now: Date.now,
    group: admin,
    keyPackage: bundle.publicPackage,
    invite,
  })
  for (const other of others) {
    await other.processMessage({
      resolveCarriedTokens: async () => commit.carriedTokens,
      message: commit.commitMessage,
    })
  }
  const { group } = await processWelcome({
    identity: invitee,
    invite,
    welcome: commit.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: fixture.resolveLedgerEntries,
    },
  })
  return { admin: commit.newGroup, group }
}

type CommitRoleParams = {
  fixture: Fixture
  admin: GroupHandle
  adminIdentity: MultiKeyIdentity
  subject: MultiKeyIdentity
  value: 'admin' | 'member'
  others?: Array<GroupHandle>
}

async function commitRole({
  fixture,
  admin,
  adminIdentity,
  subject,
  value,
  others = [],
}: CommitRoleParams): Promise<{ admin: GroupHandle; token: string }> {
  const token = await signLedgerEntry({
    identity: adminIdentity,
    entry: {
      type: 'kumiai.role',
      groupID: admin.groupID,
      subject: subject.id,
      value,
    },
  })
  fixture.record(token)
  const commit = await commitLedgerEntries({
    identity: identityForGroup(admin),
    group: admin,
    tokens: [token],
  })
  for (const other of others) {
    await other.processMessage({
      resolveCarriedTokens: async () => commit.carriedTokens,
      message: commit.commitMessage,
    })
  }
  return { admin: commit.newGroup, token }
}

type RejoinParams = {
  fixture: Fixture
  identity: MultiKeyIdentity
  stale: GroupHandle
  live: GroupHandle
  others?: Array<GroupHandle>
}

async function rejoin({
  fixture,
  identity,
  stale,
  live,
  others = [],
}: RejoinParams): Promise<GroupHandle> {
  const { groupInfo } = await exportGroupInfo({ group: live })
  const { commitMessage, group } = await joinGroupExternal({
    now: Date.now,
    identity,
    groupInfo,
    credential: stale.credential,
    resync: true,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: fixture.resolveLedgerEntries,
    },
  })
  await live.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
    message: commitMessage,
  })
  for (const other of others) {
    await other.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })
  }
  return group
}

async function demotedAdminGroup(groupID: string) {
  const fixture = createFixture()
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const carol = await randomIdentity()

  const { group: created } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID,
      resolveLedgerEntries: fixture.resolveLedgerEntries,
    }),
  )
  const withBob = await inviteMember({
    fixture,
    admin: created,
    adminIdentity: alice,
    invitee: bob,
  })
  const withCarol = await inviteMember({
    fixture,
    admin: withBob.admin,
    adminIdentity: alice,
    invitee: carol,
    others: [withBob.group],
  })

  const promoted = await commitRole({
    fixture,
    admin: withCarol.admin,
    adminIdentity: alice,
    subject: bob,
    value: 'admin',
    others: [withBob.group, withCarol.group],
  })
  const demoted = await commitRole({
    fixture,
    admin: promoted.admin,
    adminIdentity: alice,
    subject: bob,
    value: 'member',
    others: [withBob.group, withCarol.group],
  })

  const aliceGroup = demoted.admin
  const carolRejoined = await rejoin({
    fixture,
    identity: carol,
    stale: withCarol.group,
    live: aliceGroup,
    others: [withBob.group],
  })

  return {
    fixture,
    groupID,
    alice,
    bob,
    carol,
    aliceGroup,
    carolRejoined,
    honestLedger: await aliceGroup.getLedger(),
  }
}

describe('bootstrapping a ledger from an untrusted responder', () => {
  test('rejects a genuinely-signed ledger with one demotion omitted, and folds nothing', async () => {
    const { groupID, alice, bob, carol, carolRejoined, honestLedger } =
      await demotedAdminGroup('bootstrap-omission')

    expect(honestLedger).toHaveLength(4)

    const doctored = [...honestLedger.slice(0, 3)]
    expect(doctored).toHaveLength(3)

    for (const token of doctored) {
      const verified = await verifyLedgerEntry({ token })
      expect(verified).not.toBeNull()
      expect(verified?.entry.groupID).toBe(groupID)
      expect(verified?.issuer).toBe(normalizeDID(alice.id))
    }

    const folded = await restoreFromState({
      state: engineState(carolRejoined),
      credential: carolRejoined.credential,
      ledgerEntries: doctored,
    })
    expect(folded.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    await expect(carolRejoined.bootstrapLedger({ tokens: doctored })).rejects.toThrow(
      LedgerIncompleteError,
    )

    expect(carolRejoined.ledger).toHaveLength(0)
    expect(carolRejoined.ledgerTokens).toEqual([])
    expect([...carolRejoined.roster.roles.entries()]).toEqual([[normalizeDID(alice.id), 'admin']])
    expect(carolRejoined.roster.roles.get(normalizeDID(bob.id))).toBeUndefined()
    expect(carolRejoined.roster.roles.get(normalizeDID(carol.id))).toBeUndefined()
    await expect(carolRejoined.isLedgerComplete()).resolves.toBe(false)
  })

  test('rejects a reordered ledger — every entry present, every signature valid', async () => {
    const { alice, bob, carol, carolRejoined, honestLedger } =
      await demotedAdminGroup('bootstrap-reorder')

    const reordered = [
      honestLedger[0] as string,
      honestLedger[1] as string,
      honestLedger[3] as string,
      honestLedger[2] as string,
    ]
    expect([...reordered].sort()).toEqual([...honestLedger].sort())
    for (const token of reordered) {
      expect(await verifyLedgerEntry({ token })).not.toBeNull()
    }

    const folded = await restoreFromState({
      state: engineState(carolRejoined),
      credential: carolRejoined.credential,
      ledgerEntries: reordered,
    })
    expect(folded.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    await expect(carolRejoined.bootstrapLedger({ tokens: reordered })).rejects.toThrow(
      LedgerIncompleteError,
    )

    expect(carolRejoined.ledger).toHaveLength(0)
    expect([...carolRejoined.roster.roles.entries()]).toEqual([[normalizeDID(alice.id), 'admin']])
    expect(carolRejoined.roster.roles.get(normalizeDID(bob.id))).toBeUndefined()
    expect(carolRejoined.roster.roles.get(normalizeDID(carol.id))).toBeUndefined()
  })

  test('accepts the honest ledger and rebuilds the roster the group actually has', async () => {
    const { alice, bob, carol, carolRejoined, honestLedger } =
      await demotedAdminGroup('bootstrap-honest')

    await expect(carolRejoined.isLedgerComplete()).resolves.toBe(false)

    await carolRejoined.bootstrapLedger({ tokens: honestLedger })

    expect(carolRejoined.ledgerTokens).toEqual(honestLedger)
    expect(carolRejoined.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
    expect(carolRejoined.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(carolRejoined.roster.roles.get(normalizeDID(carol.id))).toBe('member')
    await expect(carolRejoined.isLedgerComplete()).resolves.toBe(true)
  })
})

describe('bootstrapLedger surfaces what it brought in', () => {
  test('the host is told about entries enacted while it was away, once', async () => {
    const fixture = createFixture()
    const alice = await randomIdentity()
    const carol = await randomIdentity()
    const groupID = 'bootstrap-surfaces'

    const { group: created } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID,
        resolveLedgerEntries: fixture.resolveLedgerEntries,
      }),
    )
    const withCarol = await inviteMember({
      fixture,
      admin: created,
      adminIdentity: alice,
      invitee: carol,
    })

    const appToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'note',
        groupID,
        subject: carol.id,
        value: 'enacted while carol was away',
      },
    })
    fixture.record(appToken)
    const enacted = await commitLedgerEntries({
      identity: identityForGroup(withCarol.admin),
      group: withCarol.admin,
      tokens: [appToken],
    })
    const aliceGroup = enacted.newGroup

    const surfaced: Array<string> = []
    const carolRejoined = await rejoin({
      fixture,
      identity: carol,
      stale: withCarol.group,
      live: aliceGroup,
    })

    const healed = await restoreFromState({
      state: engineState(carolRejoined),
      credential: carolRejoined.credential,
      ledgerEntries: [],
      options: {
        resolveLedgerEntries: fixture.resolveLedgerEntries,
        onLedgerEntries: (entries) => {
          for (const entry of entries) surfaced.push(String(entry.entry.value))
        },
      },
    })

    const honestLedger = await aliceGroup.getLedger()
    const controlEvents = vi.spyOn(healed, 'emitControlEvents')
    const before = {
      state: engineState(healed),
      ledger: healed.ledger,
      roster: healed.roster,
      registry: healed.registry,
      epoch: healed.epoch,
    }
    await expect(
      healed.bootstrapLedger({
        tokens: honestLedger,
        persist: async () => {
          throw new Error('disk failed')
        },
      }),
    ).rejects.toThrow('disk failed')
    expect(engineState(healed)).toBe(before.state)
    expect(healed.ledger).toBe(before.ledger)
    expect(healed.roster).toBe(before.roster)
    expect(healed.registry).toBe(before.registry)
    expect(healed.epoch).toBe(before.epoch)
    expect(await healed.isLedgerComplete()).toBe(false)
    expect(surfaced).toEqual([])
    expect(controlEvents).not.toHaveBeenCalled()

    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = false
    const applying = healed.bootstrapLedger({
      tokens: honestLedger,
      persist: async (handle) => {
        expect(handle).toBe(healed)
        expect(handle.ledgerTokens).toEqual(honestLedger)
        expect(surfaced).toEqual([])
        entered = true
        await pending
      },
    })
    await vi.waitFor(() => expect(entered).toBe(true))
    expect(surfaced).toEqual([])
    expect(controlEvents).not.toHaveBeenCalled()
    release()
    await applying
    expect(controlEvents).toHaveBeenCalledOnce()

    expect(surfaced).toEqual(['enacted while carol was away'])
    expect(healed.roster.roles.get(normalizeDID(carol.id))).toBe('member')

    await healed.bootstrapLedger({ tokens: await aliceGroup.getLedger() })
    expect(surfaced).toEqual(['enacted while carol was away'])
  })
})

async function promotedAdminWorld(groupID: string) {
  const fixture = createFixture()
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const carol = await randomIdentity()

  const { group: created } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID,
      resolveLedgerEntries: fixture.resolveLedgerEntries,
    }),
  )
  const withBob = await inviteMember({
    fixture,
    admin: created,
    adminIdentity: alice,
    invitee: bob,
  })
  const withCarol = await inviteMember({
    fixture,
    admin: withBob.admin,
    adminIdentity: alice,
    invitee: carol,
    others: [withBob.group],
  })

  const promoted = await commitRole({
    fixture,
    admin: withCarol.admin,
    adminIdentity: alice,
    subject: bob,
    value: 'admin',
    others: [withBob.group, withCarol.group],
  })
  const aliceGroup = promoted.admin
  const bobGroup = withBob.group

  const carolRejoined = await rejoin({
    fixture,
    identity: carol,
    stale: withCarol.group,
    live: aliceGroup,
    others: [bobGroup],
  })
  const honestLedger = await aliceGroup.getLedger()

  const bobToken = await signLedgerEntry({
    identity: bob,
    entry: {
      type: 'kumiai.role',
      groupID,
      subject: carol.id,
      value: 'admin',
    },
  })
  fixture.record(bobToken)
  const bobCommit = await commitLedgerEntries({
    identity: identityForGroup(bobGroup),
    group: bobGroup,
    tokens: [bobToken],
  })
  await aliceGroup.processMessage({
    resolveCarriedTokens: async () => bobCommit.carriedTokens,
    message: bobCommit.commitMessage,
  })
  expect(aliceGroup.roster.roles.get(normalizeDID(carol.id))).toBe('admin')

  return { alice, bob, carol, carolRejoined, honestLedger, bobCommit: bobCommit.commitMessage }
}

describe("a rejoined peer's empty ledger is a roster reset", () => {
  test('an empty-ledger peer rejects the promoted admin’s commit', async () => {
    const stranded = await promotedAdminWorld('bootstrap-liveness-stranded')
    expect(stranded.carolRejoined.ledger).toHaveLength(0)
    await expect(stranded.carolRejoined.isLedgerComplete()).resolves.toBe(false)
    expect(stranded.carolRejoined.roster.roles.get(normalizeDID(stranded.bob.id))).toBeUndefined()
    await expect(
      stranded.carolRejoined.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(stranded.bobCommit),
        message: stranded.bobCommit,
      }),
    ).rejects.toThrow(CommitRejectedError)
  })

  test('a bootstrapped peer applies the promoted admin’s commit', async () => {
    const healed = await promotedAdminWorld('bootstrap-liveness-healed')
    await healed.carolRejoined.bootstrapLedger({ tokens: healed.honestLedger })
    await expect(healed.carolRejoined.isLedgerComplete()).resolves.toBe(true)
    expect(healed.carolRejoined.roster.roles.get(normalizeDID(healed.bob.id))).toBe('admin')

    const epochBefore = healed.carolRejoined.epoch
    await healed.carolRejoined.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(healed.bobCommit),
      message: healed.bobCommit,
    })
    expect(healed.carolRejoined.epoch).toBe(epochBefore + 1n)
    expect(healed.carolRejoined.roster.roles.get(normalizeDID(healed.carol.id))).toBe('admin')
    await expect(healed.carolRejoined.isLedgerComplete()).resolves.toBe(true)
  })
})

describe('the ledger-completeness invariant', () => {
  test('a genesis-only group is complete against a real, group-bound head', async () => {
    const dave = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: dave,
        groupID: 'bootstrap-genesis-only',
        resolveLedgerEntries: async () => {
          throw new Error('the completeness invariant consulted a peer')
        },
      }),
    )

    expect(group.ledger).toHaveLength(0)
    await expect(group.isLedgerComplete()).resolves.toBe(true)

    const authenticated = readLedgerHead(group)
    expect(authenticated?.head).toHaveLength(32)
    expect(authenticated?.head).toEqual(
      computeHead({ groupID: 'bootstrap-genesis-only', entryIDs: [] }),
    )
    expect(authenticated?.head).toEqual(genesisHead('bootstrap-genesis-only'))
    expect(authenticated?.head).not.toEqual(genesisHead('some-other-group'))
    expect(authenticated?.head).not.toEqual(new Uint8Array(32))
  })

  test('true for a healthy handle, false for a rejoined one, and it consults no peer', async () => {
    const fixture = createFixture()
    let resolverCalls = 0
    const spied: Fixture = {
      ...fixture,
      resolveLedgerEntries: async (ids) => {
        resolverCalls += 1
        return fixture.resolveLedgerEntries(ids)
      },
    }

    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group: created } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'bootstrap-invariant',
        resolveLedgerEntries: spied.resolveLedgerEntries,
      }),
    )
    const withBob = await inviteMember({
      fixture: spied,
      admin: created,
      adminIdentity: alice,
      invitee: bob,
    })
    const aliceGroup = withBob.admin

    await expect(aliceGroup.isLedgerComplete()).resolves.toBe(true)

    const bobRejoined = await rejoin({
      fixture: spied,
      identity: bob,
      stale: withBob.group,
      live: aliceGroup,
    })
    expect(bobRejoined.ledger).toHaveLength(0)
    expect(readLedgerHead(bobRejoined)?.head).not.toEqual(genesisHead('bootstrap-invariant'))

    const callsBefore = resolverCalls
    await expect(bobRejoined.isLedgerComplete()).resolves.toBe(false)
    await expect(aliceGroup.isLedgerComplete()).resolves.toBe(true)
    expect(resolverCalls).toBe(callsBefore)
  })

  test('the ledger a responder serves is the ordered token log', async () => {
    const { aliceGroup, honestLedger } = await demotedAdminGroup('bootstrap-getledger')
    expect(await aliceGroup.getLedger()).toEqual(aliceGroup.ledgerTokens)
    expect(await aliceGroup.getLedger()).toEqual(honestLedger)
    expect(
      computeHead({ groupID: aliceGroup.groupID, entryIDs: honestLedger.map(ledgerEntryDigest) }),
    ).toEqual(readLedgerHead(aliceGroup)?.head)
  })
})
