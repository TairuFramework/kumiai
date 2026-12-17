import { normalizeDID } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  processWelcomeOnce,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { GroupOptions, Invite } from '../src/types.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

function mapResolver(tokens: Map<string, string>): GroupOptions['resolveLedgerEntries'] {
  return async (ids) => ids.map((id) => tokens.get(id)).filter((t): t is string => t != null)
}

function publishInvite(tokens: Map<string, string>, invite: Invite): void {
  for (const token of invite.ledgerEntries) {
    tokens.set(ledgerEntryDigest(token), token)
  }
}

describe('a Welcome delivered a second time', () => {
  test('builds a second group state at the stale epoch: it neither throws nor no-ops', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const tokens = new Map<string, string>()

    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'welcome-redelivery',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const bobKeyBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { welcomeMessage, newGroup: groupWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })
    expect(bobGroup.epoch).toBe(1n)
    expect(bobGroup.memberCount).toBe(2)

    const { invite: carolInvite } = await createInvite({
      group: groupWithBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, carolInvite)
    const carolKP = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const { commitMessage: addCarol, newGroup: groupWithCarol } = await commitInvite({
      identity: identityForGroup(groupWithBob),
      now: Date.now,
      group: groupWithBob,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    await bobGroup.processMessage({ message: addCarol })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.memberCount).toBe(3)

    const { group: rejoined } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })

    expect(rejoined).not.toBe(bobGroup)
    expect(rejoined.epoch).toBe(1n)
    expect(rejoined.memberCount).toBe(2)
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.memberCount).toBe(3)

    expect([...rejoined.roster.roles.keys()].sort()).toEqual(
      [normalizeDID(alice.id), normalizeDID(bob.id)].sort(),
    )
    expect(bobGroup.roster.roles.has(normalizeDID(carol.id))).toBe(true)
    expect(rejoined.roster.roles.has(normalizeDID(carol.id))).toBe(false)

    expect(rejoined.groupID).toBe(bobGroup.groupID)

    const message = await groupWithCarol.encrypt({
      plaintext: new TextEncoder().encode('after the join'),
    })
    await expect(rejoined.processMessage({ message })).rejects.toThrow()
    const same = await groupWithCarol.encrypt({
      plaintext: new TextEncoder().encode('after the join'),
    })
    expect(
      new TextDecoder().decode((await bobGroup.processMessage({ message: same })) as Uint8Array),
    ).toBe('after the join')
  })

  test('the repeat is accepted even when the invitee is still at the joining epoch', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const tokens = new Map<string, string>()

    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'welcome-redelivery-same-epoch',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const bobKeyBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })

    const join = {
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    }
    const first = await processWelcome(join)
    const second = await processWelcome(join)

    expect(second.group).not.toBe(first.group)
    expect(second.group.groupID).toBe(first.group.groupID)
    expect(second.group.epoch).toBe(first.group.epoch)
    expect(second.group.memberCount).toBe(first.group.memberCount)
  })
})

describe('the safe join path', () => {
  test('a first join returns the handle; the repeat returns null and the live handle stands', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const tokens = new Map<string, string>()

    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'join-once',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const bobKeyBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { welcomeMessage, newGroup: groupWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })

    const join = {
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    }

    const first = await processWelcomeOnce({ ...join, joined: [] })
    expect(first).not.toBeNull()
    const bobGroup = first?.group
    if (bobGroup == null) throw new Error('expected a handle for a first join')
    expect(bobGroup.groupID).toBe('join-once')
    expect(bobGroup.epoch).toBe(1n)

    const { invite: carolInvite } = await createInvite({
      group: groupWithBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, carolInvite)
    const carolKP = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const { commitMessage: addCarol, newGroup: groupWithCarol } = await commitInvite({
      identity: identityForGroup(groupWithBob),
      now: Date.now,
      group: groupWithBob,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    await bobGroup.processMessage({ message: addCarol })
    expect(bobGroup.epoch).toBe(2n)

    const repeat = await processWelcomeOnce({ ...join, joined: [bobGroup.groupID] })
    expect(repeat).toBeNull()

    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.memberCount).toBe(3)
    expect(bobGroup.roster.roles.has(normalizeDID(carol.id))).toBe(true)
    const message = await groupWithCarol.encrypt({
      plaintext: new TextEncoder().encode('still here'),
    })
    expect(
      new TextDecoder().decode((await bobGroup.processMessage({ message })) as Uint8Array),
    ).toBe('still here')
  })

  test('a Welcome for a group the member does not hold still joins', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const tokens = new Map<string, string>()

    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'second-group',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const bobKeyBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })

    const result = await processWelcomeOnce({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
      options: { resolveLedgerEntries: mapResolver(tokens) },
      joined: ['some-other-group', 'a-third-group'],
    })

    expect(result).not.toBeNull()
    expect(result?.group.groupID).toBe('second-group')
    expect(result?.group.epoch).toBe(1n)
    expect(result?.group.memberCount).toBe(2)
  })
})
