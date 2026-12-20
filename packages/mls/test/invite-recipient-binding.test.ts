import { normalizeDID } from '@kokuin/token'
import type { KeyPackage } from 'ts-mls'
import { defaultCredentialTypes } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { controlCapabilities } from '../src/anchor.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type Invite,
  InviteRecipientMismatchError,
  processWelcome,
} from '../src/index.js'
import { signLedgerEntry } from '../src/ledger.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineKeyPackage, publicPackageBytes } from './fixtures/engine.js'

describe('InviteRecipientMismatchError', () => {
  test('carries the group and both DIDs, and names both in its message', () => {
    const error = new InviteRecipientMismatchError({
      groupID: 'g-1',
      expectedDID: 'did:key:zBob',
      actualDID: 'did:key:zAlice',
    })

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('InviteRecipientMismatchError')
    expect(error.groupID).toBe('g-1')
    expect(error.expectedDID).toBe('did:key:zBob')
    expect(error.actualDID).toBe('did:key:zAlice')
    expect(error.message).toContain('did:key:zBob')
    expect(error.message).toContain('did:key:zAlice')
  })

  test('exposes its fields as getters, so an assignment cannot rewrite the report', () => {
    const error = new InviteRecipientMismatchError({
      groupID: 'g-1',
      expectedDID: 'did:key:zBob',
      actualDID: 'did:key:zAlice',
    })

    expect(() => {
      ;(error as unknown as { expectedDID: string }).expectedDID = 'did:key:zMallory'
    }).toThrow(TypeError)
    expect(error.expectedDID).toBe('did:key:zBob')
  })
})

describe('commitInvite binds the key package to the invite recipient', () => {
  test('refuses a key package belonging to someone other than the invite recipient', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const mallory = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-substitution',
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })

    const malloryBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: mallory,
      capabilities: controlCapabilities(),
    })

    const thrown: unknown = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: malloryBundle.publicPackage,
      invite,
    }).catch((error: unknown) => error)

    if (!(thrown instanceof InviteRecipientMismatchError)) {
      throw new Error(`commitInvite resolved, or rejected with the wrong error: ${String(thrown)}`)
    }
    expect(thrown.groupID).toBe('g-substitution')
    expect(thrown.expectedDID).toBe(bob.id)
    expect(thrown.actualDID).toBe(mallory.id)
  })

  test('the refusal leaves the roster clean and the handle usable for an honest retry', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const mallory = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-no-advance',
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const malloryBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: mallory,
      capabilities: controlCapabilities(),
    })

    await expect(
      commitInvite({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        keyPackage: malloryBundle.publicPackage,
        invite,
      }),
    ).rejects.toThrow(InviteRecipientMismatchError)

    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })
    const { newGroup } = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    expect(newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(newGroup.roster.roles.get(normalizeDID(mallory.id))).toBeUndefined()
  })

  test('the honest path still commits and the recipient joins', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-honest',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })

    const { welcomeMessage, newGroup } = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bobBundle.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    expect(bobGroup.groupID).toBe('g-honest')
    expect(newGroup.roster.roles.get(bob.id)).toBe('member')
  })
})

describe('commitInvite refuses an invite it cannot bind', () => {
  test('refuses an invite that enacts no role entry for this group', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-no-role',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })

    const noteToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'app.note',
        groupID: 'g-no-role',
        subject: bob.id,
        value: 'not a role grant',
      },
    })
    const invite: Invite = {
      groupID: 'g-no-role',
      inviterID: alice.id,
      recipientDID: bob.id,
      ledgerEntries: [...group.ledgerTokens, noteToken],
    }

    await expect(
      commitInvite({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        keyPackage: bobBundle.publicPackage,
        invite,
      }),
    ).rejects.toThrow(/enacts no kumiai\.role entry for this group/)
  })

  test('an invite carrying a promotion binds to the grant that comes last, not the promotion', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-promotion-ride',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })
    const { invite: bobInvite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { newGroup: withBob } = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bobBundle.publicPackage,
      invite: bobInvite,
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: 'g-promotion-ride',
        subject: bob.id,
        value: 'admin',
      },
    })
    const { invite: carolInvite } = await createInvite({
      group: withBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolRoleToken = carolInvite.ledgerEntries[carolInvite.ledgerEntries.length - 1]
    if (carolRoleToken == null) {
      throw new Error('createInvite produced an invite with no ledger entries')
    }
    const withPromotion: Invite = {
      ...carolInvite,
      ledgerEntries: [...carolInvite.ledgerEntries.slice(0, -1), promoteBob, carolRoleToken],
    }

    const bobSecondBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })
    const thrown: unknown = await commitInvite({
      identity: identityForGroup(withBob),
      now: Date.now,
      group: withBob,
      keyPackage: bobSecondBundle.publicPackage,
      invite: withPromotion,
    }).catch((error: unknown) => error)

    if (!(thrown instanceof InviteRecipientMismatchError)) {
      throw new Error(`commitInvite resolved, or rejected with the wrong error: ${String(thrown)}`)
    }
    expect(thrown.expectedDID).toBe(carol.id)
    expect(thrown.actualDID).toBe(bob.id)

    const carolBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
      capabilities: controlCapabilities(),
    })
    const { newGroup } = await commitInvite({
      identity: identityForGroup(withBob),
      now: Date.now,
      group: withBob,
      keyPackage: carolBundle.publicPackage,
      invite: withPromotion,
    })
    expect(newGroup.roster.roles.get(bob.id)).toBe('admin')
    expect(newGroup.roster.roles.get(carol.id)).toBe('member')
  })

  test("refuses an invite whose ledger entries exactly equal the committer's own log", async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-empty-enacted',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })

    const invite: Invite = {
      groupID: 'g-empty-enacted',
      inviterID: alice.id,
      recipientDID: bob.id,
      ledgerEntries: [...group.ledgerTokens],
    }

    await expect(
      commitInvite({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        keyPackage: bobBundle.publicPackage,
        invite,
      }),
    ).rejects.toThrow(/enacts no kumiai\.role entry for this group/)
  })

  test('the explicit recipient must match the standard invite role grant', async () => {
    const alice = await randomIdentity()
    const carol = await randomIdentity()
    const dave = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-grant-order',
    })
    const carolToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: 'g-grant-order',
        subject: carol.id,
        value: 'member',
      },
    })
    const daveToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: 'g-grant-order',
        subject: dave.id,
        value: 'member',
      },
    })
    const invite: Invite = {
      groupID: 'g-grant-order',
      inviterID: alice.id,
      recipientDID: carol.id,
      ledgerEntries: [...group.ledgerTokens, carolToken, daveToken],
    }
    const daveBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: dave,
      capabilities: controlCapabilities(),
    })

    await expect(
      commitInvite({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        keyPackage: daveBundle.publicPackage,
        invite,
      }),
    ).rejects.toMatchObject({
      name: 'InviteRecipientMismatchError',
      expectedDID: carol.id,
      actualDID: dave.id,
    })
    const { newGroup } = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: daveBundle.publicPackage,
      invite: {
        ...invite,
        recipientDID: dave.id,
      },
    })

    expect(newGroup.roster.roles.get(normalizeDID(dave.id))).toBe('member')
    expect(newGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
  })

  test('refuses a key package whose credential is not a basic credential', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-x509',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })

    const x509Package: KeyPackage = {
      ...engineKeyPackage(bobBundle.publicPackage),
      leafNode: {
        ...engineKeyPackage(bobBundle.publicPackage).leafNode,
        credential: { credentialType: defaultCredentialTypes.x509, certificates: [] },
      },
    }

    await expect(
      commitInvite({
        identity: identityForGroup(group),
        now: Date.now,
        group,
        keyPackage: publicPackageBytes(x509Package),
        invite,
      }),
    ).rejects.toThrow(/non-basic credential, which names no DID to bind/)
  })
})

describe('commitInvite normalizes both DIDs before comparing', () => {
  test('a did:peer:4 recipient invited by long form still commits', async () => {
    const alice = await createFixtureIdentity({})
    const bob = await createFixtureIdentity({})

    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g-peer4-longform',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: controlCapabilities(),
    })

    expect(bob.longForm).not.toBe(bob.id)
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: bob.longForm,
      permission: 'member',
    })

    const { welcomeMessage, newGroup } = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    expect(bobGroup.groupID).toBe('g-peer4-longform')
    expect(newGroup.roster.roles.get(normalizeDID(bob.longForm))).toBe('member')
  })
})

test('commitInvite refuses an empty recipient credential ID', async () => {
  const identity = await randomIdentity()
  const recipient = await randomIdentity()
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity,
    groupID: 'empty-recipient',
  })
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: recipient.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: recipient,
  })
  const altered = engineKeyPackage(bundle.publicPackage)
  altered.leafNode.credential = {
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(JSON.stringify({ id: '' })),
  }
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(altered),
      invite,
    }),
  ).rejects.toThrow('recipient credential names no DID')
})
