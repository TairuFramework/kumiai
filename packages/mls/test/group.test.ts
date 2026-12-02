import { createIdentity, normalizeDID, randomIdentity } from '@kokuin/token'
import {
  createCommit,
  createProposal,
  createUpdateProposal,
  decode,
  defaultProposalTypes,
  encode,
  type GroupContextExtension,
  joinGroupExternal as mlsJoinGroupExternal,
  mlsMessageDecoder,
  mlsMessageEncoder,
  type NodeLeaf,
  nodeTypes,
  wireformats,
} from 'ts-mls'
import { describe, expect, it, test, vi } from 'vitest'

import {
  GROUP_ANCHOR_EXTENSION_TYPE,
  LEDGER_HEAD_EXTENSION_TYPE,
  readGroupAnchor,
  readGroupAnchorExtension,
} from '../src/anchor.js'
import { parseMLSCredentialIdentity } from '../src/credential.js'
import { encodeControlEnvelope } from '../src/envelope.js'
import {
  CommitRejectedError,
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  InviteRecipientMismatchError,
  joinGroupExternal,
  processWelcome,
  readMessageEpoch,
  removeMember,
  restoreGroup,
} from '../src/group.js'
import {
  buildLedgerHeadExtension,
  computeHead,
  extendHead,
  LedgerIncompleteError,
  readLedgerHead,
} from '../src/head.js'
import { ledgerEntryDigest, signLedgerEntry, type VerifiedLedgerEntry } from '../src/ledger.js'
import { MissingLedgerEntriesError } from '../src/policy.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import type { GroupOptions, Invite } from '../src/types.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'

const consumedCapture = vi.hoisted(() => ({ last: null as Array<Uint8Array> | null }))
vi.mock('ts-mls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ts-mls')>()
  return {
    ...actual,
    createApplicationMessage: async (
      ...args: Parameters<typeof actual.createApplicationMessage>
    ) => {
      const result = await actual.createApplicationMessage(...args)
      consumedCapture.last = result.consumed
      return result
    },
  }
})

/** Serve an invite's signed ledger tokens to a receiver's resolver. */
function publishInvite(tokens: Map<string, string>, invite: Invite): void {
  for (const token of invite.ledgerEntries) {
    tokens.set(ledgerEntryDigest(token), token)
  }
}

/** The invite's role entry naming the invitee: the group's ledger with that entry appended. */
function roleToken(invite: Invite): string {
  const token = invite.ledgerEntries.at(-1)
  if (token == null) throw new Error('expected the invite to carry a role entry')
  return token
}

describe('GroupHandle lifecycle', () => {
  test('creates a group with single member', async () => {
    const alice = randomIdentity()
    const { group, credential } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'test-group-1',
    })

    expect(group.groupID).toBe('test-group-1')
    expect(group.epoch).toBe(0n)
    expect(group.memberCount).toBe(1)
    expect(credential.id).toBe(alice.id)
    expect(credential.groupID).toBe('test-group-1')
  })

  test('invites and adds a member', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'invite-group',
    })

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    expect(invite.groupID).toBe('invite-group')
    expect(invite.inviterID).toBe(alice.id)

    const bobKeyBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup: updatedAliceGroup } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })

    expect(updatedAliceGroup.epoch).toBe(1n)
    expect(updatedAliceGroup.memberCount).toBe(2)
    expect(welcomeMessage).toBeDefined()

    const { group: bobGroup, credential: bobCred } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
      ratchetTree: updatedAliceGroup.state.ratchetTree,
    })

    expect(bobGroup.epoch).toBe(1n)
    expect(bobGroup.memberCount).toBe(2)
    expect(bobCred.id).toBe(bob.id)
  })

  test('encrypts and decrypts messages between members', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'msg-group',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKeyBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup: updatedAliceGroup } = await commitInvite({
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
      ratchetTree: updatedAliceGroup.state.ratchetTree,
    })

    // Alice sends to Bob
    const message = await updatedAliceGroup.encrypt({
      plaintext: new TextEncoder().encode('hello bob'),
    })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hello bob')

    // Bob sends to Alice
    const replyMsg = await bobGroup.encrypt({ plaintext: new TextEncoder().encode('hello alice') })
    const decryptedReply = await updatedAliceGroup.processMessage({ message: replyMsg })
    expect(new TextDecoder().decode(decryptedReply as Uint8Array)).toBe('hello alice')
  })

  test('removes a member with forward secrecy', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'remove-group',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKeyBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup: groupWithBob } = await commitInvite({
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
      ratchetTree: groupWithBob.state.ratchetTree,
    })

    const { newGroup: groupAfterRemoval } = await removeMember({
      group: groupWithBob,
      leafIndex: 1,
    })
    expect(groupAfterRemoval.epoch).toBe(2n)
    expect(groupAfterRemoval.memberCount).toBe(1)

    const secretMsg = await groupAfterRemoval.encrypt({
      plaintext: new TextEncoder().encode('secret'),
    })
    await expect(bobGroup.processMessage({ message: secretMsg })).rejects.toThrow()
  })

  test('add device (self-invite)', async () => {
    const alice = randomIdentity()
    const aliceDevice2 = randomIdentity()

    const { group } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'alice-devices',
    })
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: aliceDevice2.id,
      permission: 'admin',
    })
    const device2KeyBundle = await createKeyPackageBundle({ now: Date.now, identity: aliceDevice2 })
    const { welcomeMessage, newGroup: updatedGroup } = await commitInvite({
      now: Date.now,
      group,
      keyPackage: device2KeyBundle.publicPackage,
      invite,
    })

    const { group: device2Group } = await processWelcome({
      identity: aliceDevice2,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: device2KeyBundle,
      ratchetTree: updatedGroup.state.ratchetTree,
    })

    const message = await updatedGroup.encrypt({ plaintext: new TextEncoder().encode('sync data') })
    const data = await device2Group.processMessage({ message })
    expect(new TextDecoder().decode(data as Uint8Array)).toBe('sync data')
  })

  test('three-member group with fan-out', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: '3-member',
    })

    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage: bobWelcome, newGroup: groupWithBob } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
      ratchetTree: groupWithBob.state.ratchetTree,
    })

    const { invite: charlieInvite } = await createInvite({
      group: groupWithBob,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const { welcomeMessage: charlieWelcome, newGroup: groupWith3 } = await commitInvite({
      now: Date.now,
      group: groupWithBob,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    const { group: charlieGroup } = await processWelcome({
      identity: charlie,
      invite: charlieInvite,
      welcome: charlieWelcome,
      keyPackageBundle: charlieKP,
      ratchetTree: groupWith3.state.ratchetTree,
    })

    expect(groupWith3.memberCount).toBe(3)
    expect(charlieGroup.memberCount).toBe(3)
    expect(groupWith3.epoch).toBe(2n)

    const message = await groupWith3.encrypt({
      plaintext: new TextEncoder().encode('hello everyone'),
    })
    const decrypted = await charlieGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hello everyone')
  })

  test('multi-epoch message exchange', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'epoch-test',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup: epoch1Group } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
      ratchetTree: epoch1Group.state.ratchetTree,
    })

    const msg1 = await epoch1Group.encrypt({ plaintext: new TextEncoder().encode('epoch-1-msg') })
    expect(
      new TextDecoder().decode((await bobGroup.processMessage({ message: msg1 })) as Uint8Array),
    ).toBe('epoch-1-msg')

    const charlie = randomIdentity()
    const { invite: charlieInvite } = await createInvite({
      group: epoch1Group,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const { newGroup: epoch2Group } = await commitInvite({
      now: Date.now,
      group: epoch1Group,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    expect(epoch2Group.epoch).toBe(2n)

    const msg2 = await epoch2Group.encrypt({ plaintext: new TextEncoder().encode('epoch-2-msg') })
    await expect(bobGroup.processMessage({ message: msg2 })).rejects.toThrow()
  })

  test('commitInvite returns wire bytes + epoch; receiver joins and processes via bytes', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'wire-add',
    })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const addBob = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })

    // Wire-ready bytes + epoch contract.
    expect(addBob.commitMessage).toBeInstanceOf(Uint8Array)
    expect(addBob.welcomeMessage).toBeInstanceOf(Uint8Array)
    expect(addBob.epoch).toBe(addBob.newGroup.epoch)
    expect(addBob.epoch).toBe(1n)

    // Bytes decode back to framed MLSMessages of the expected wireformat.
    const decodedCommit = decode(mlsMessageDecoder, addBob.commitMessage)
    expect(decodedCommit?.wireformat).toBe(wireformats.mls_private_message)
    const decodedWelcome = decode(mlsMessageDecoder, addBob.welcomeMessage)
    expect(decodedWelcome?.wireformat).toBe(wireformats.mls_welcome)

    // Bob joins using welcome BYTES (processWelcome decode path).
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: addBob.welcomeMessage,
      keyPackageBundle: bobKP,
      ratchetTree: addBob.newGroup.state.ratchetTree,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    })
    expect(bobGroup.epoch).toBe(1n)

    // Alice adds Charlie; Bob applies the add commit as BYTES (processMessage decode path).
    const { invite: charlieInvite } = await createInvite({
      group: addBob.newGroup,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const addCharlie = await commitInvite({
      now: Date.now,
      group: addBob.newGroup,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    expect(addCharlie.commitMessage).toBeInstanceOf(Uint8Array)

    await bobGroup.processMessage({ message: addCharlie.commitMessage })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.findMemberLeafIndex(charlie.id)).toBeDefined()
  })

  test('removeMember returns commit bytes + epoch; receiver applies via bytes', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    // alice + bob + charlie group, with bob joined so he can receive the remove commit.
    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'wire-remove',
    })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const addBob = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: addBob.welcomeMessage,
      keyPackageBundle: bobKP,
      ratchetTree: addBob.newGroup.state.ratchetTree,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    })

    const { invite: charlieInvite } = await createInvite({
      group: addBob.newGroup,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const addCharlie = await commitInvite({
      now: Date.now,
      group: addBob.newGroup,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    await bobGroup.processMessage({ message: addCharlie.commitMessage })

    const charlieLeaf = addCharlie.newGroup.findMemberLeafIndex(charlie.id)
    expect(charlieLeaf).toBeDefined()
    const removeRes = await removeMember({
      group: addCharlie.newGroup,
      leafIndex: charlieLeaf as number,
    })

    expect(removeRes.commitMessage).toBeInstanceOf(Uint8Array)
    expect(removeRes.epoch).toBe(removeRes.newGroup.epoch)
    expect(removeRes.epoch).toBe(3n) // addBob (1) + addCharlie (2) + remove (3)
    const decoded = decode(mlsMessageDecoder, removeRes.commitMessage)
    expect(decoded?.wireformat).toBe(wireformats.mls_private_message)

    await bobGroup.processMessage({ message: removeRes.commitMessage })
    expect(bobGroup.epoch).toBe(3n)
    expect(bobGroup.findMemberLeafIndex(charlie.id)).toBeUndefined()
  })

  test('processWelcome rejects an invite whose role entry is signed by a non-admin', async () => {
    // The join is authorized by the ledger, not by who hands over the invite. A role
    // entry not issued by an admin is dead paper: it can never ride a real commit, so
    // it never enters the authenticated ledger head, and the roster fold drops it. An
    // invite carrying such an entry cannot reproduce the head the Welcome's GroupContext
    // commits to, so processWelcome refuses the join.
    const alice = randomIdentity()
    const bob = randomIdentity()
    const mallory = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'nonadmin-invite',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    // Mallory (never an admin) forges a role entry granting Bob membership and swaps
    // it in for the admin-signed entry the real invite carried.
    const forgedRole = await signLedgerEntry({
      identity: mallory,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: 'nonadmin-invite',
        subject: bob.id,
        value: 'member',
      },
    })
    const forgedInvite: Invite = {
      groupID: 'nonadmin-invite',
      inviterID: mallory.id,
      recipientDID: bob.id,
      ledgerEntries: [forgedRole],
    }

    // The forged invite carries only the forged role entry, so the head recomputed
    // from it can never reproduce the authenticated head the real commit installed
    // (which extends over the admin-signed entry) — this is the same fail-closed
    // path an incomplete or reordered ledger takes, not a distinct forgery check.
    await expect(
      processWelcome({
        identity: bob,
        invite: forgedInvite,
        welcome: welcomeMessage,
        keyPackageBundle: bobKP,
        ratchetTree: newGroup.state.ratchetTree,
      }),
    ).rejects.toThrow(LedgerIncompleteError)
  })

  test('readMessageEpoch reads the handshake epoch from commit bytes', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'peek-epoch',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const addBob = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    // A Commit is FRAMED at the sender's epoch BEFORE it advances the group
    // (RFC 9420 FramedContent.epoch). So the header epoch readMessageEpoch
    // returns is the pre-commit / sending epoch (== result.epoch - 1n) — which
    // is exactly the epoch a receiver must be at to process it, i.e. the value
    // to compare against handle.epoch for drop/buffer ordering. It is NOT the
    // post-commit newGroup.epoch carried in result.epoch.
    expect(addBob.epoch).toBe(1n)
    expect(readMessageEpoch(addBob.commitMessage)).toBe(0n)
    expect(readMessageEpoch(addBob.commitMessage)).toBe(addBob.epoch - 1n)

    const bobLeaf = addBob.newGroup.findMemberLeafIndex(bob.id)
    const removeRes = await removeMember({ group: addBob.newGroup, leafIndex: bobLeaf as number })
    expect(readMessageEpoch(removeRes.commitMessage)).toBe(removeRes.epoch - 1n)

    // Garbage / non-message bytes yield undefined, not a throw.
    expect(readMessageEpoch(new Uint8Array([0, 1, 2, 3]))).toBeUndefined()

    // Oversized input makes ts-mls decode throw (CodecError, >64M bytes); the
    // advisory helper must still return undefined, never throw — it pre-filters
    // bytes from an untrusted Delivery Service.
    expect(readMessageEpoch(new Uint8Array(64_000_001))).toBeUndefined()
  })

  test('processMessage rejects a stale commit (bytes form) on a receiver past that epoch', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'wire-stale',
    })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const addBob = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: addBob.welcomeMessage,
      keyPackageBundle: bobKP,
      ratchetTree: addBob.newGroup.state.ratchetTree,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    })

    // Alice produces an add commit advancing epoch 1->2 (the "stale" one Bob applies first).
    const { invite: charlieInvite } = await createInvite({
      group: addBob.newGroup,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const addCharlie = await commitInvite({
      now: Date.now,
      group: addBob.newGroup,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    // Bob applies it, advancing to epoch 2.
    await bobGroup.processMessage({ message: addCharlie.commitMessage })
    expect(bobGroup.epoch).toBe(2n)

    // Re-applying the same epoch-1->2 commit bytes must be rejected (Bob is now at epoch 2).
    await expect(bobGroup.processMessage({ message: addCharlie.commitMessage })).rejects.toThrow()
  })
})

// Simulate JSON roundtrip effect: undefined array entries become null.
// In practice this happens when ratchet trees are transported as JSON between
describe('ratchet tree extension', () => {
  test('processWelcome joins without ratchetTree param (tree embedded in Welcome)', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'ext-join',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup: updatedAlice } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    // No ratchetTree param — tree comes from the Welcome message
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })

    expect(bobGroup.memberCount).toBe(2)

    const message = await updatedAlice.encrypt({
      plaintext: new TextEncoder().encode('no tree needed'),
    })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('no tree needed')
  })

  test('3-member join without ratchetTree param', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    const { group: g1 } = await createGroup({ now: Date.now, identity: alice, groupID: 'ext-3m' })

    const { invite: bobInvite } = await createInvite({
      group: g1,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage: bobWelcome, newGroup: g2 } = await commitInvite({
      now: Date.now,
      group: g1,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
    })

    const { invite: charlieInvite } = await createInvite({
      group: g2,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const { welcomeMessage: charlieWelcome, newGroup: g3 } = await commitInvite({
      now: Date.now,
      group: g2,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    const { group: charlieGroup } = await processWelcome({
      identity: charlie,
      invite: charlieInvite,
      welcome: charlieWelcome,
      keyPackageBundle: charlieKP,
    })

    expect(g3.memberCount).toBe(3)
    expect(charlieGroup.memberCount).toBe(3)

    const message = await g3.encrypt({ plaintext: new TextEncoder().encode('extension works') })
    const decrypted = await charlieGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('extension works')
  })
})

// Simulate JSON roundtrip effect: undefined array entries become null.
// In practice this happens when ratchet trees are transported as JSON between
// peers (e.g. Kubun's invite payloads use JSON.stringify with a custom replacer
// that handles Uint8Array/BigInt but not undefined array entries).
function nullifyTree(tree: ReadonlyArray<unknown>): Array<unknown> {
  return tree.map((entry) => (entry === undefined ? null : entry))
}

describe('JSON serialization null safety', () => {
  test('processWelcome joins and exchanges messages with nullified 2-member tree', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'null-2m',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup: updatedAlice } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
      ratchetTree: nullifyTree(updatedAlice.state.ratchetTree),
    })

    expect(bobGroup.memberCount).toBe(2)

    // Verify full participation — not just memberCount
    const message = await updatedAlice.encrypt({ plaintext: new TextEncoder().encode('hello bob') })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hello bob')
  })

  test('processWelcome joins 3-member group with nullified tree', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'null-3m',
    })

    // Add Bob normally
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage: bobWelcome, newGroup: groupWithBob } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
      ratchetTree: groupWithBob.state.ratchetTree,
    })

    // Add Charlie with nullified tree — tree has blank parent nodes
    const { invite: charlieInvite } = await createInvite({
      group: groupWithBob,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const { welcomeMessage: charlieWelcome, newGroup: groupWith3 } = await commitInvite({
      now: Date.now,
      group: groupWithBob,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    const nullified = nullifyTree(groupWith3.state.ratchetTree)
    // Verify the tree actually has null entries (blank parent nodes)
    expect(nullified.some((entry) => entry === null)).toBe(true)

    const { group: charlieGroup } = await processWelcome({
      identity: charlie,
      invite: charlieInvite,
      welcome: charlieWelcome,
      keyPackageBundle: charlieKP,
      ratchetTree: nullified,
    })

    expect(charlieGroup.memberCount).toBe(3)

    const message = await groupWith3.encrypt({ plaintext: new TextEncoder().encode('to charlie') })
    const decrypted = await charlieGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('to charlie')
  })

  test('processWelcome joins after member removal with nullified tree', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()
    const dave = randomIdentity()

    const { group: g1 } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'null-remove',
    })

    // Add Bob
    const { invite: bobInvite } = await createInvite({
      group: g1,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage: bobWelcome, newGroup: g2 } = await commitInvite({
      now: Date.now,
      group: g1,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
      ratchetTree: g2.state.ratchetTree,
    })

    // Add Charlie
    const { invite: charlieInvite } = await createInvite({
      group: g2,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const { newGroup: g3 } = await commitInvite({
      now: Date.now,
      group: g2,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    // Remove Bob — creates blank leaf node in tree
    const { newGroup: g4 } = await removeMember({ group: g3, leafIndex: 1 })
    expect(g4.memberCount).toBe(2)

    // Invite Dave — tree now has both blank leaf (from removal) and blank parents
    const { invite: daveInvite } = await createInvite({
      group: g4,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })
    const { welcomeMessage: daveWelcome, newGroup: g5 } = await commitInvite({
      now: Date.now,
      group: g4,
      keyPackage: daveKP.publicPackage,
      invite: daveInvite,
    })

    const nullified = nullifyTree(g5.state.ratchetTree)
    expect(nullified.some((entry) => entry === null)).toBe(true)

    const { group: daveGroup } = await processWelcome({
      identity: dave,
      invite: daveInvite,
      welcome: daveWelcome,
      keyPackageBundle: daveKP,
      ratchetTree: nullified,
    })

    expect(daveGroup.memberCount).toBe(3)

    const message = await g5.encrypt({ plaintext: new TextEncoder().encode('welcome dave') })
    const decrypted = await daveGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('welcome dave')
  })

  test('findMemberLeafIndex works with nullified tree entries', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'null-find',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup: updatedAlice } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
      ratchetTree: nullifyTree(updatedAlice.state.ratchetTree),
    })

    // findMemberLeafIndex should work on the joined group
    // (its internal tree was built by ts-mls from the sanitized input)
    expect(bobGroup.findMemberLeafIndex(bob.id)).toBe(1)
    expect(bobGroup.findMemberLeafIndex(alice.id)).toBe(0)
    expect(bobGroup.findMemberLeafIndex('did:key:unknown')).toBeUndefined()
  })
})

describe('GroupHandle.listMembers', () => {
  test('enumerates all members in ascending leaf-index order', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'list-members',
    })

    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { newGroup: groupWithBob } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })

    const { invite: charlieInvite } = await createInvite({
      group: groupWithBob,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const { newGroup: groupWith3 } = await commitInvite({
      now: Date.now,
      group: groupWithBob,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    const members = groupWith3.listMembers()
    expect(members).toHaveLength(3)
    expect(members.map((m) => m.leafIndex)).toEqual([0, 1, 2])
    const ids = members.map((m) => m.id)
    expect(ids).toContain(alice.id)
    expect(ids).toContain(bob.id)
    expect(ids).toContain(charlie.id)
    for (const member of members) {
      expect(groupWith3.findMemberLeafIndex(member.id)).toBe(member.leafIndex)
    }
  })

  test('reflects add and remove after processMessage on the receiver', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()

    // Alice creates, adds Bob. Bob joins via Welcome.
    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'diff-group',
    })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage: bobWelcome, newGroup: aliceWithBob } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
      ratchetTree: aliceWithBob.state.ratchetTree,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    })

    // --- ADD: Alice adds Charlie ONCE; Bob receives that same commit and diffs.
    // Alice and Bob must advance along the SAME commit chain, so the add commit
    // Bob processes is the one that produced Alice's aliceWith3 handle.
    const { invite: charlieInvite } = await createInvite({
      group: aliceWithBob,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle({ now: Date.now, identity: charlie })
    const { commitMessage: addCommit, newGroup: aliceWith3 } = await commitInvite({
      now: Date.now,
      group: aliceWithBob,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    const beforeAdd = new Set(bobGroup.listMembers().map((m) => m.id))
    await bobGroup.processMessage({ message: addCommit })
    const afterAdd = new Set(bobGroup.listMembers().map((m) => m.id))
    const added = [...afterAdd].filter((id) => !beforeAdd.has(id))
    expect(added).toEqual([charlie.id])

    // --- REMOVE: Alice removes Charlie from her epoch-2 handle (same chain Bob
    // is now on); Bob receives that commit and diffs.
    const charlieLeaf = aliceWith3.findMemberLeafIndex(charlie.id)
    expect(charlieLeaf).toBeDefined()
    const { commitMessage: removeCommit } = await removeMember({
      group: aliceWith3,
      leafIndex: charlieLeaf as number,
    })

    const beforeRemove = new Set(bobGroup.listMembers().map((m) => m.id))
    await bobGroup.processMessage({ message: removeCommit })
    const afterRemove = new Set(bobGroup.listMembers().map((m) => m.id))
    const removed = [...beforeRemove].filter((id) => !afterRemove.has(id))
    expect(removed).toEqual([charlie.id])
  })

  test('skips a leaf whose credential identity fails to parse', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'garbage-leaf',
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { newGroup: groupWithBob } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    expect(groupWithBob.listMembers()).toHaveLength(2)

    // Corrupt one leaf's credential identity to non-JSON bytes.
    const tree = groupWithBob.state.ratchetTree
    const leaf = tree.find((node) => node != null && node.nodeType === nodeTypes.leaf) as NodeLeaf
    const credential = leaf.leaf.credential
    if (!('identity' in credential)) throw new Error('expected a basic credential')
    credential.identity = new TextEncoder().encode('not-json-garbage')

    // Enumeration tolerates the bad leaf: it is skipped, not thrown.
    const members = groupWithBob.listMembers()
    expect(members).toHaveLength(1)
    expect(() => groupWithBob.listMembers()).not.toThrow()
  })
})

async function makePeer4(sigKeys = 1) {
  return await createIdentity({
    keys: Array.from({ length: sigKeys }, () => ({
      purpose: 'sig' as const,
      alg: 'EdDSA' as const,
    })),
    didMethod: 'peer:4',
  })
}

describe('peer4 MLS group end-to-end', () => {
  it('two peer4 members exchange application messages', async () => {
    const alice = await makePeer4()
    const bob = await makePeer4()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g-peer4-1',
    })

    const bobBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const commit = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: commit.welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    const plaintext = new TextEncoder().encode('hello bob')
    const message = await commit.newGroup.encrypt({ plaintext })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hello bob')
  })

  it('mixes peer4 admin with did:key member', async () => {
    const alice = await makePeer4()
    const bob = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'key',
    })
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g-mixed-1',
    })
    const bobBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const commit = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: commit.welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    const message = await commit.newGroup.encrypt({ plaintext: new TextEncoder().encode('hi') })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hi')
  })

  it('binds an MLS leaf for a peer4 identity with multiple sig keys', async () => {
    const alice = await makePeer4(2)
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g-multisig-1',
    })
    // group creation succeeds → auth service bound the primary sig key successfully.
    expect(aliceGroup.memberCount).toBe(1)
    expect(aliceGroup.findMemberLeafIndex(alice.id)).toBe(0)
  })

  it('removes a peer4 member and rejects subsequent traffic from them', async () => {
    const alice = await makePeer4()
    const bob = await makePeer4()
    const { group: aliceGroup0 } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g-remove-1',
    })
    const bobBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { invite } = await createInvite({
      group: aliceGroup0,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const addCommit = await commitInvite({
      now: Date.now,
      group: aliceGroup0,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    await processWelcome({
      identity: bob,
      invite,
      welcome: addCommit.welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    const bobLeaf = addCommit.newGroup.findMemberLeafIndex(bob.id)
    if (bobLeaf == null) throw new Error('bob leaf not found')
    const removeResult = await removeMember({ group: addCommit.newGroup, leafIndex: bobLeaf })
    expect(removeResult.newGroup.memberCount).toBe(1)
    expect(removeResult.newGroup.findMemberLeafIndex(bob.id)).toBeUndefined()
  })
})

/** The creator leaf's advertised GroupContext extension types. */
function creatorLeafExtensions(state: { ratchetTree: ReadonlyArray<unknown> }): Array<number> {
  const leaf = state.ratchetTree.find(
    (node) => node != null && (node as NodeLeaf).nodeType === nodeTypes.leaf,
  ) as NodeLeaf
  return leaf.leaf.capabilities.extensions
}

describe('GroupHandle control state', () => {
  test('createGroup seeds the roster, anchor, and ledger head from the genesis anchor', async () => {
    const alice = randomIdentity()
    const { group } = await createGroup({ now: Date.now, identity: alice, groupID: 'seeded' })

    expect([...group.roster.roles.entries()]).toEqual([[normalizeDID(alice.id), 'admin']])
    expect(group.anchor.creatorDID).toBe(alice.id)
    expect(readLedgerHead(group)).not.toBeNull()
    expect(readGroupAnchor(group)).not.toBeNull()

    const extensions = creatorLeafExtensions(group.state)
    expect(extensions).toContain(GROUP_ANCHOR_EXTENSION_TYPE)
    expect(extensions).toContain(LEDGER_HEAD_EXTENSION_TYPE)
  })

  test('applyLedgerEntries promotes a member and appends a repeated token', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const { group } = await createGroup({ now: Date.now, identity: alice, groupID: 'promote' })

    const token = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: group.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })

    await group.applyLedgerEntries([token])
    expect(group.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    // The log records the second enactment at its own position — the roster is
    // unchanged because re-applying the same claim is what it folds to, not because
    // the entry was skipped.
    await group.applyLedgerEntries([token])
    expect(group.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(group.roster.roles.size).toBe(2)
    expect(group.ledgerTokens).toEqual([token, token])
  })

  test('applyLedgerEntries drops cross-group and member-signed tokens without throwing', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const charlie = randomIdentity()
    const { group } = await createGroup({ now: Date.now, identity: alice, groupID: 'defensive' })

    // Signed for a different group — a replayed grant, dropped on the groupID guard.
    const crossGroup = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: 'some-other-group',
        subject: bob.id,
        value: 'admin',
      },
    })
    // Signed by a non-admin — authority fails against the seeded roster.
    const memberSigned = await signLedgerEntry({
      identity: bob,
      entry: {
        type: 'kumiai.role',
        groupID: group.groupID,
        subject: charlie.id,
        value: 'admin',
      },
    })

    const appended = await group.applyLedgerEntries([crossGroup, memberSigned])
    expect(appended).toHaveLength(1)
    expect([...group.roster.roles.entries()]).toEqual([[normalizeDID(alice.id), 'admin']])
  })

  test('a handle derived by commitInvite carries the ledger, so a promotion survives', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'derived-ledger',
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: aliceGroup.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const { newGroup: alicePromoted } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob],
    })
    expect(alicePromoted.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    const { invite } = await createInvite({
      group: alicePromoted,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const { newGroup } = await commitInvite({
      now: Date.now,
      group: alicePromoted,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    // The derived handle folds the parent's ledger, not the anchor alone.
    expect(newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
  })

  test('restoreGroup over an anchorless state fails closed', async () => {
    const alice = randomIdentity()
    const { group, credential } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'strip-anchor',
    })

    // Hand-strip the anchor extension from the restored state. Without a seed the
    // roster cannot be established, so construction must throw rather than install
    // a permissive policy.
    const stripped = {
      ...group.state,
      groupContext: {
        ...group.state.groupContext,
        extensions: group.state.groupContext.extensions.filter(
          (ext) => ext.extensionType !== GROUP_ANCHOR_EXTENSION_TYPE,
        ),
      },
    }

    await expect(restoreGroup({ state: stripped, credential })).rejects.toThrow(/anchor/)
  })

  test('restoreGroup rehydrates the roster from persisted ledger entries', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const { group, credential } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'rehydrate',
    })

    const token = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: group.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    await group.applyLedgerEntries([token])

    const restored = await restoreGroup({
      state: group.state,
      credential,
      ledgerEntries: [token],
    })

    expect(restored.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(restored.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
  })
})

/**
 * Build an Alice(admin) + Bob(member) group at epoch 1, both handles live on the
 * same commit chain. `bobOptions`/`aliceOptions` seed each side's GroupHandle so a
 * test can install a resolver, an onLedgerEntries sink, or a caller commitPolicy.
 */
async function twoMemberGroup(opts?: { aliceOptions?: GroupOptions; bobOptions?: GroupOptions }) {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const groupID = `enforce-${Math.random().toString(36).slice(2)}`
  const { group: aliceGroup0 } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID,
    ...opts?.aliceOptions,
  })
  const { invite } = await createInvite({
    group: aliceGroup0,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
  const { welcomeMessage, newGroup: aliceGroup } = await commitInvite({
    now: Date.now,
    group: aliceGroup0,
    keyPackage: bobKP.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bobKP,
    ratchetTree: aliceGroup.state.ratchetTree,
    options: opts?.bobOptions,
  })
  return { alice, bob, aliceGroup, bobGroup, groupID }
}

/** Build a PrivateMessage commit (path-only key rotation) carrying `authenticatedData`. */
async function pathCommitBytes(
  group: { context: unknown; state: unknown },
  authenticatedData?: Uint8Array,
): Promise<Uint8Array> {
  const result = await createCommit({
    context: group.context as Parameters<typeof createCommit>[0]['context'],
    state: group.state as Parameters<typeof createCommit>[0]['state'],
    extraProposals: [],
    ...(authenticatedData != null && { authenticatedData }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

/**
 * A commit enacting `tokens`: the envelope naming them plus the head move they imply.
 * Stands in for a client that skipped the write path's own fold — the receivers must
 * reject such a commit on the entries themselves, not on the committer's good behaviour.
 */
async function entryCommitBytes(group: GroupHandle, tokens: Array<string>): Promise<Uint8Array> {
  const entryIDs = tokens.map(ledgerEntryDigest)
  const current = readLedgerHead(group)
  if (current == null) throw new Error('expected the group to carry a ledger head')
  const head = buildLedgerHeadExtension(extendHead({ head: current.head, entryIDs }))
  const result = await createCommit({
    context: group.context,
    state: group.state,
    extraProposals: [
      {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: {
          extensions: group.state.groupContext.extensions.map(
            (ext: GroupContextExtension): GroupContextExtension =>
              ext.extensionType === LEDGER_HEAD_EXTENSION_TYPE ? head : ext,
          ),
        },
      },
    ],
    authenticatedData: encodeControlEnvelope({ v: 1, entries: entryIDs }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

/** A commit proposing an Add of `keyPackage`, optionally carrying an envelope. */
async function addCommitBytes(
  group: { context: unknown; state: unknown },
  keyPackage: unknown,
  authenticatedData?: Uint8Array,
): Promise<Uint8Array> {
  const result = await createCommit({
    context: group.context as Parameters<typeof createCommit>[0]['context'],
    state: group.state as Parameters<typeof createCommit>[0]['state'],
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: keyPackage as never },
      },
    ] as Parameters<typeof createCommit>[0]['extraProposals'],
    ...(authenticatedData != null && { authenticatedData }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

/** A commit carrying a group_context_extensions proposal, optionally with an envelope. */
async function gceCommitBytes(
  group: { context: unknown; state: unknown },
  extensions: Array<GroupContextExtension>,
  authenticatedData?: Uint8Array,
): Promise<Uint8Array> {
  const result = await createCommit({
    context: group.context as Parameters<typeof createCommit>[0]['context'],
    state: group.state as Parameters<typeof createCommit>[0]['state'],
    extraProposals: [
      {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: { extensions },
      },
    ] as Parameters<typeof createCommit>[0]['extraProposals'],
    ...(authenticatedData != null && { authenticatedData }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

/** A resolver backed by a mutable token map the test fills after signing. */
function mapResolver(tokens: Map<string, string>): GroupOptions['resolveLedgerEntries'] {
  return async (ids) => ids.map((id) => tokens.get(id)).filter((t): t is string => t != null)
}

/** The ordered entry ids a handle holds — the list its head must fold to. */
function ledgerIDs(group: { ledgerTokens: Array<string> }): Array<string> {
  return group.ledgerTokens.map(ledgerEntryDigest)
}

/** The head a handle's GroupContext authenticates. */
function head(group: Parameters<typeof readLedgerHead>[0]): Uint8Array {
  const value = readLedgerHead(group)
  if (value == null) throw new Error('expected the group to carry a ledger head')
  return value.head
}

describe('GroupHandle commit enforcement (default-on)', () => {
  test("rejects a non-admin member's privileged commit with no caller policy", async () => {
    const { bob, aliceGroup, bobGroup } = await twoMemberGroup()
    const carol = randomIdentity()

    // Bob (member) commits an Add of Carol. commitInvite refuses to build it for a
    // non-admin, so the raw commit stands in for a client that skipped that guard —
    // the receiving side must reject it on its own.
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const bobCommit = await addCommitBytes(bobGroup, carolKP.publicPackage)

    const epochBefore = aliceGroup.epoch
    const rosterBefore = [...aliceGroup.roster.roles.entries()]
    await expect(aliceGroup.processMessage({ message: bobCommit })).rejects.toThrow(
      CommitRejectedError,
    )
    expect(aliceGroup.epoch).toBe(epochBefore)
    expect([...aliceGroup.roster.roles.entries()]).toEqual(rosterBefore)
    // Bob is still a member — nothing was applied.
    expect(aliceGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test("accepts an admin's Add", async () => {
    const tokens = new Map<string, string>()
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    await bobGroup.processMessage({ message: addCarol.commitMessage })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.findMemberLeafIndex(carol.id)).toBeDefined()
  })

  test("rejects an admin's Add of a DID the roster never granted a role to, on receipt", async () => {
    const { aliceGroup, carolGroup } = await threeMemberGroup()
    const dave = randomIdentity()
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })

    // Alice is admin here, so this clears the admin gate the two `CommitRejectedError` tests
    // above (and below) stop at. Dave never appears in any roster entry, so this exercises the
    // roster-binding rule itself — through a real receiver applying a real received commit, not
    // a hand-fabricated proposal object.
    const bytes = await addCommitBytes(aliceGroup, daveKP.publicPackage)

    const epochBefore = carolGroup.epoch
    await expect(carolGroup.processMessage({ message: bytes })).rejects.toThrow(CommitRejectedError)
    expect(carolGroup.epoch).toBe(epochBefore)
    expect(carolGroup.findMemberLeafIndex(dave.id)).toBeUndefined()
  })

  test('a role entry updates the roster on accept; a non-role entry surfaces', async () => {
    const tokens = new Map<string, string>()
    const surfaced: Array<VerifiedLedgerEntry> = []
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: {
        resolveLedgerEntries: async (ids) =>
          ids.map((id) => tokens.get(id)).filter((t): t is string => t != null),
        onLedgerEntries: (entries) => {
          surfaced.push(...entries)
        },
      },
    })

    const roleToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const appToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'note',
        groupID,
        subject: bob.id,
        value: 'welcome',
      },
    })
    tokens.set(ledgerEntryDigest(roleToken), roleToken)
    tokens.set(ledgerEntryDigest(appToken), appToken)

    const { commitMessage } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [roleToken, appToken],
    })

    await bobGroup.processMessage({ message: commitMessage })

    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    // Only the non-role entry surfaces to the consumer.
    expect(surfaced.map((e) => e.entry.type)).toEqual(['note'])
    expect(surfaced.map((e) => e.entry.value)).toEqual(['welcome'])
  })

  test('MissingLedgerEntriesError names the entry, leaves epoch, then retries green', async () => {
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup()

    const roleToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const roleID = ledgerEntryDigest(roleToken)
    const { commitMessage } = await commitLedgerEntries({ group: aliceGroup, tokens: [roleToken] })

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: commitMessage })).rejects.toMatchObject({
      name: 'MissingLedgerEntriesError',
      ids: [roleID],
    })
    expect(bobGroup.epoch).toBe(epochBefore)

    // Supply the body and re-process the same commit — now accepted.
    await bobGroup.applyLedgerEntries([roleToken])
    await bobGroup.processMessage({ message: commitMessage })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
  })

  test('rejects an unknown envelope version', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup()

    const ad = new TextEncoder().encode(JSON.stringify({ v: 2 }))
    const bytes = await pathCommitBytes(aliceGroup, ad)

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: bytes })).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
  })

  test('rejects a commit carrying a member-signed ledger entry', async () => {
    // Bob (a member) signs a role entry: the signature verifies, but the issuer is
    // not an admin, so the envelope fold rejects and the commit is refused.
    const surfaced: Array<VerifiedLedgerEntry> = []
    const bobTokenBox: { token?: string } = {}
    const { bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: {
        resolveLedgerEntries: async () => (bobTokenBox.token != null ? [bobTokenBox.token] : []),
        onLedgerEntries: (entries) => {
          surfaced.push(...entries)
        },
      },
    })

    const bobToken = await signLedgerEntry({
      identity: bob,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    bobTokenBox.token = bobToken
    const bobID = ledgerEntryDigest(bobToken)

    const bytes = await pathCommitBytes(
      aliceGroup,
      encodeControlEnvelope({ v: 1, entries: [bobID] }),
    )

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: bytes })).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
    expect(surfaced).toEqual([])
  })

  test('rejects a commit carrying an entry signed for a different group', async () => {
    // Alice signs a role entry naming an entirely different groupID: the signature
    // verifies and Alice is a genuine admin (of the receiving group, too) — only the
    // entry's own groupID field is wrong. Built with entryCommitBytes so the commit
    // carries a proper group-context-extensions proposal moving the head by this
    // entry's id — a well-formed commit an admin could plausibly have authored,
    // structurally indistinguishable from a legitimate one. That means the ONLY
    // thing that can reject it is foldEnvelope's own cross-group check, run with
    // `this.groupID` for the RECEIVING group threaded in from #prepareCommitPipeline
    // — unlike a commit with no group-context-extensions proposal at all, which
    // defaultCommitPolicy's separate "must carry a GCE proposal to enact entries"
    // rule would reject regardless, masking a broken cross-group check. A wiring
    // regression that dropped or mis-threaded that argument (e.g. compared the
    // entry's own groupID against itself) would let this commit through and apply
    // Bob's forged promotion.
    const surfaced: Array<VerifiedLedgerEntry> = []
    const bobTokenBox: { token?: string } = {}
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: {
        resolveLedgerEntries: async () => (bobTokenBox.token != null ? [bobTokenBox.token] : []),
        onLedgerEntries: (entries) => {
          surfaced.push(...entries)
        },
      },
    })

    const crossGroupToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: `${groupID}-elsewhere`,
        subject: bob.id,
        value: 'admin',
      },
    })
    bobTokenBox.token = crossGroupToken

    const bytes = await entryCommitBytes(aliceGroup, [crossGroupToken])

    const epochBefore = bobGroup.epoch
    const rosterBefore = [...bobGroup.roster.roles.entries()]
    await expect(bobGroup.processMessage({ message: bytes })).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
    expect([...bobGroup.roster.roles.entries()]).toEqual(rosterBefore)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(surfaced).toEqual([])
  })

  test('application messages run no envelope work', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup({
      bobOptions: {
        // If the pre-pass ran on an application message it would call this resolver.
        resolveLedgerEntries: async () => {
          throw new Error('resolver must not run for application messages')
        },
      },
    })

    const message = await aliceGroup.encrypt({ plaintext: new TextEncoder().encode('hi') })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hi')
  })
})

describe('encrypt/decrypt AAD', () => {
  test('round-trips AAD and returns it on decrypt', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup()
    const aad = new TextEncoder().encode('topic-x')
    const sealed = await aliceGroup.encrypt({ plaintext: new TextEncoder().encode('hi'), aad })
    const opened = await bobGroup.decrypt({ message: sealed, expectedAAD: aad })
    expect(new TextDecoder().decode(opened.payload)).toBe('hi')
    expect(opened.aad).toEqual(aad)
  })

  test('decrypt throws on expectedAAD mismatch, distinct from not-my-epoch', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup()
    const sealed = await aliceGroup.encrypt({
      plaintext: new TextEncoder().encode('hi'),
      aad: new TextEncoder().encode('topic-a'),
    })
    await expect(
      bobGroup.decrypt({ message: sealed, expectedAAD: new TextEncoder().encode('topic-b') }),
    ).rejects.toThrow(/authenticated data|expected AAD/i)
  })

  test('pre-open compare preserves the ratchet: same ciphertext opens after a rejected wrong-AAD attempt', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup()
    const aad = new TextEncoder().encode('topic-x')
    const sealed = await aliceGroup.encrypt({ plaintext: new TextEncoder().encode('hi'), aad })
    await expect(
      bobGroup.decrypt({ message: sealed, expectedAAD: new TextEncoder().encode('wrong') }),
    ).rejects.toThrow()
    const opened = await bobGroup.decrypt({ message: sealed, expectedAAD: aad })
    expect(new TextDecoder().decode(opened.payload)).toBe('hi')
  })

  test('no-AAD default round-trips (empty AAD)', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup()
    const sealed = await aliceGroup.encrypt({ plaintext: new TextEncoder().encode('hi') })
    const opened = await bobGroup.decrypt({ message: sealed })
    expect(new TextDecoder().decode(opened.payload)).toBe('hi')
    expect(opened.aad).toEqual(new Uint8Array())
  })
})

describe('GroupHandle commit enforcement (caller policy override)', () => {
  test("a reject-all caller policy refuses an admin's valid commit", async () => {
    const tokens = new Map<string, string>()
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup({
      bobOptions: { commitPolicy: () => 'reject', resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: addCarol.commitMessage })).rejects.toThrow(
      CommitRejectedError,
    )
    expect(bobGroup.epoch).toBe(epochBefore)
  })

  test("an accept-all caller policy accepts a member's commit the default would reject", async () => {
    // Alice receives with an accept-all policy; Bob (member) commits the Add as a
    // raw commit, since commitInvite refuses to build one for a non-admin.
    const { aliceGroup, bobGroup } = await twoMemberGroup({
      aliceOptions: { commitPolicy: () => 'accept' },
    })
    const carol = randomIdentity()

    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const bobCommit = await addCommitBytes(bobGroup, carolKP.publicPackage)

    await aliceGroup.processMessage({ message: bobCommit })
    expect(aliceGroup.epoch).toBe(2n)
    expect(aliceGroup.findMemberLeafIndex(carol.id)).toBeDefined()
  })

  test('MissingLedgerEntriesError still throws under an accept-all caller policy', async () => {
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { commitPolicy: () => 'accept' },
    })
    void bob

    const roleToken = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const roleID = ledgerEntryDigest(roleToken)
    const bytes = await pathCommitBytes(
      aliceGroup,
      encodeControlEnvelope({ v: 1, entries: [roleID] }),
    )

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: bytes })).rejects.toThrow(
      MissingLedgerEntriesError,
    )
    expect(bobGroup.epoch).toBe(epochBefore)
  })
})

describe('GroupHandle authority is state-so-far, not post-commit', () => {
  test('a member cannot self-bootstrap: a self-signed promotion in its own commit is rejected', async () => {
    const tokens = new Map<string, string>()
    const { bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      aliceOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })

    // Bob signs his own promotion to admin and rides it in his own commit. The
    // entry resolves — so the rejection is the fold's authority rule, not a
    // missing body: the issuer is judged against the state so far, where Bob is
    // not an admin, so the whole commit is rejected. Bob cannot lift himself.
    const selfPromote = await signLedgerEntry({
      identity: bob,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(selfPromote), selfPromote)
    const bytes = await pathCommitBytes(
      bobGroup,
      encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(selfPromote)] }),
    )

    const epochBefore = aliceGroup.epoch
    await expect(aliceGroup.processMessage({ message: bytes })).rejects.toThrow(CommitRejectedError)
    expect(aliceGroup.epoch).toBe(epochBefore)
    expect(aliceGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('a valid promotion cannot authorize the same committer in the same commit', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      aliceOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })

    // Alice (admin) validly promotes Bob, but the promotion rides a commit Bob
    // himself authors to Add Carol. The entry folds (Alice is admin), so the
    // candidate roster makes Bob admin — but the Add's sender authority is judged
    // against the base roster, where Bob is still a member, so it is rejected.
    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)

    const carol = randomIdentity()
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const bobAddCommit = await addCommitBytes(
      bobGroup,
      carolKP.publicPackage,
      encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    )

    const epochBefore = aliceGroup.epoch
    await expect(aliceGroup.processMessage({ message: bobAddCommit })).rejects.toThrow(
      CommitRejectedError,
    )
    expect(aliceGroup.epoch).toBe(epochBefore)
    // The rejected commit applied nothing: Bob is still a member, Carol was not added.
    expect(aliceGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('the control: an admin committing the same Add and promotion is accepted', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)

    const carol = randomIdentity()
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    // Alice — an admin in the base roster — commits the Add carrying the promotion:
    // both entries ride the one commit, and the head advances by both.
    const withPromotion: Invite = {
      ...invite,
      ledgerEntries: [...invite.ledgerEntries.slice(0, -1), promoteBob, roleToken(invite)],
    }
    publishInvite(tokens, withPromotion)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite: withPromotion,
    })

    await bobGroup.processMessage({ message: addCarol.commitMessage })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(bobGroup.listMembers().some((m) => normalizeDID(m.id) === normalizeDID(carol.id))).toBe(
      true,
    )
  })
})

describe('an invite seeds the roster', () => {
  test("the inviter's handle holds the invitee's role after commitInvite", async () => {
    const { bob, aliceGroup } = await twoMemberGroup()

    expect(aliceGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test("the joiner's handle holds its own role and the creator's", async () => {
    const { alice, bob, bobGroup } = await twoMemberGroup()

    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(bobGroup.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
  })

  test('an existing receiver folds the new member in from the commit envelope', async () => {
    const tokens = new Map<string, string>()
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    // The commit carries the entry id; Bob resolves the body out of band and folds it.
    const outcome = await bobGroup.processMessage({ message: addCarol.commitMessage })
    expect(outcome).toBeNull()
    expect(bobGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
    expect(addCarol.newGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
  })

  test('a receiver that cannot resolve the invitee role entry refuses the add commit', async () => {
    // The envelope carries ids, not bodies: a receiver with no resolver and no local
    // copy of the entry cannot fold the commit and stays at its pre-commit epoch.
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup()
    const carol = randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({ message: addCarol.commitMessage }),
    ).rejects.toMatchObject({
      name: 'MissingLedgerEntriesError',
      ids: [ledgerEntryDigest(roleToken(invite))],
    })
    expect(bobGroup.epoch).toBe(epochBefore)
    expect(bobGroup.roster.roles.get(normalizeDID(carol.id))).toBeUndefined()
  })

  test('a member cannot invite', async () => {
    const { bob, bobGroup } = await twoMemberGroup()
    const carol = randomIdentity()

    await expect(
      createInvite({
        group: bobGroup,
        identity: bob,
        recipientDID: carol.id,
        permission: 'member',
      }),
    ).rejects.toThrow(/admin/)
  })

  test('an invite naming someone else refuses the key package at commit time', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'wrong-invitee',
    })

    // The Add is Bob's, but the invite handed to him names Carol.
    const { invite: carolInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })

    // The refusal is the inviter's now: the leaf that would join is not the identity the
    // invite grants a role to, so the commit is never built.
    await expect(
      commitInvite({
        now: Date.now,
        group: aliceGroup,
        keyPackage: bobKP.publicPackage,
        invite: carolInvite,
      }),
    ).rejects.toThrow(InviteRecipientMismatchError)
  })

  test('a joiner refuses a Welcome whose invite names someone else', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'wrong-invite-at-joiner',
    })

    // Bob's own, honest invite — this is the leg commitInvite's guard permits.
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage, newGroup } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })

    // A second, unrelated invite that never named Bob. This is the joiner-side half of
    // the same invariant: it protects a joiner when the inviter is the malicious party,
    // handing them a genuine Welcome alongside an invite for someone else.
    const { invite: carolInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })

    await expect(
      processWelcome({
        identity: bob,
        invite: carolInvite,
        welcome: welcomeMessage,
        keyPackageBundle: bobKP,
        ratchetTree: newGroup.state.ratchetTree,
      }),
    ).rejects.toThrow(/invite recipient is not this identity/)
  })
})

/** A roster as a stable, comparable value. */
function rosterEntries(group: { roster: { roles: ReadonlyMap<string, string> } }) {
  return [...group.roster.roles.entries()].sort(([a], [b]) => a.localeCompare(b))
}

describe('an invite carries the group ledger', () => {
  test('a joiner agrees with the group about a role change that predates its invite', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'ledger-before-join',
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: aliceGroup.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const { newGroup: alicePromoted } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const { invite } = await createInvite({
      group: alicePromoted,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: alicePromoted,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      identity: carol,
      invite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
      ratchetTree: addCarol.newGroup.state.ratchetTree,
    })

    // The invite carries the whole ledger, so a role change made before the invite
    // still reaches the joiner: her roster cannot fork from the group's.
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
  })

  test('a joiner accepts a commit from an admin promoted before it joined', async () => {
    // The fork's consequence: a joiner that never learned of Bob's promotion sees
    // his commits as unauthorized and rejects every one of them, forever.
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = randomIdentity()
    const dave = randomIdentity()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })

    // Carol joins after the promotion.
    const { invite: carolInvite } = await createInvite({
      group: promotion.newGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, carolInvite)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: promotion.newGroup,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    const { group: carolGroup } = await processWelcome({
      identity: carol,
      invite: carolInvite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
      ratchetTree: addCarol.newGroup.state.ratchetTree,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    })
    await bobGroup.processMessage({ message: addCarol.commitMessage })

    // Bob — an admin the group agrees on — adds Dave, and Carol applies his commit.
    const { invite: daveInvite } = await createInvite({
      group: bobGroup,
      identity: bob,
      recipientDID: dave.id,
      permission: 'member',
    })
    publishInvite(tokens, daveInvite)
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })
    const addDave = await commitInvite({
      now: Date.now,
      group: bobGroup,
      keyPackage: daveKP.publicPackage,
      invite: daveInvite,
    })

    await carolGroup.processMessage({ message: addDave.commitMessage })
    expect(carolGroup.epoch).toBe(addDave.newGroup.epoch)
    expect(carolGroup.findMemberLeafIndex(dave.id)).toBeDefined()
    expect(rosterEntries(carolGroup)).toEqual(rosterEntries(addDave.newGroup))
  })

  test('three members converge on one roster after a promotion and two joins', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = randomIdentity()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })

    const { invite } = await createInvite({
      group: promotion.newGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: promotion.newGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      identity: carol,
      invite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
      ratchetTree: addCarol.newGroup.state.ratchetTree,
    })
    await bobGroup.processMessage({ message: addCarol.commitMessage })

    const expected = [
      [normalizeDID(alice.id), 'admin'],
      [normalizeDID(bob.id), 'admin'],
      [normalizeDID(carol.id), 'member'],
    ].sort(([a], [b]) => (a as string).localeCompare(b as string))
    expect(rosterEntries(addCarol.newGroup)).toEqual(expected)
    expect(rosterEntries(bobGroup)).toEqual(expected)
    expect(rosterEntries(carolGroup)).toEqual(expected)
  })

  test('ledgerTokens round-trips through restoreGroup', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'token-roundtrip',
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: aliceGroup.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const { newGroup: alicePromoted } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob],
    })
    const { invite } = await createInvite({
      group: alicePromoted,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const { newGroup } = await commitInvite({
      now: Date.now,
      group: alicePromoted,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    // The tokens are the ledger's whole persistent form: replaying them re-verifies
    // every entry and reproduces the roster, with no import path for the cache.
    const restored = await restoreGroup({
      state: newGroup.state,
      credential: newGroup.credential,
      ledgerEntries: newGroup.ledgerTokens,
    })

    expect(newGroup.ledgerTokens).toHaveLength(2)
    expect(restored.ledgerTokens).toEqual(newGroup.ledgerTokens)
    expect(rosterEntries(restored)).toEqual(rosterEntries(newGroup))
  })

  test('a member-signed entry smuggled into an invite is refused before it is committed', async () => {
    const { bob, aliceGroup, alice, groupID } = await twoMemberGroup()
    const carol = randomIdentity()
    const dave = randomIdentity()

    // Bob is only a member: his role entry verifies, but authority is rooted at the
    // anchor and grows only through admins-so-far, so no fold will ever apply it.
    const bobPromotesCarol = await signLedgerEntry({
      identity: bob,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: carol.id,
        value: 'admin',
      },
    })

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    const tampered: Invite = {
      ...invite,
      ledgerEntries: [...invite.ledgerEntries.slice(0, -1), bobPromotesCarol, roleToken(invite)],
    }

    // Alice is an honest admin, but the entries she would enact are not hers to vouch
    // for: she folds them as her receivers would and refuses to author a commit they
    // would reject. An entry the fold drops must never reach the head chain.
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })
    await expect(
      commitInvite({
        now: Date.now,
        group: aliceGroup,
        keyPackage: daveKP.publicPackage,
        invite: tampered,
      }),
    ).rejects.toThrow(/cannot enact ledger entry/)
    expect(aliceGroup.roster.roles.get(normalizeDID(carol.id))).toBeUndefined()
  })

  test('the ledger keeps its order across the wire: promote then demote folds to demoted', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'ordered-ledger',
    })

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: aliceGroup.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const demoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: aliceGroup.groupID,
        subject: bob.id,
        value: 'member',
      },
    })
    const { newGroup: aliceRotated } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob, demoteBob],
    })
    expect(aliceRotated.roster.roles.get(normalizeDID(bob.id))).toBe('member')

    const { invite } = await createInvite({
      group: aliceRotated,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    // Order survives the wire, so the joiner folds the pair the same way round.
    expect(invite.ledgerEntries.slice(0, 2)).toEqual([promoteBob, demoteBob])

    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const { welcomeMessage, newGroup } = await commitInvite({
      now: Date.now,
      group: aliceRotated,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      identity: carol,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: carolKP,
      ratchetTree: newGroup.state.ratchetTree,
    })

    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('an invite after an admin rotation is accepted by an up-to-date receiver', async () => {
    // The invite carries the whole history, but the commit envelope must name only the
    // entries this commit enacts. Replaying the history would re-judge each past entry
    // against the present roster, and a grant issued by a since-demoted admin would read
    // as coming from a non-admin — freezing every group that ever rotated its admins.
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const tokens = new Map<string, string>()
    const options: GroupOptions = { resolveLedgerEntries: mapResolver(tokens) }
    const publish = (list: Array<string>) => {
      for (const token of list) tokens.set(ledgerEntryDigest(token), token)
    }

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'rotation-group',
      ...options,
    })
    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: aliceGroup.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    publish([promoteBob])
    const { newGroup: alicePromoted } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const { invite: bobInvite } = await createInvite({
      group: alicePromoted,
      identity: alice,
      recipientDID: bob.id,
      permission: 'admin',
    })
    publish(bobInvite.ledgerEntries)
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const addBob = await commitInvite({
      now: Date.now,
      group: alicePromoted,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: addBob.welcomeMessage,
      keyPackageBundle: bobKP,
      ratchetTree: addBob.newGroup.state.ratchetTree,
      options,
    })

    // Bob, now an admin, demotes Alice. The demotion rides his commit, which Alice
    // applies — so she is an up-to-date receiver rather than a stale one, the case that
    // actually reproduces.
    const demoteAlice = await signLedgerEntry({
      identity: bob,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: bobGroup.groupID,
        subject: alice.id,
        value: 'member',
      },
    })
    publish([demoteAlice])
    const demotion = await commitLedgerEntries({ group: bobGroup, tokens: [demoteAlice] })
    await addBob.newGroup.processMessage({ message: demotion.commitMessage })
    expect(demotion.newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')
    expect(addBob.newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')

    // Bob — the sole admin — invites Carol. Alice must still accept his commit.
    const { invite: carolInvite } = await createInvite({
      group: demotion.newGroup,
      identity: bob,
      recipientDID: carol.id,
      permission: 'member',
    })
    publish(carolInvite.ledgerEntries)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: demotion.newGroup,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })

    await addBob.newGroup.processMessage({ message: addCarol.commitMessage })
    expect(addBob.newGroup.epoch).toBe(addCarol.newGroup.epoch)
    expect(addBob.newGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
    expect(addBob.newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')
  })
})

/**
 * Alice (admin) + Bob (member) + Carol (member), all three handles on the same commit
 * chain at epoch 2, every handle resolving entry bodies out of one shared store.
 */
async function threeMemberGroup() {
  const tokens = new Map<string, string>()
  const options: GroupOptions = { resolveLedgerEntries: mapResolver(tokens) }
  const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
    aliceOptions: options,
    bobOptions: options,
  })
  const carol = randomIdentity()
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: alice,
    recipientDID: carol.id,
    permission: 'member',
  })
  publishInvite(tokens, invite)
  const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
  const addCarol = await commitInvite({
    now: Date.now,
    group: aliceGroup,
    keyPackage: carolKP.publicPackage,
    invite,
  })
  const { group: carolGroup } = await processWelcome({
    identity: carol,
    invite,
    welcome: addCarol.welcomeMessage,
    keyPackageBundle: carolKP,
    ratchetTree: addCarol.newGroup.state.ratchetTree,
    options,
  })
  await bobGroup.processMessage({ message: addCarol.commitMessage })
  return {
    alice,
    bob,
    carol,
    aliceGroup: addCarol.newGroup,
    bobGroup,
    carolGroup,
    groupID,
    tokens,
  }
}

describe("a non-creator admin's invite authority follows the roster", () => {
  test('an invitee of a promoted admin joins through processWelcome and converges', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = randomIdentity()

    // Alice promotes Bob: he is now an admin the group agrees on, though not the creator.
    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })

    // Bob — not the creator — signs Carol's invite, and Carol joins through the Welcome
    // path. Authority to invite rests on Bob's admin role, not on who opened the group.
    const { invite } = await createInvite({
      group: bobGroup,
      identity: bob,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group: bobGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      identity: carol,
      invite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
      ratchetTree: addCarol.newGroup.state.ratchetTree,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    })

    // Carol's roster, folded from the ledger Bob's invite carried, agrees with the group.
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
    expect(rosterEntries(carolGroup)).toEqual(rosterEntries(addCarol.newGroup))
  })

  test('a demoted admin can no longer serve an invite', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = randomIdentity()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const demoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: bob.id,
        value: 'member',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    tokens.set(ledgerEntryDigest(demoteBob), demoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })
    const demotion = await commitLedgerEntries({ group: promotion.newGroup, tokens: [demoteBob] })
    await bobGroup.processMessage({ message: demotion.commitMessage })
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')

    // Authority is the current roster, not Bob's past admin-ness or his stored credential:
    // once demoted, his invite would sign a role entry every receiver's fold drops, so the
    // honest-client guard refuses it locally.
    await expect(
      createInvite({
        group: bobGroup,
        identity: bob,
        recipientDID: carol.id,
        permission: 'member',
      }),
    ).rejects.toThrow(/admin/)
  })
})

describe('every ledger entry rides a commit, and the head proves it', () => {
  test('an admin promotes through commitLedgerEntries; the head advances with it', async () => {
    const { alice, bob, aliceGroup, bobGroup, carolGroup, groupID, tokens } =
      await threeMemberGroup()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)

    const before = head(aliceGroup)
    const { commitMessage, newGroup } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({ message: commitMessage })
    await carolGroup.processMessage({ message: commitMessage })

    // Committer and receivers agree on the new role...
    expect(newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    // ...and the head moved, in lockstep, to the fold over the whole ledger.
    expect(head(newGroup)).not.toEqual(before)
    expect(head(bobGroup)).toEqual(head(newGroup))
    expect(head(carolGroup)).toEqual(head(newGroup))
    expect(head(newGroup)).toEqual(computeHead({ groupID, entryIDs: ledgerIDs(newGroup) }))
  })

  test('the head still matches after an entry commit and an invite', async () => {
    const { alice, bob, aliceGroup, bobGroup, groupID, tokens } = await threeMemberGroup()
    const dave = randomIdentity()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })

    const { invite } = await createInvite({
      group: promotion.newGroup,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })
    const addDave = await commitInvite({
      now: Date.now,
      group: promotion.newGroup,
      keyPackage: daveKP.publicPackage,
      invite,
    })
    const { group: daveGroup } = await processWelcome({
      identity: dave,
      invite,
      welcome: addDave.welcomeMessage,
      keyPackageBundle: daveKP,
      ratchetTree: addDave.newGroup.state.ratchetTree,
      options: { resolveLedgerEntries: mapResolver(tokens) },
    })
    await bobGroup.processMessage({ message: addDave.commitMessage })

    const expected = computeHead({ groupID, entryIDs: invite.ledgerEntries.map(ledgerEntryDigest) })
    expect(head(addDave.newGroup)).toEqual(expected)
    expect(head(bobGroup)).toEqual(expected)
    expect(head(daveGroup)).toEqual(expected)
    expect(ledgerIDs(daveGroup)).toEqual(ledgerIDs(addDave.newGroup))
  })

  test('a member cannot write a ledger entry', async () => {
    const { bob, bobGroup, groupID } = await twoMemberGroup()
    const carol = randomIdentity()

    const promoteCarol = await signLedgerEntry({
      identity: bob,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: carol.id,
        value: 'admin',
      },
    })
    await expect(commitLedgerEntries({ group: bobGroup, tokens: [promoteCarol] })).rejects.toThrow(
      /admin/,
    )
  })

  test('commitLedgerEntries refuses to author a commit that enacts nothing', async () => {
    const { aliceGroup } = await twoMemberGroup()

    await expect(commitLedgerEntries({ group: aliceGroup, tokens: [] })).rejects.toThrow(
      /no ledger entries/,
    )
  })

  test('an inviter that omits an entry is caught by the joiner', async () => {
    const { alice, bob, aliceGroup, groupID, tokens } = await threeMemberGroup()
    const dave = randomIdentity()

    // The entry the inviter would rather the joiner never folded: without it Dave reads
    // Bob as a plain member and refuses every commit Bob makes, forever.
    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const { newGroup: afterPromotion } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const { invite } = await createInvite({
      group: afterPromotion,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })
    const addDave = await commitInvite({
      now: Date.now,
      group: afterPromotion,
      keyPackage: daveKP.publicPackage,
      invite,
    })

    const truncated: Invite = {
      ...invite,
      ledgerEntries: invite.ledgerEntries.filter((token) => token !== promoteBob),
    }
    expect(truncated.ledgerEntries).toHaveLength(invite.ledgerEntries.length - 1)

    await expect(
      processWelcome({
        identity: dave,
        invite: truncated,
        welcome: addDave.welcomeMessage,
        keyPackageBundle: daveKP,
        ratchetTree: addDave.newGroup.state.ratchetTree,
      }),
    ).rejects.toThrow(LedgerIncompleteError)
  })

  test('an inviter that reorders the entries is caught by the joiner', async () => {
    const { alice, bob, aliceGroup, groupID, tokens } = await threeMemberGroup()
    const dave = randomIdentity()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const { newGroup: afterPromotion } = await commitLedgerEntries({
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const { invite } = await createInvite({
      group: afterPromotion,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })
    const addDave = await commitInvite({
      now: Date.now,
      group: afterPromotion,
      keyPackage: daveKP.publicPackage,
      invite,
    })

    // The same entries, one pair swapped: the head is order-sensitive, so it cannot
    // be reproduced from a list whose order was rewritten.
    const entries = [...invite.ledgerEntries]
    const [first, second] = [entries[0] as string, entries[1] as string]
    entries[0] = second
    entries[1] = first
    const reordered: Invite = { ...invite, ledgerEntries: entries }

    await expect(
      processWelcome({
        identity: dave,
        invite: reordered,
        welcome: addDave.welcomeMessage,
        keyPackageBundle: daveKP,
        ratchetTree: addDave.newGroup.state.ratchetTree,
      }),
    ).rejects.toThrow(LedgerIncompleteError)
  })

  test('a commit that enacts entries without moving the head is rejected', async () => {
    const { alice, bob, aliceGroup, bobGroup, groupID, tokens } = await threeMemberGroup()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)

    // The envelope names the entry, but no group_context_extensions proposal carries the
    // head forward — so the head would stop covering the ledger and an omission would
    // become undetectable. Forged directly: commitLedgerEntries never builds this.
    const forged = await pathCommitBytes(
      aliceGroup,
      encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    )

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: forged })).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('a commit that moves the head to a value the envelope does not account for is rejected', async () => {
    const { alice, bob, aliceGroup, bobGroup, groupID, tokens } = await threeMemberGroup()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)

    // The anchor is copied verbatim and the entry is legitimate, but the head is
    // extended by an id the envelope never names.
    const anchor = readGroupAnchorExtension(aliceGroup)
    if (anchor == null) throw new Error('expected the group to carry an anchor')
    const forged = await gceCommitBytes(
      aliceGroup,
      [
        anchor,
        buildLedgerHeadExtension(
          extendHead({ head: head(aliceGroup), entryIDs: ['not-in-the-envelope'] }),
        ),
      ],
      encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    )

    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: forged })).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('an admin can be removed when the demotion rides the same commit', async () => {
    const { alice, bob, aliceGroup, bobGroup, carolGroup, groupID, tokens } =
      await threeMemberGroup()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })
    await carolGroup.processMessage({ message: promotion.commitMessage })

    // Removal must demote: without the demotion entry the removal is refused by every
    // receiver, because the target is still admin in the roster the commit folds to.
    const bobLeaf = promotion.newGroup.findMemberLeafIndex(bob.id)
    expect(bobLeaf).toBeDefined()
    const bare = await removeMember({ group: promotion.newGroup, leafIndex: bobLeaf as number })
    const epochBefore = bobGroup.epoch
    await expect(bobGroup.processMessage({ message: bare.commitMessage })).rejects.toThrow(
      CommitRejectedError,
    )
    expect(bobGroup.epoch).toBe(epochBefore)

    // With the demotion riding the same commit, the removal goes through — even though
    // demoting Bob back to the role his invite granted him re-signs that very entry, so
    // the log carries the same content id twice. The later position is what counts.
    const demoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'member',
      },
    })
    tokens.set(ledgerEntryDigest(demoteBob), demoteBob)
    const removal = await removeMember({
      group: promotion.newGroup,
      leafIndex: bobLeaf as number,
      ledgerEntries: [demoteBob],
    })

    await carolGroup.processMessage({ message: removal.commitMessage })
    expect(carolGroup.epoch).toBe(removal.epoch)
    expect(carolGroup.findMemberLeafIndex(bob.id)).toBeUndefined()
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(removal.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(head(carolGroup)).toEqual(head(removal.newGroup))
    expect(head(removal.newGroup)).toEqual(
      computeHead({ groupID, entryIDs: ledgerIDs(removal.newGroup) }),
    )
  })
})

/**
 * Alice (admin) alone, having granted Bob `member`, promoted him, then demoted him back
 * — three commits, so her log carries the same content id at two positions.
 */
async function demotedThroughRepeat(groupID: string) {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const { group, credential } = await createGroup({ now: Date.now, identity: alice, groupID })
  const role = async (value: 'admin' | 'member') =>
    await signLedgerEntry({
      identity: alice,
      entry: { type: ROLE_ENTRY_TYPE, groupID, subject: bob.id, value },
    })

  const granted = await commitLedgerEntries({ group, tokens: [await role('member')] })
  const promoted = await commitLedgerEntries({
    group: granted.newGroup,
    tokens: [await role('admin')],
  })
  const demoted = await commitLedgerEntries({
    group: promoted.newGroup,
    tokens: [await role('member')],
  })
  return { alice, bob, credential, group: demoted.newGroup }
}

describe('the ledger is an ordered log, not a set of claims', () => {
  test('an admin can be demoted back to a role they previously held', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const { group } = await createGroup({ now: Date.now, identity: alice, groupID: 'redemotion' })

    const grantMember = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: bob.id,
        value: 'member',
      },
    })
    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    const demoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: bob.id,
        value: 'member',
      },
    })
    // Signing is deterministic, so the demotion is the byte-identical token the first
    // grant was: the same claim at a later position, which is the only way a demotion
    // back to a previously-held role can express itself.
    expect(demoteBob).toBe(grantMember)

    const granted = await commitLedgerEntries({ group, tokens: [grantMember] })
    expect(granted.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')

    const promoted = await commitLedgerEntries({ group: granted.newGroup, tokens: [promoteBob] })
    expect(promoted.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    const demoted = await commitLedgerEntries({ group: promoted.newGroup, tokens: [demoteBob] })
    expect(demoted.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')

    // The log holds the repeated claim at both positions, and the head chains both.
    expect(demoted.newGroup.ledgerTokens).toEqual([grantMember, promoteBob, demoteBob])
    expect(head(demoted.newGroup)).toEqual(
      computeHead({ groupID: group.groupID, entryIDs: ledgerIDs(demoted.newGroup) }),
    )
  })

  test('every receiver folds the demotion the same way, and the head covers the repeat', async () => {
    const { alice, bob, aliceGroup, bobGroup, carolGroup, groupID, tokens } =
      await threeMemberGroup()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })
    await carolGroup.processMessage({ message: promotion.commitMessage })
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    // Demoting Bob back to `member` re-signs the very entry his invite carried, so this
    // commit enacts a content id every receiver already holds.
    const demoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'member',
      },
    })
    tokens.set(ledgerEntryDigest(demoteBob), demoteBob)
    const demotion = await commitLedgerEntries({ group: promotion.newGroup, tokens: [demoteBob] })
    await bobGroup.processMessage({ message: demotion.commitMessage })
    await carolGroup.processMessage({ message: demotion.commitMessage })

    for (const receiver of [demotion.newGroup, bobGroup, carolGroup]) {
      expect(receiver.roster.roles.get(normalizeDID(bob.id))).toBe('member')
      expect(receiver.epoch).toBe(demotion.epoch)
      expect(head(receiver)).toEqual(computeHead({ groupID, entryIDs: ledgerIDs(receiver) }))
    }

    // The log and the head chain agree on a list holding one id twice.
    const ids = ledgerIDs(demotion.newGroup)
    expect(ids.at(-1)).toBe(ids[0])
    expect(new Set(ids).size).toBe(ids.length - 1)
  })

  test('an admin who was demoted cannot have an older token of theirs enacted', async () => {
    const { alice, bob, aliceGroup, bobGroup, carolGroup, groupID, tokens } =
      await threeMemberGroup()
    const dave = randomIdentity()

    // Alice signs a promotion of Dave while she is still an admin, and never commits it.
    const alicePromotesDave = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: dave.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(alicePromotesDave), alicePromotesDave)

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })
    await carolGroup.processMessage({ message: promotion.commitMessage })

    const demoteAlice = await signLedgerEntry({
      identity: bob,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: alice.id,
        value: 'member',
      },
    })
    tokens.set(ledgerEntryDigest(demoteAlice), demoteAlice)
    const demotion = await commitLedgerEntries({ group: bobGroup, tokens: [demoteAlice] })
    await carolGroup.processMessage({ message: demotion.commitMessage })
    await promotion.newGroup.processMessage({ message: demotion.commitMessage })
    expect(carolGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')

    // Bob is a current admin, so he may enact entries — but every entry is judged by its
    // own issuer at its own position, and Alice is no longer an admin there. Her stale
    // token is dead, whoever carries it. The write path folds before it commits, so it
    // refuses to author a commit the group would reject rather than forking Bob off it.
    await expect(
      commitLedgerEntries({ group: demotion.newGroup, tokens: [alicePromotesDave] }),
    ).rejects.toThrow(/cannot enact ledger entry/)
    expect(demotion.newGroup.roster.roles.get(normalizeDID(dave.id))).toBeUndefined()

    // And a client that skipped that guard gets nowhere: the receivers fold the entry
    // themselves and reject the commit on its issuer, not on who carried it.
    const forged = await entryCommitBytes(demotion.newGroup, [alicePromotesDave])
    const epochBefore = carolGroup.epoch
    await expect(carolGroup.processMessage({ message: forged })).rejects.toThrow(
      CommitRejectedError,
    )
    expect(carolGroup.epoch).toBe(epochBefore)
    expect(carolGroup.roster.roles.get(normalizeDID(dave.id))).toBeUndefined()
  })

  test('a member cannot enact an admin-signed entry naming himself', async () => {
    const { alice, bob, bobGroup, carolGroup, groupID, tokens } = await threeMemberGroup()

    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)

    // Bob holds a genuine admin-signed promotion of himself. Enacting it means moving the
    // head, which takes a group-context-extensions proposal a member may not make — so
    // the best he can forge is a commit whose envelope names the entry and whose head
    // stands still, and that is exactly what the receivers refuse.
    const forged = await pathCommitBytes(
      bobGroup,
      encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    )

    const epochBefore = carolGroup.epoch
    await expect(carolGroup.processMessage({ message: forged })).rejects.toThrow(
      CommitRejectedError,
    )
    expect(carolGroup.epoch).toBe(epochBefore)
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('ledgerTokens round-trips a log with repeats through restoreGroup', async () => {
    const groupID = 'repeat-roundtrip'
    const { bob, credential, group } = await demotedThroughRepeat(groupID)

    const restored = await restoreGroup({
      state: group.state,
      credential,
      ledgerEntries: group.ledgerTokens,
    })

    expect(group.ledgerTokens).toHaveLength(3)
    expect(restored.ledgerTokens).toEqual(group.ledgerTokens)
    expect(rosterEntries(restored)).toEqual(rosterEntries(group))
    expect(restored.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(head(restored)).toEqual(computeHead({ groupID, entryIDs: ledgerIDs(restored) }))
  })

  test('an invite carries the repeats faithfully, and the joiner folds the same roster', async () => {
    const groupID = 'repeat-invite'
    const { alice, bob, group } = await demotedThroughRepeat(groupID)
    const carol = randomIdentity()

    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    expect(invite.ledgerEntries.slice(0, 3)).toEqual(group.ledgerTokens)

    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const addCarol = await commitInvite({
      now: Date.now,
      group,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    // The joiner recomputes the head over the invite's list; a repeat that did not
    // reproduce it would throw LedgerIncompleteError here.
    const { group: carolGroup } = await processWelcome({
      identity: carol,
      invite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
      ratchetTree: addCarol.newGroup.state.ratchetTree,
    })

    expect(carolGroup.ledgerTokens).toEqual(addCarol.newGroup.ledgerTokens)
    expect(rosterEntries(carolGroup)).toEqual(rosterEntries(addCarol.newGroup))
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(head(carolGroup)).toEqual(computeHead({ groupID, entryIDs: ledgerIDs(carolGroup) }))
  })
})

/** Decode framed GroupInfo bytes to the ts-mls GroupInfo the external-join API takes. */
function decodeGroupInfo(bytes: Uint8Array) {
  const message = decode(mlsMessageDecoder, bytes)
  if (message == null || message.wireformat !== wireformats.mls_group_info) {
    throw new Error('expected a framed MLSMessage(GroupInfo)')
  }
  return message.groupInfo
}

describe('GroupHandle external-join commit enforcement', () => {
  test('rejects a stranger external-joining with a leaked GroupInfo', async () => {
    // Alice + Bob are the whole roster. Mallory is in no roster and holds no leaf.
    const { aliceGroup } = await twoMemberGroup()
    const mallory = randomIdentity()

    // Mallory forges a plain external-join commit against a leaked GroupInfo: an
    // external_init that adds her own leaf, with no self-remove (she has no stale
    // leaf). This is the RFC join-via-external-commit flow a stranger would use.
    const { groupInfo } = await exportGroupInfo({ group: aliceGroup })
    const malloryKP = await createKeyPackageBundle({ now: Date.now, identity: mallory })
    const { commit } = await mlsJoinGroupExternal({
      context: aliceGroup.context,
      groupInfo: decodeGroupInfo(groupInfo),
      keyPackage: malloryKP.publicPackage,
      privateKeys: malloryKP.privatePackage,
      resync: false,
    })
    const commitBytes = encode(mlsMessageEncoder, commit)

    const epochBefore = aliceGroup.epoch
    const rosterBefore = [...aliceGroup.roster.roles.entries()]
    await expect(aliceGroup.processMessage({ message: commitBytes })).rejects.toThrow(
      CommitRejectedError,
    )
    // Nothing moved: no epoch advance, no new member, roster unchanged.
    expect(aliceGroup.epoch).toBe(epochBefore)
    expect(aliceGroup.findMemberLeafIndex(mallory.id)).toBeUndefined()
    expect([...aliceGroup.roster.roles.entries()]).toEqual(rosterBefore)
  })

  test('accepts a legitimate member resync and keeps them in the roster', async () => {
    // Alice (admin) creates the group; Bob joins through Welcome, then falls behind
    // and external-rejoins. The rejoin proves control of Bob's roster DID and removes
    // his stale leaf, so it is accepted and Bob stays in the roster.
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'resync-accept-group',
    })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { welcomeMessage: bobWelcome, newGroup: aliceAfterBob } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { credential: bobCred } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
      ratchetTree: aliceAfterBob.state.ratchetTree,
    })

    // Advance the epoch while Bob is offline: add Carol, then remove her.
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const { newGroup: aliceAfterCarol } = await commitInvite({
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    const carolLeaf = aliceAfterCarol.findMemberLeafIndex(carol.id)
    if (carolLeaf == null) throw new Error('expected Carol to hold a leaf')
    const { newGroup: aliceAdvanced } = await removeMember({
      group: aliceAfterCarol,
      leafIndex: carolLeaf,
    })

    // Bob external-rejoins and Alice processes the commit: accepted, Bob still present.
    const { groupInfo } = await exportGroupInfo({ group: aliceAdvanced })
    const { commitMessage, group: bobRejoined } = await joinGroupExternal({
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })

    const epochBefore = aliceAdvanced.epoch
    await aliceAdvanced.processMessage({ message: commitMessage })
    expect(aliceAdvanced.epoch).toBe(epochBefore + 1n)
    expect(aliceAdvanced.epoch).toBe(bobRejoined.epoch)
    expect(aliceAdvanced.findMemberLeafIndex(bob.id)).toBeDefined()
    expect(aliceAdvanced.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })
})

describe('a handle serializes its state mutations', () => {
  test('concurrent encrypts each get a distinct generation and all decrypt on the peer', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup()
    const enc = new TextEncoder()

    // Fired together, without awaiting between them: the pre-serialization code
    // lets both read the same #state and clobber one advance, reusing a
    // secret-tree generation so one ciphertext fails to decrypt on the peer.
    const [m1, m2] = await Promise.all([
      aliceGroup.encrypt({ plaintext: enc.encode('one') }),
      aliceGroup.encrypt({ plaintext: enc.encode('two') }),
    ])

    const d = new TextDecoder()
    const got = new Set<string>()
    for (const message of [m1, m2]) {
      got.add(d.decode((await bobGroup.processMessage({ message })) as Uint8Array))
    }
    expect(got).toEqual(new Set(['one', 'two']))
  })

  test('a processMessage racing an encrypt on the same handle serializes: the commit lands and the peer decrypts', async () => {
    const { alice, bob, carol, groupID, aliceGroup, bobGroup, tokens } = await threeMemberGroup()
    const enc = new TextEncoder()
    const dec = new TextDecoder()

    // Promote bob to admin and have both alice's and bob's own handles catch up,
    // so bob's local roster (what commitWithEntries checks against) actually
    // authorizes him to commit. Only then can bob hand alice real, independently
    // authored commit bytes to race against her own encrypt — the more realistic
    // interleaving of an incoming commit and a locally-authored application message.
    const promoteBob = await signLedgerEntry({
      identity: alice,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: bob.id,
        value: 'admin',
      },
    })
    tokens.set(ledgerEntryDigest(promoteBob), promoteBob)
    const promotion = await commitLedgerEntries({ group: aliceGroup, tokens: [promoteBob] })
    await bobGroup.processMessage({ message: promotion.commitMessage })

    // Bob (now admin) removes carol — a real commit alice has not seen yet.
    const carolLeaf = bobGroup.findMemberLeafIndex(carol.id)
    const removal = await removeMember({ group: bobGroup, leafIndex: carolLeaf as number })

    const epochBefore = promotion.newGroup.epoch

    // Fired together, without awaiting between them: without the mutex both read
    // the same pre-commit #state, so the encrypt either rides the stale epoch's
    // secret tree (undecryptable once the peer has advanced past the commit) or
    // clobbers the commit's state advance outright (carol never actually removed).
    const [, ciphertext] = await Promise.all([
      promotion.newGroup.processMessage({ message: removal.commitMessage }),
      promotion.newGroup.encrypt({ plaintext: enc.encode('after the race') }),
    ])

    // The commit applied on alice's handle: epoch advanced and carol is gone from
    // her roster.
    expect(promotion.newGroup.epoch).toBe(epochBefore + 1n)
    expect(promotion.newGroup.findMemberLeafIndex(carol.id)).toBeUndefined()
    // The ciphertext itself is framed at the post-commit epoch: proof the encrypt
    // actually ran after the commit applied to #state, not against a stale snapshot
    // read concurrently with it.
    expect(readMessageEpoch(ciphertext)).toBe(promotion.newGroup.epoch)

    // Bob's own post-removal handle is already at the matching epoch (he authored
    // the commit), so it decrypts alice's message only if her encrypt actually ran
    // at the post-commit epoch — the serialization the mutex guarantees.
    const plaintext = await removal.newGroup.processMessage({ message: ciphertext })
    expect(dec.decode(plaintext as Uint8Array)).toBe('after the race')
  })

  test('encrypt wipes the retired secrets it consumed', async () => {
    const { aliceGroup } = await twoMemberGroup()
    consumedCapture.last = null
    await aliceGroup.encrypt({ plaintext: new TextEncoder().encode('x') })
    const consumed = consumedCapture.last
    expect(consumed).not.toBeNull()
    // TS narrows `consumedCapture.last` to its pre-`encrypt` literal `null` here — it
    // cannot see the mutation the mocked createApplicationMessage makes through the
    // closure — so the cast needs the two-step `unknown` bridge TS's own error
    // message suggests, not a direct one.
    expect((consumed as unknown as Array<Uint8Array>).length).toBeGreaterThan(0)
    for (const buffer of consumed as unknown as Array<Uint8Array>) {
      expect(buffer.every((byte) => byte === 0)).toBe(true)
    }
  })
})

type AddProposal = Parameters<typeof createProposal>[0]['proposal']

/** A standalone by-reference `add` proposal authored against `state`. */
function addProposal(keyPackage: unknown): AddProposal {
  return {
    proposalType: defaultProposalTypes.add,
    add: { keyPackage },
  } as AddProposal
}

/** The single pending entry a fresh `createProposal` newState holds. */
function onlyPending(unappliedProposals: Record<string, unknown>): [string, unknown] {
  const entry = Object.entries(unappliedProposals)[0]
  if (entry == null) throw new Error('expected exactly one pending proposal')
  return entry
}

describe('standalone proposals are judged by the same commit policy', () => {
  it("rejects a non-admin member's standalone add on receipt and never stores it", async () => {
    const { bobGroup, aliceGroup } = await threeMemberGroup()
    const dave = randomIdentity()
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })
    const bobAdd = await createProposal({
      context: bobGroup.context,
      state: bobGroup.state,
      proposal: addProposal(daveKP.publicPackage),
    })
    const bobAddBytes = encode(mlsMessageEncoder, bobAdd.message)

    await expect(aliceGroup.processMessage({ message: bobAddBytes })).rejects.toThrow(
      CommitRejectedError,
    )
    // Rejection leaves nothing in the pending set: the griefer's proposal never lands.
    expect(Object.keys(aliceGroup.state.unappliedProposals)).toHaveLength(0)
  })

  it("rejects a non-admin member's standalone group_context_extensions on receipt", async () => {
    const { bobGroup, aliceGroup } = await threeMemberGroup()
    const gce = await createProposal({
      context: bobGroup.context,
      state: bobGroup.state,
      proposal: {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: { extensions: bobGroup.state.groupContext.extensions },
      } as AddProposal,
    })
    const gceBytes = encode(mlsMessageEncoder, gce.message)

    await expect(aliceGroup.processMessage({ message: gceBytes })).rejects.toThrow(
      CommitRejectedError,
    )
    expect(Object.keys(aliceGroup.state.unappliedProposals)).toHaveLength(0)
  })

  it("accepts a member's standalone update proposal", async () => {
    const { bobGroup, aliceGroup } = await threeMemberGroup()
    const update = await createUpdateProposal({
      context: bobGroup.context,
      state: bobGroup.state,
    })
    const updateBytes = encode(mlsMessageEncoder, update.message)

    // Any member may rotate their own leaf: the update is admissible, so processMessage
    // does not throw and the proposal is held pending.
    await expect(aliceGroup.processMessage({ message: updateBytes })).resolves.toBeNull()
    expect(Object.keys(aliceGroup.state.unappliedProposals).length).toBeGreaterThan(0)
  })
})

describe('the committer excludes pending proposals when authoring a commit', () => {
  it("drops a non-admin's pending proposal from an admin's eviction commit", async () => {
    const { bob, bobGroup, aliceGroup, carolGroup } = await threeMemberGroup()
    const dave = randomIdentity()
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })

    // A non-admin proposal that — on a peer without receipt enforcement, or one that
    // stored it before this fix — sits in the honest committer's pending set. Seed it
    // directly: with receipt enforcement in place an honest committer would never store it.
    const bobAdd = await createProposal({
      context: bobGroup.context,
      state: bobGroup.state,
      proposal: addProposal(daveKP.publicPackage),
    })
    const [ref, pws] = onlyPending(bobAdd.newState.unappliedProposals)
    aliceGroup.state.unappliedProposals[ref] =
      pws as (typeof aliceGroup.state.unappliedProposals)[string]
    expect(aliceGroup.state.unappliedProposals[ref]).toBeDefined()

    const bobLeaf = aliceGroup.findMemberLeafIndex(bob.id)
    if (bobLeaf == null) throw new Error('expected bob to be a member')
    const removal = await removeMember({ group: aliceGroup, leafIndex: bobLeaf })

    // Carol never held Bob's proposal. Had the eviction commit absorbed it, Carol could
    // not resolve the by-reference proposal and processMessage would throw. It does not:
    // the filter kept the griefer's proposal out of the commit.
    await carolGroup.processMessage({ message: removal.commitMessage })

    expect(removal.newGroup.findMemberLeafIndex(bob.id)).toBeUndefined()
    expect(carolGroup.findMemberLeafIndex(bob.id)).toBeUndefined()
    // Committer and receiver converge on the same epoch and membership.
    expect(carolGroup.epoch).toBe(removal.newGroup.epoch)
    expect(new Set(carolGroup.listMembers().map((member) => normalizeDID(member.id)))).toEqual(
      new Set(removal.newGroup.listMembers().map((member) => normalizeDID(member.id))),
    )
  })

  it("excludes an admin's pending proposal from an unrelated commit", async () => {
    const { alice, bob, aliceGroup, carolGroup, tokens } = await threeMemberGroup()
    const dave = randomIdentity()
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })

    // Dave's grant lands FIRST, in its own commit. The receive-side add rule binds an Add to
    // the roster the commit produces, so an Add absorbed by an unrelated commit — which enacts
    // no grant of its own — can only name a DID the roster already carries.
    const grantDave = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: aliceGroup.groupID,
        subject: dave.id,
        value: 'member',
      },
    })
    tokens.set(ledgerEntryDigest(grantDave), grantDave)
    const granted = await commitLedgerEntries({ group: aliceGroup, tokens: [grantDave] })
    await carolGroup.processMessage({ message: granted.commitMessage })
    const daveNorm = normalizeDID(dave.id)
    expect(granted.newGroup.roster.roles.get(daveNorm)).toBe('member')
    expect(carolGroup.roster.roles.get(daveNorm)).toBe('member')

    // An admin's standalone add, held pending by the committer and by the receiver that must
    // resolve the by-reference proposal the commit carries. Built from the post-grant handle:
    // a proposal frames at its handle's epoch.
    const aliceAdd = await createProposal({
      context: granted.newGroup.context,
      state: granted.newGroup.state,
      proposal: addProposal(daveKP.publicPackage),
    })
    const [ref, pws] = onlyPending(aliceAdd.newState.unappliedProposals)
    granted.newGroup.state.unappliedProposals[ref] =
      pws as (typeof granted.newGroup.state.unappliedProposals)[string]
    carolGroup.state.unappliedProposals[ref] =
      pws as (typeof carolGroup.state.unappliedProposals)[string]

    const bobLeaf = granted.newGroup.findMemberLeafIndex(bob.id)
    if (bobLeaf == null) throw new Error('expected bob to be a member')
    const removal = await removeMember({ group: granted.newGroup, leafIndex: bobLeaf })

    await carolGroup.processMessage({ message: removal.commitMessage })

    // The explicit Remove lands without admitting the pending Add.
    expect(removal.newGroup.listMembers().some((m) => normalizeDID(m.id) === daveNorm)).toBe(false)
    expect(carolGroup.listMembers().some((m) => normalizeDID(m.id) === daveNorm)).toBe(false)
    expect(carolGroup.findMemberLeafIndex(bob.id)).toBeUndefined()
    expect(carolGroup.epoch).toBe(removal.newGroup.epoch)
  })

  it("drops an admin's pending add of a DID the roster never granted", async () => {
    const { bob, aliceGroup, carolGroup } = await threeMemberGroup()
    const dave = randomIdentity()
    const daveKP = await createKeyPackageBundle({ now: Date.now, identity: dave })

    // No grant for Dave anywhere. Before the receive-side add rule this add rode the eviction
    // commit and Dave joined a group whose roster named him nothing; now the committer's own
    // filter drops it, so committer and receiver still converge — on a group without him.
    const aliceAdd = await createProposal({
      context: aliceGroup.context,
      state: aliceGroup.state,
      proposal: addProposal(daveKP.publicPackage),
    })
    const [ref, pws] = onlyPending(aliceAdd.newState.unappliedProposals)
    aliceGroup.state.unappliedProposals[ref] =
      pws as (typeof aliceGroup.state.unappliedProposals)[string]
    carolGroup.state.unappliedProposals[ref] =
      pws as (typeof carolGroup.state.unappliedProposals)[string]

    const bobLeaf = aliceGroup.findMemberLeafIndex(bob.id)
    if (bobLeaf == null) throw new Error('expected bob to be a member')
    const removal = await removeMember({ group: aliceGroup, leafIndex: bobLeaf })

    await carolGroup.processMessage({ message: removal.commitMessage })

    const daveNorm = normalizeDID(dave.id)
    expect(removal.newGroup.listMembers().some((m) => normalizeDID(m.id) === daveNorm)).toBe(false)
    expect(carolGroup.listMembers().some((m) => normalizeDID(m.id) === daveNorm)).toBe(false)
    expect(carolGroup.findMemberLeafIndex(bob.id)).toBeUndefined()
    expect(carolGroup.epoch).toBe(removal.newGroup.epoch)
  })
})

test('lifecycleGenesisPinsControllerAndCeilings', async () => {
  const leaf = await buildBoundLeaf()
  const identity = await createIdentity({
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(41) }],
    didMethod: 'key',
  })
  const controller = parseMLSCredentialIdentity(leaf.identity).controller
  if (controller == null) throw new Error('fixture has no controller binding')
  const { group } = await createGroup({
    now: Date.now,
    identity,
    groupID: 'lifecycle-genesis',
    controller,
    controllerLog: { chain: controller.prefix, events: [] },
  })
  const anchor = readGroupAnchor(group)
  if (anchor == null) throw new Error('group has no anchor')
  expect(anchor.controller).toBe(leaf.controllerID)
  expect(anchor.leafLifetime).toBe(86_400)
  expect(anchor.trustedGrantLifetime).toBe(2_592_000)
  expect(anchor.version).toBe(1)
  expect([...group.roster.roles]).toEqual([[leaf.controllerID, 'admin']])
  expect(group.listMembers()[0]?.controller).toBe(leaf.controllerID)
  const { group: maximum } = await createGroup({
    now: Date.now,
    identity,
    groupID: 'maximum-genesis',
    controller,
    controllerLog: { chain: controller.prefix, events: [] },
    leafLifetime: 604_800,
    trustedGrantLifetime: 31_536_000,
  })
  expect(readGroupAnchor(maximum)).toMatchObject({
    leafLifetime: 604_800,
    trustedGrantLifetime: 31_536_000,
  })
  const { group: standard } = await createGroup({
    now: Date.now,
    identity,
    groupID: 'standard-genesis',
  })
  expect([...standard.roster.roles]).toEqual([[identity.id, 'admin']])
  expect(readGroupAnchor(standard)?.controller).toBeUndefined()
  for (const [field, maximum] of [
    ['leafLifetime', 604_800],
    ['trustedGrantLifetime', 31_536_000],
  ] as const) {
    for (const value of [0, maximum + 1, Number.POSITIVE_INFINITY, Number.NaN, 1.5]) {
      await expect(
        createGroup({
          now: Date.now,
          identity,
          groupID: 'invalid-genesis',
          controller,
          controllerLog: { chain: controller.prefix, events: [] },
          [field]: value,
        }),
      ).rejects.toThrow()
    }
  }
  await expect(
    createGroup({
      now: Date.now,
      identity,
      groupID: 'short-genesis',
      controller,
      controllerLog: { chain: controller.prefix, events: [] },
      leafLifetime: 3599,
    }),
  ).rejects.toThrow()
})

test('lifecycle authentication uses anchored lifetimes after creation and restore', async () => {
  const timestamp = Math.floor(Date.now() / 1000)
  const identity = await createIdentity({
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(41) }],
    didMethod: 'key',
  })
  const leaf = await buildBoundLeaf()
  const controller = parseMLSCredentialIdentity(leaf.identity).controller
  if (controller == null) throw new Error('fixture has no controller binding')
  const created = await createGroup({
    now: Date.now,
    identity,
    groupID: 'anchored-auth',
    controller,
    controllerLog: { chain: controller.prefix, events: [] },
  })
  const restored = await restoreGroup({
    state: created.group.state,
    credential: created.credential,
  })
  const atLeafLimit = await buildBoundLeaf({
    capabilityOverrides: { iat: timestamp, exp: timestamp + 86_400 },
  })
  const aboveLeafLimit = await buildBoundLeaf({
    capabilityOverrides: { iat: timestamp, exp: timestamp + 86_401 },
  })
  const atTrustedLimit = await leafCapabilityFixture({
    parent: { iat: timestamp, nbf: timestamp, exp: timestamp + 2_592_000 },
    child: { iat: timestamp, nbf: timestamp, exp: timestamp + 3600 },
  })
  const aboveTrustedLimit = await leafCapabilityFixture({
    parent: { iat: timestamp, nbf: timestamp, exp: timestamp + 2_592_001 },
    child: { iat: timestamp, nbf: timestamp, exp: timestamp + 3600 },
  })
  for (const group of [created.group, restored]) {
    const service = group.context.authService
    await expect(
      service
        .validateCredentialBatch([
          [
            {
              credential: { credentialType: 1, identity: atLeafLimit.identity },
              signaturePublicKey: identity.publicKey,
            },
          ],
        ])
        .then(
          (result) => result.kind === 'ok',
          () => false,
        ),
    ).resolves.toBe(true)
    await expect(
      service
        .validateCredentialBatch([
          [
            {
              credential: { credentialType: 1, identity: aboveLeafLimit.identity },
              signaturePublicKey: identity.publicKey,
            },
          ],
        ])
        .then(
          (result) => result.kind === 'ok',
          () => false,
        ),
    ).resolves.toBe(false)
    await expect(
      service
        .validateCredentialBatch([
          [{ credential: atTrustedLimit.credential(), signaturePublicKey: identity.publicKey }],
        ])
        .then(
          (result) => result.kind === 'ok',
          () => false,
        ),
    ).resolves.toBe(true)
    await expect(
      service
        .validateCredentialBatch([
          [{ credential: aboveTrustedLimit.credential(), signaturePublicKey: identity.publicKey }],
        ])
        .then(
          (result) => result.kind === 'ok',
          () => false,
        ),
    ).resolves.toBe(false)
  }
})
