import { describe, expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  readMessageEpoch,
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
  return { alice, bob, aliceGroup: added.newGroup, bobGroup }
}

describe('GroupHandle.decrypt', () => {
  test('opens a peer application message and names its authenticated sender', async () => {
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup('app-message-roundtrip')

    const sealed = await aliceGroup.encrypt({ plaintext: utf8.encode('hello from alice') })
    const opened = await bobGroup.decrypt({ message: sealed })

    expect(new TextDecoder().decode(opened.payload)).toBe('hello from alice')
    expect(opened.senderDID).toBe(alice.id)
  })

  test('refuses a frame sealed at an epoch this handle does not hold', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('app-message-epoch')

    const sealedAtOne = await aliceGroup.encrypt({ plaintext: utf8.encode('epoch one') })
    expect(readMessageEpoch(sealedAtOne)).toBe(1n)

    const removed = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: 1,
    })
    expect(removed.newGroup.epoch).toBe(2n)
    const sealedAtTwo = await removed.newGroup.encrypt({ plaintext: utf8.encode('epoch two') })
    expect(readMessageEpoch(sealedAtTwo)).toBe(2n)

    expect(bobGroup.epoch).toBe(1n)
    await expect(bobGroup.decrypt({ message: sealedAtTwo })).rejects.toThrow()

    await expect(removed.newGroup.decrypt({ message: sealedAtOne })).rejects.toThrow()
  })

  test('refuses bytes that are not an application frame', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('app-message-not-app')
    const removed = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: 1,
    })
    await expect(bobGroup.decrypt({ message: removed.commitMessage })).rejects.toThrow(
      'not a PrivateMessage application frame',
    )
    await expect(bobGroup.decrypt({ message: new Uint8Array([1, 2, 3]) })).rejects.toThrow()
  })
})

describe('GroupHandle.decrypt against a retained log', () => {
  test('a stale handle can tell a frame it has not reached from one it can never open', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('app-message-log-walk')

    const atOne = await aliceGroup.encrypt({ plaintext: utf8.encode('one') })
    const removed = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: 1,
    })
    const atTwo = await removed.newGroup.encrypt({ plaintext: utf8.encode('two') })

    expect(bobGroup.epoch).toBe(1n)
    expect(readMessageEpoch(atOne)).toBe(1n)
    expect(readMessageEpoch(atTwo)).toBe(2n)
    await expect(bobGroup.decrypt({ message: atOne })).resolves.toMatchObject({})
    await expect(bobGroup.decrypt({ message: atTwo })).rejects.toThrow()
  })
})

export type _DecryptShape = ReturnType<GroupHandle['decrypt']>
