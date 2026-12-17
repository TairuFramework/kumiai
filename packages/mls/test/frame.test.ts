import { describe, expect, test } from 'vitest'

import { decryptFramed } from '../src/frame.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

const utf8 = new TextEncoder()

async function twoMemberGroup(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }

  const { group: created } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  publish(invite)
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  const added = await commitInvite({
    identity: identityForGroup(created),
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  return { alice, aliceGroup: added.newGroup, bobGroup }
}

describe('decryptFramed', () => {
  test('opens a peer frame and names its authenticated sender', async () => {
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup('frame-roundtrip')
    const aad = utf8.encode('topic-a')

    const message = await aliceGroup.encrypt({ plaintext: utf8.encode('hello'), aad })
    const opened = await decryptFramed(bobGroup, { message, expectedAAD: aad })

    expect(new TextDecoder().decode(opened.payload)).toBe('hello')
    expect(opened.senderDID).toBe(alice.id)
  })

  test('a wrong expectedAAD rejects without burning the frame', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('frame-aad')
    const aad = utf8.encode('topic-a')

    const first = await aliceGroup.encrypt({ plaintext: utf8.encode('one'), aad })
    await expect(
      decryptFramed(bobGroup, { message: first, expectedAAD: utf8.encode('topic-b') }),
    ).rejects.toThrow('does not match expected AAD')

    const reopened = await decryptFramed(bobGroup, { message: first, expectedAAD: aad })
    expect(new TextDecoder().decode(reopened.payload)).toBe('one')
    const second = await aliceGroup.encrypt({ plaintext: utf8.encode('two'), aad })
    const next = await decryptFramed(bobGroup, { message: second, expectedAAD: aad })
    expect(new TextDecoder().decode(next.payload)).toBe('two')
  })

  test('rejects a frame from another epoch', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('frame-epoch')

    const removed = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: 1,
    })
    const message = await removed.newGroup.encrypt({ plaintext: utf8.encode('epoch two') })

    await expect(decryptFramed(bobGroup, { message })).rejects.toThrow()
  })
})
