import { normalizeDID, randomIdentity as randomWriteIdentity, signingKeysOf } from '@kokuin/token'
import {
  type ClientState,
  createCommit,
  createProposal,
  createUpdateProposal,
  decode,
  defaultProposalTypes,
  encode,
  type MlsContext,
  joinGroupExternal as mlsJoinGroupExternal,
  mlsMessageDecoder,
  mlsMessageEncoder,
  type NodeLeaf,
  nodeTypes,
  type Proposal,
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
import { toEngineExtensions } from '../src/engine/extensions.js'
import { encodeControlEnvelope } from '../src/envelope.js'
import { StandaloneProposalRefusedError } from '../src/errors.js'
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
} from '../src/group.js'
import {
  buildLedgerHeadExtension,
  computeHead,
  extendHead,
  LedgerIncompleteError,
  readLedgerHead,
} from '../src/head.js'
import type { KeyPackageBytes } from '../src/index.js'
import { ledgerEntryDigest, signLedgerEntry, type VerifiedLedgerEntry } from '../src/ledger.js'
import { MissingLedgerEntriesError } from '../src/policy.js'
import { ROLE_ENTRY_TYPE } from '../src/roster.js'
import type { GroupExtension, GroupOptions, Invite } from '../src/types.js'
import { acceptsCredential } from './fixtures/authentication.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureCarriedTokens, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity, identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  encodeEngine,
  engineCheckpoint,
  engineContext,
  engineKeyPackage,
  enginePrivatePackage,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'

const consumedCapture = vi.hoisted(() => ({
  last: null as Array<Uint8Array> | null,
  mismatch: false,
}))
vi.mock('ts-mls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ts-mls')>()
  return {
    ...actual,
    processMessage: async (...args: Parameters<typeof actual.processMessage>) => {
      const result = await actual.processMessage(...args)
      return consumedCapture.mismatch && result.kind === 'applicationMessage'
        ? { ...result, senderLeafIndex: result.senderLeafIndex + 1 }
        : result
    },
    createApplicationMessage: async (
      ...args: Parameters<typeof actual.createApplicationMessage>
    ) => {
      const result = await actual.createApplicationMessage(...args)
      consumedCapture.last = result.consumed
      return result
    },
  }
})

function publishInvite(tokens: Map<string, string>, invite: Invite): void {
  for (const token of invite.ledgerEntries) {
    tokens.set(ledgerEntryDigest(token), token)
  }
}

function roleToken(invite: Invite): string {
  const token = invite.ledgerEntries.at(-1)
  if (token == null) throw new Error('expected the invite to carry a role entry')
  return token
}

describe('GroupHandle lifecycle', () => {
  test('creates a group with single member', async () => {
    const alice = await randomIdentity()
    const { group, credential } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'test-group-1',
      }),
    )

    expect(group.groupID).toBe('test-group-1')
    expect(group.epoch).toBe(0n)
    expect(group.memberCount).toBe(1)
    expect(credential.id).toBe(alice.id)
    expect(credential.groupID).toBe('test-group-1')
  })

  test('invites and adds a member', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'invite-group',
      }),
    )

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    expect(invite.groupID).toBe('invite-group')
    expect(invite.inviterID).toBe(alice.id)

    const bobKeyBundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: bob }),
    )
    const { welcomeMessage, newGroup: updatedAliceGroup } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })

    expect(updatedAliceGroup.epoch).toBe(1n)
    expect(updatedAliceGroup.memberCount).toBe(2)
    expect(welcomeMessage).toBeDefined()

    const { group: bobGroup, credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
    })

    expect(bobGroup.epoch).toBe(1n)
    expect(bobGroup.memberCount).toBe(2)
    expect(bobCred.id).toBe(bob.id)
  })

  test('encrypts and decrypts messages between members', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'msg-group',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKeyBundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: bob }),
    )
    const { welcomeMessage, newGroup: updatedAliceGroup } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
    })

    const message = await updatedAliceGroup.encrypt({
      plaintext: new TextEncoder().encode('hello bob'),
    })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hello bob')

    const replyMsg = await bobGroup.encrypt({ plaintext: new TextEncoder().encode('hello alice') })
    const decryptedReply = await updatedAliceGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(replyMsg),
      message: replyMsg,
    })
    expect(new TextDecoder().decode(decryptedReply as Uint8Array)).toBe('hello alice')
  })

  test('removes a member with forward secrecy', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'remove-group',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKeyBundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: bob }),
    )
    const { welcomeMessage, newGroup: groupWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKeyBundle.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKeyBundle,
    })

    const { newGroup: groupAfterRemoval } = await removeMember({
      identity: identityForGroup(groupWithBob),
      group: groupWithBob,
      leafIndex: 1,
    })
    expect(groupAfterRemoval.epoch).toBe(2n)
    expect(groupAfterRemoval.memberCount).toBe(1)

    const secretMsg = await groupAfterRemoval.encrypt({
      plaintext: new TextEncoder().encode('secret'),
    })
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(secretMsg),
        message: secretMsg,
      }),
    ).rejects.toThrow()
  })

  test('add device (self-invite)', async () => {
    const alice = await randomIdentity()
    const aliceDevice2 = await randomIdentity()

    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'alice-devices',
      }),
    )
    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: aliceDevice2.id,
      permission: 'admin',
    })
    const device2KeyBundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: aliceDevice2 }),
    )
    const { welcomeMessage, newGroup: updatedGroup } = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: device2KeyBundle.publicPackage,
      invite,
    })

    const { group: device2Group } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: aliceDevice2,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: device2KeyBundle,
    })

    const message = await updatedGroup.encrypt({ plaintext: new TextEncoder().encode('sync data') })
    const data = await device2Group.processMessage({ message })
    expect(new TextDecoder().decode(data as Uint8Array)).toBe('sync data')
  })

  test('three-member group with fan-out', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: '3-member',
      }),
    )

    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: groupWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
    })

    const { invite: charlieInvite } = await createInvite({
      group: groupWithBob,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const { welcomeMessage: charlieWelcome, newGroup: groupWith3 } = await commitInvite({
      identity: identityForGroup(groupWithBob),
      now: Date.now,
      group: groupWithBob,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    const { group: charlieGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: charlie,
      invite: charlieInvite,
      welcome: charlieWelcome,
      keyPackageBundle: charlieKP,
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
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'epoch-test',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage, newGroup: epoch1Group } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })

    const msg1 = await epoch1Group.encrypt({ plaintext: new TextEncoder().encode('epoch-1-msg') })
    expect(
      new TextDecoder().decode(
        (await bobGroup.processMessage({
          resolveCarriedTokens: async () => fixtureCarriedTokens(msg1),
          message: msg1,
        })) as Uint8Array,
      ),
    ).toBe('epoch-1-msg')

    const charlie = await randomIdentity()
    const { invite: charlieInvite } = await createInvite({
      group: epoch1Group,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const { newGroup: epoch2Group } = await commitInvite({
      identity: identityForGroup(epoch1Group),
      now: Date.now,
      group: epoch1Group,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    expect(epoch2Group.epoch).toBe(2n)

    const msg2 = await epoch2Group.encrypt({ plaintext: new TextEncoder().encode('epoch-2-msg') })
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(msg2),
        message: msg2,
      }),
    ).rejects.toThrow()
  })

  test('commitInvite returns wire bytes + epoch; receiver joins and processes via bytes', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'wire-add',
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const addBob = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })

    expect(addBob.commitMessage).toBeInstanceOf(Uint8Array)
    expect(addBob.welcomeMessage).toBeInstanceOf(Uint8Array)
    expect(addBob.epoch).toBe(addBob.newGroup.epoch)
    expect(addBob.epoch).toBe(1n)

    const decodedCommit = decode(mlsMessageDecoder, addBob.commitMessage)
    expect(decodedCommit?.wireformat).toBe(wireformats.mls_private_message)
    const decodedWelcome = decode(mlsMessageDecoder, addBob.welcomeMessage)
    expect(decodedWelcome?.wireformat).toBe(wireformats.mls_welcome)

    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: addBob.welcomeMessage,
      keyPackageBundle: bobKP,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })
    expect(bobGroup.epoch).toBe(1n)

    const { invite: charlieInvite } = await createInvite({
      group: addBob.newGroup,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const addCharlie = await commitInvite({
      identity: identityForGroup(addBob.newGroup),
      now: Date.now,
      group: addBob.newGroup,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    expect(addCharlie.commitMessage).toBeInstanceOf(Uint8Array)

    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCharlie.carriedTokens,
      message: addCharlie.commitMessage,
    })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.findMemberLeafIndex(charlie.id)).toBeDefined()
  })

  test('removeMember returns commit bytes + epoch; receiver applies via bytes', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'wire-remove',
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const addBob = await commitInvite({
      identity: identityForGroup(aliceGroup),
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
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })

    const { invite: charlieInvite } = await createInvite({
      group: addBob.newGroup,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const addCharlie = await commitInvite({
      identity: identityForGroup(addBob.newGroup),
      now: Date.now,
      group: addBob.newGroup,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCharlie.carriedTokens,
      message: addCharlie.commitMessage,
    })

    const charlieLeaf = addCharlie.newGroup.findMemberLeafIndex(charlie.id)
    expect(charlieLeaf).toBeDefined()
    const removeRes = await removeMember({
      identity: identityForGroup(addCharlie.newGroup),
      group: addCharlie.newGroup,
      leafIndex: charlieLeaf as number,
    })

    expect(removeRes.commitMessage).toBeInstanceOf(Uint8Array)
    expect(removeRes.epoch).toBe(removeRes.newGroup.epoch)
    expect(removeRes.epoch).toBe(3n)
    const decoded = decode(mlsMessageDecoder, removeRes.commitMessage)
    expect(decoded?.wireformat).toBe(wireformats.mls_private_message)

    await bobGroup.processMessage({
      resolveCarriedTokens: async () => removeRes.carriedTokens,
      message: removeRes.commitMessage,
    })
    expect(bobGroup.epoch).toBe(3n)
    expect(bobGroup.findMemberLeafIndex(charlie.id)).toBeUndefined()
  })

  test('processWelcome rejects an invite whose role entry is signed by a non-admin', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const mallory = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'nonadmin-invite',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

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

    await expect(
      processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: bob,
        invite: forgedInvite,
        welcome: welcomeMessage,
        keyPackageBundle: bobKP,
      }),
    ).rejects.toThrow(LedgerIncompleteError)
  })

  test('readMessageEpoch reads the handshake epoch from commit bytes', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'peek-epoch',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const addBob = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    expect(addBob.epoch).toBe(1n)
    expect(readMessageEpoch(addBob.commitMessage)).toBe(0n)
    expect(readMessageEpoch(addBob.commitMessage)).toBe(addBob.epoch - 1n)

    const bobLeaf = addBob.newGroup.findMemberLeafIndex(bob.id)
    const removeRes = await removeMember({
      identity: identityForGroup(addBob.newGroup),
      group: addBob.newGroup,
      leafIndex: bobLeaf as number,
    })
    expect(readMessageEpoch(removeRes.commitMessage)).toBe(removeRes.epoch - 1n)

    expect(readMessageEpoch(new Uint8Array([0, 1, 2, 3]))).toBeUndefined()

    expect(readMessageEpoch(new Uint8Array(64_000_001))).toBeUndefined()
  })

  test('processMessage rejects a stale commit (bytes form) on a receiver past that epoch', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'wire-stale',
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const addBob = await commitInvite({
      identity: identityForGroup(aliceGroup),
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
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })

    const { invite: charlieInvite } = await createInvite({
      group: addBob.newGroup,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const addCharlie = await commitInvite({
      identity: identityForGroup(addBob.newGroup),
      now: Date.now,
      group: addBob.newGroup,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCharlie.carriedTokens,
      message: addCharlie.commitMessage,
    })
    expect(bobGroup.epoch).toBe(2n)

    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => addCharlie.carriedTokens,
        message: addCharlie.commitMessage,
      }),
    ).rejects.toThrow()
  })
})

describe('ratchet tree extension', () => {
  test('processWelcome joins without ratchetTree param (tree embedded in Welcome)', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'ext-join',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage, newGroup: updatedAlice } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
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
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const { group: g1 } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'ext-3m' }),
    )

    const { invite: bobInvite } = await createInvite({
      group: g1,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: g2 } = await commitInvite({
      identity: identityForGroup(g1),
      now: Date.now,
      group: g1,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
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
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const { welcomeMessage: charlieWelcome, newGroup: g3 } = await commitInvite({
      identity: identityForGroup(g2),
      now: Date.now,
      group: g2,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })
    const { group: charlieGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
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

describe('Welcome with embedded tree blanks', () => {
  test('processWelcome joins and exchanges messages with an embedded 2-member tree', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'null-2m',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage, newGroup: updatedAlice } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })

    expect(bobGroup.memberCount).toBe(2)

    const message = await updatedAlice.encrypt({ plaintext: new TextEncoder().encode('hello bob') })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hello bob')
  })

  test('processWelcome joins 3-member group with embedded tree blanks', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'null-3m',
      }),
    )

    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: groupWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
    })

    const { invite: charlieInvite } = await createInvite({
      group: groupWithBob,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const { welcomeMessage: charlieWelcome, newGroup: groupWith3 } = await commitInvite({
      identity: identityForGroup(groupWithBob),
      now: Date.now,
      group: groupWithBob,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    expect(engineState(groupWith3).ratchetTree.some((entry) => entry === undefined)).toBe(true)

    const { group: charlieGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: charlie,
      invite: charlieInvite,
      welcome: charlieWelcome,
      keyPackageBundle: charlieKP,
    })

    expect(charlieGroup.memberCount).toBe(3)

    const message = await groupWith3.encrypt({ plaintext: new TextEncoder().encode('to charlie') })
    const decrypted = await charlieGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('to charlie')
  })

  test('processWelcome joins after member removal with embedded tree blanks', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()
    const dave = await randomIdentity()

    const { group: g1 } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'null-remove',
      }),
    )

    const { invite: bobInvite } = await createInvite({
      group: g1,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: g2 } = await commitInvite({
      identity: identityForGroup(g1),
      now: Date.now,
      group: g1,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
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
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const { newGroup: g3 } = await commitInvite({
      identity: identityForGroup(g2),
      now: Date.now,
      group: g2,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    const { newGroup: g4 } = await removeMember({
      identity: identityForGroup(g3),
      group: g3,
      leafIndex: 1,
    })
    expect(g4.memberCount).toBe(2)

    const { invite: daveInvite } = await createInvite({
      group: g4,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    const { welcomeMessage: daveWelcome, newGroup: g5 } = await commitInvite({
      identity: identityForGroup(g4),
      now: Date.now,
      group: g4,
      keyPackage: daveKP.publicPackage,
      invite: daveInvite,
    })

    expect(engineState(g5).ratchetTree.some((entry) => entry === undefined)).toBe(true)

    const { group: daveGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: dave,
      invite: daveInvite,
      welcome: daveWelcome,
      keyPackageBundle: daveKP,
    })

    expect(daveGroup.memberCount).toBe(3)

    const message = await g5.encrypt({ plaintext: new TextEncoder().encode('welcome dave') })
    const decrypted = await daveGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('welcome dave')
  })

  test('findMemberLeafIndex works after joining from an embedded tree', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'null-find',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobKP,
    })

    expect(bobGroup.findMemberLeafIndex(bob.id)).toBe(1)
    expect(bobGroup.findMemberLeafIndex(alice.id)).toBe(0)
    expect(bobGroup.findMemberLeafIndex('did:key:unknown')).toBeUndefined()
  })
})

describe('GroupHandle.listMembers', () => {
  test('enumerates all members in ascending leaf-index order', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'list-members',
      }),
    )

    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { newGroup: groupWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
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
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const { newGroup: groupWith3 } = await commitInvite({
      identity: identityForGroup(groupWithBob),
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
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()

    const tokens = new Map<string, string>()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'diff-group',
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: aliceWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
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
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })

    const { invite: charlieInvite } = await createInvite({
      group: aliceWithBob,
      identity: alice,
      recipientDID: charlie.id,
      permission: 'member',
    })
    publishInvite(tokens, charlieInvite)
    const charlieKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: charlie }),
    )
    const { commitMessage: addCommit, newGroup: aliceWith3 } = await commitInvite({
      identity: identityForGroup(aliceWithBob),
      now: Date.now,
      group: aliceWithBob,
      keyPackage: charlieKP.publicPackage,
      invite: charlieInvite,
    })

    const beforeAdd = new Set(bobGroup.listMembers().map((m) => m.id))
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(addCommit),
      message: addCommit,
    })
    const afterAdd = new Set(bobGroup.listMembers().map((m) => m.id))
    const added = [...afterAdd].filter((id) => !beforeAdd.has(id))
    expect(added).toEqual([charlie.id])

    const charlieLeaf = aliceWith3.findMemberLeafIndex(charlie.id)
    expect(charlieLeaf).toBeDefined()
    const { commitMessage: removeCommit } = await removeMember({
      identity: identityForGroup(aliceWith3),
      group: aliceWith3,
      leafIndex: charlieLeaf as number,
    })

    const beforeRemove = new Set(bobGroup.listMembers().map((m) => m.id))
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(removeCommit),
      message: removeCommit,
    })
    const afterRemove = new Set(bobGroup.listMembers().map((m) => m.id))
    const removed = [...beforeRemove].filter((id) => !afterRemove.has(id))
    expect(removed).toEqual([charlie.id])
  })

  test('skips a leaf whose credential identity fails to parse', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'garbage-leaf',
      }),
    )
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { newGroup: groupWithBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite,
    })

    expect(groupWithBob.listMembers()).toHaveLength(2)

    const tree = engineState(groupWithBob).ratchetTree
    const leaf = tree.find((node) => node != null && node.nodeType === nodeTypes.leaf) as NodeLeaf
    const credential = leaf.leaf.credential
    if (!('identity' in credential)) throw new Error('expected a basic credential')
    credential.identity = new TextEncoder().encode('not-json-garbage')

    const members = groupWithBob.listMembers()
    expect(members).toHaveLength(1)
    expect(() => groupWithBob.listMembers()).not.toThrow()
  })
})

async function makePeer4() {
  return await createFixtureIdentity({})
}

describe('peer4 MLS group end-to-end', () => {
  it('two peer4 members exchange application messages', async () => {
    const alice = await makePeer4()
    const bob = await makePeer4()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'g-peer4-1',
      }),
    )

    const bobBundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const commit = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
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
    const bob = randomWriteIdentity()
    expect(alice.id).toMatch(/^did:peer:4/)
    expect(bob.id).toMatch(/^did:key:/)
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'g-mixed-1',
      }),
    )
    const bobBundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const commit = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: commit.welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    const message = await commit.newGroup.encrypt({ plaintext: new TextEncoder().encode('hi') })
    const decrypted = await bobGroup.processMessage({ message })
    expect(new TextDecoder().decode(decrypted as Uint8Array)).toBe('hi')
    const reply = await bobGroup.encrypt({ plaintext: new TextEncoder().encode('hello alice') })
    const received = await commit.newGroup.processMessage({ message: reply })
    expect(new TextDecoder().decode(received as Uint8Array)).toBe('hello alice')
  })

  it('binds the MLS leaf to the authentication key of a three-key peer4 identity', async () => {
    const alice = await makePeer4()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'g-multisig-1',
      }),
    )
    expect(aliceGroup.memberCount).toBe(1)
    expect(aliceGroup.findMemberLeafIndex(alice.id)).toBe(0)
    const leaf = engineState(aliceGroup).ratchetTree[0]
    if (leaf?.nodeType !== nodeTypes.leaf) throw new Error('Missing creator leaf')
    const authenticationKeys = signingKeysOf({
      did: alice.longForm,
      relationship: 'authentication',
    })
    expect(authenticationKeys).toHaveLength(1)
    expect(leaf.leaf.signaturePublicKey).toEqual(authenticationKeys?.[0]?.publicKey)
    expect(leaf.leaf.signaturePublicKey).toEqual(alice.writeKey.publicKey)
    expect(leaf.leaf.signaturePublicKey).not.toEqual(alice.authorityKey?.publicKey)
  })

  it('removes a peer4 member and rejects subsequent traffic from them', async () => {
    const alice = await makePeer4()
    const bob = await makePeer4()
    const { group: aliceGroup0 } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'g-remove-1',
      }),
    )
    const bobBundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { invite } = await createInvite({
      group: aliceGroup0,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const addCommit = await commitInvite({
      identity: identityForGroup(aliceGroup0),
      now: Date.now,
      group: aliceGroup0,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: addCommit.welcomeMessage,
      keyPackageBundle: bobBundle,
    })

    const bobLeaf = addCommit.newGroup.findMemberLeafIndex(bob.id)
    if (bobLeaf == null) throw new Error('bob leaf not found')
    const removeResult = await removeMember({
      identity: identityForGroup(addCommit.newGroup),
      group: addCommit.newGroup,
      leafIndex: bobLeaf,
    })
    expect(removeResult.newGroup.memberCount).toBe(1)
    expect(removeResult.newGroup.findMemberLeafIndex(bob.id)).toBeUndefined()
  })
})

function creatorLeafExtensions(state: { ratchetTree: ReadonlyArray<unknown> }): Array<number> {
  const leaf = state.ratchetTree.find(
    (node) => node != null && (node as NodeLeaf).nodeType === nodeTypes.leaf,
  ) as NodeLeaf
  return leaf.leaf.capabilities.extensions
}

describe('GroupHandle control state', () => {
  test('createGroup seeds the roster, anchor, and ledger head from the genesis anchor', async () => {
    const alice = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'seeded' }),
    )

    expect([...group.roster.roles.entries()]).toEqual([[normalizeDID(alice.id), 'admin']])
    expect(group.anchor.creatorDID).toBe(alice.id)
    expect(readLedgerHead(group)).not.toBeNull()
    expect(readGroupAnchor(group)).not.toBeNull()

    const extensions = creatorLeafExtensions(engineState(group))
    expect(extensions).toContain(GROUP_ANCHOR_EXTENSION_TYPE)
    expect(extensions).toContain(LEDGER_HEAD_EXTENSION_TYPE)
  })

  test('applyLedgerEntries promotes a member and appends a repeated token', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'promote' }),
    )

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

    await group.applyLedgerEntries([token])
    expect(group.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(group.roster.roles.size).toBe(2)
    expect(group.ledgerTokens).toEqual([token, token])
  })

  test('applyLedgerEntries drops cross-group and member-signed tokens without throwing', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const charlie = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'defensive' }),
    )

    const crossGroup = await signLedgerEntry({
      identity: alice,
      entry: {
        type: 'kumiai.role',
        groupID: 'some-other-group',
        subject: bob.id,
        value: 'admin',
      },
    })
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
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'derived-ledger',
      }),
    )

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
      identity: identityForGroup(aliceGroup),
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
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const { newGroup } = await commitInvite({
      identity: identityForGroup(alicePromoted),
      now: Date.now,
      group: alicePromoted,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    expect(newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
  })

  test('restoreGroup over an anchorless state fails closed', async () => {
    const alice = await randomIdentity()
    const { group, credential } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'strip-anchor',
      }),
    )

    const stripped = {
      ...engineState(group),
      groupContext: {
        ...engineState(group).groupContext,
        extensions: engineState(group).groupContext.extensions.filter(
          (ext) => ext.extensionType !== GROUP_ANCHOR_EXTENSION_TYPE,
        ),
      },
    }

    await expect(restoreFromState({ state: stripped, credential })).rejects.toThrow(/anchor/)
  })

  test('restoreGroup rehydrates the roster from persisted ledger entries', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group, credential } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'rehydrate',
      }),
    )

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

    const restored = await restoreFromState({
      state: engineState(group),
      credential,
      ledgerEntries: [token],
    })

    expect(restored.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(restored.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
  })
})

async function twoMemberGroup(opts?: { aliceOptions?: GroupOptions; bobOptions?: GroupOptions }) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const groupID = `enforce-${Math.random().toString(36).slice(2)}`
  const { group: aliceGroup0 } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID,
      ...opts?.aliceOptions,
    }),
  )
  const { invite } = await createInvite({
    group: aliceGroup0,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
  const { welcomeMessage, newGroup: aliceGroup } = await commitInvite({
    identity: identityForGroup(aliceGroup0),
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
    options: opts?.bobOptions,
  })
  return { alice, bob, aliceGroup, bobGroup, groupID }
}

async function pathCommitBytes(
  group: GroupHandle,
  authenticatedData?: Uint8Array,
): Promise<Uint8Array> {
  const result = await createCommit({
    context: engineContext(group) as MlsContext,
    state: engineState(group) as ClientState,
    extraProposals: [],
    ...(authenticatedData != null && { authenticatedData }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

async function entryCommitBytes(group: GroupHandle, tokens: Array<string>): Promise<Uint8Array> {
  const entryIDs = tokens.map(ledgerEntryDigest)
  const current = readLedgerHead(group)
  if (current == null) throw new Error('expected the group to carry a ledger head')
  const head = buildLedgerHeadExtension(extendHead({ head: current.head, entryIDs }))
  const result = await createCommit({
    context: engineContext(group),
    state: engineState(group),
    extraProposals: [
      {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: {
          extensions: toEngineExtensions(
            group.extensions().map((ext) => (ext.type === LEDGER_HEAD_EXTENSION_TYPE ? head : ext)),
          ),
        },
      },
    ],
    authenticatedData: encodeControlEnvelope({ v: 1, entries: entryIDs }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

type AddCommitBytesParams = {
  group: GroupHandle
  keyPackage: KeyPackageBytes
  authenticatedData?: Uint8Array
}

async function addCommitBytes({
  group,
  keyPackage,
  authenticatedData,
}: AddCommitBytesParams): Promise<Uint8Array> {
  const result = await createCommit({
    context: engineContext(group) as MlsContext,
    state: engineState(group) as ClientState,
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: engineKeyPackage(keyPackage) },
      },
    ] as Array<Proposal>,
    ...(authenticatedData != null && { authenticatedData }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

type GceCommitBytesParams = {
  group: GroupHandle
  extensions: Array<GroupExtension>
  authenticatedData?: Uint8Array
}

async function gceCommitBytes({
  group,
  extensions,
  authenticatedData,
}: GceCommitBytesParams): Promise<Uint8Array> {
  const result = await createCommit({
    context: engineContext(group) as MlsContext,
    state: engineState(group) as ClientState,
    extraProposals: [
      {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: { extensions: toEngineExtensions(extensions) },
      },
    ] as Array<Proposal>,
    ...(authenticatedData != null && { authenticatedData }),
  })
  return encode(mlsMessageEncoder, result.commit)
}

function mapResolver(tokens: Map<string, string>): GroupOptions['resolveLedgerEntries'] {
  return async (ids) => ids.map((id) => tokens.get(id)).filter((t): t is string => t != null)
}

function ledgerIDs(group: { ledgerTokens: Array<string> }): Array<string> {
  return group.ledgerTokens.map(ledgerEntryDigest)
}

function head(group: GroupHandle): Uint8Array {
  const value = readLedgerHead(group)
  if (value == null) throw new Error('expected the group to carry a ledger head')
  return value.head
}

describe('GroupHandle commit enforcement (default-on)', () => {
  test("rejects a non-admin member's privileged commit with no caller policy", async () => {
    const { bob, aliceGroup, bobGroup } = await twoMemberGroup()
    const carol = await randomIdentity()

    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const bobCommit = await addCommitBytes({ group: bobGroup, keyPackage: carolKP.publicPackage })

    const epochBefore = aliceGroup.epoch
    const rosterBefore = [...aliceGroup.roster.roles.entries()]
    await expect(
      aliceGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bobCommit),
        message: bobCommit,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(aliceGroup.epoch).toBe(epochBefore)
    expect([...aliceGroup.roster.roles.entries()]).toEqual(rosterBefore)
    expect(aliceGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test("accepts an admin's Add", async () => {
    const tokens = new Map<string, string>()
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = await randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCarol.carriedTokens,
      message: addCarol.commitMessage,
    })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.findMemberLeafIndex(carol.id)).toBeDefined()
  })

  test("rejects an admin's Add of a DID the roster never granted a role to, on receipt", async () => {
    const { aliceGroup, carolGroup } = await threeMemberGroup()
    const dave = await randomIdentity()
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))

    const bytes = await addCommitBytes({ group: aliceGroup, keyPackage: daveKP.publicPackage })

    const epochBefore = carolGroup.epoch
    await expect(
      carolGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bytes),
        message: bytes,
      }),
    ).rejects.toThrow(CommitRejectedError)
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
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [roleToken, appToken],
    })

    await bobGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })

    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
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
    const { commitMessage } = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [roleToken],
    })

    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
        message: commitMessage,
      }),
    ).rejects.toMatchObject({
      name: 'MissingLedgerEntriesError',
      ids: [roleID],
    })
    expect(bobGroup.epoch).toBe(epochBefore)

    await bobGroup.applyLedgerEntries([roleToken])
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })
    expect(bobGroup.epoch).toBe(2n)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
  })

  test('rejects an unknown envelope version', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup()

    const ad = new TextEncoder().encode(JSON.stringify({ v: 2 }))
    const bytes = await pathCommitBytes(aliceGroup, ad)

    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bytes),
        message: bytes,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
  })

  test('rejects a commit carrying a member-signed ledger entry', async () => {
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
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bytes),
        message: bytes,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
    expect(surfaced).toEqual([])
  })

  test('rejects a commit carrying an entry signed for a different group', async () => {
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
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bytes),
        message: bytes,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
    expect([...bobGroup.roster.roles.entries()]).toEqual(rosterBefore)
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(surfaced).toEqual([])
  })

  test('application messages run no envelope work', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup({
      bobOptions: {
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
  test.each(['decrypt', 'decryptStaged'] as const)(
    'closes %s when the authenticated sender disagrees',
    async (method) => {
      const { aliceGroup, bobGroup } = await twoMemberGroup()
      const message = await aliceGroup.encrypt({ plaintext: new Uint8Array([1]) })
      const before = encodeEngine(engineCheckpoint(bobGroup))
      const persist = vi.fn()
      consumedCapture.mismatch = true
      try {
        await expect(
          method === 'decrypt'
            ? bobGroup.decrypt({ message })
            : bobGroup.decryptStaged({ message, opts: {}, persist }),
        ).rejects.toMatchObject({ name: 'DecryptSenderMismatchError' })
        expect(encodeEngine(engineCheckpoint(bobGroup))).toEqual(before)
        expect(persist).not.toHaveBeenCalled()
      } finally {
        consumedCapture.mismatch = false
      }
      await expect(bobGroup.decrypt({ message })).resolves.toBeDefined()
    },
  )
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
    const carol = await randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => addCarol.carriedTokens,
        message: addCarol.commitMessage,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
  })

  test("an accept-all caller policy accepts a member's commit the default would reject", async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup({
      aliceOptions: { commitPolicy: () => 'accept' },
    })
    const carol = await randomIdentity()

    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const bobCommit = await addCommitBytes({ group: bobGroup, keyPackage: carolKP.publicPackage })

    await aliceGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(bobCommit),
      message: bobCommit,
    })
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
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bytes),
        message: bytes,
      }),
    ).rejects.toThrow(MissingLedgerEntriesError)
    expect(bobGroup.epoch).toBe(epochBefore)
  })
})

describe('GroupHandle authority is state-so-far, not post-commit', () => {
  test('a member cannot self-bootstrap: a self-signed promotion in its own commit is rejected', async () => {
    const tokens = new Map<string, string>()
    const { bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      aliceOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })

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
    await expect(
      aliceGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bytes),
        message: bytes,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(aliceGroup.epoch).toBe(epochBefore)
    expect(aliceGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('a valid promotion cannot authorize the same committer in the same commit', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      aliceOptions: { resolveLedgerEntries: mapResolver(tokens) },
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

    const carol = await randomIdentity()
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const bobAddCommit = await addCommitBytes({
      group: bobGroup,
      keyPackage: carolKP.publicPackage,
      authenticatedData: encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    })

    const epochBefore = aliceGroup.epoch
    await expect(
      aliceGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bobAddCommit),
        message: bobAddCommit,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(aliceGroup.epoch).toBe(epochBefore)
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

    const carol = await randomIdentity()
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const withPromotion: Invite = {
      ...invite,
      ledgerEntries: [...invite.ledgerEntries.slice(0, -1), promoteBob, roleToken(invite)],
    }
    publishInvite(tokens, withPromotion)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite: withPromotion,
    })

    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCarol.carriedTokens,
      message: addCarol.commitMessage,
    })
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
    const carol = await randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    const outcome = await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCarol.carriedTokens,
      message: addCarol.commitMessage,
    })
    expect(outcome).toBeNull()
    expect(bobGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
    expect(addCarol.newGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
  })

  test('a receiver that cannot resolve the invitee role entry refuses the add commit', async () => {
    const { alice, aliceGroup, bobGroup } = await twoMemberGroup()
    const carol = await randomIdentity()

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => addCarol.carriedTokens,
        message: addCarol.commitMessage,
      }),
    ).rejects.toMatchObject({
      name: 'MissingLedgerEntriesError',
      ids: [ledgerEntryDigest(roleToken(invite))],
    })
    expect(bobGroup.epoch).toBe(epochBefore)
    expect(bobGroup.roster.roles.get(normalizeDID(carol.id))).toBeUndefined()
  })

  test('a member cannot invite', async () => {
    const { bob, bobGroup } = await twoMemberGroup()
    const carol = await randomIdentity()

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
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'wrong-invitee',
      }),
    )

    const { invite: carolInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))

    await expect(
      commitInvite({
        identity: identityForGroup(aliceGroup),
        now: Date.now,
        group: aliceGroup,
        keyPackage: bobKP.publicPackage,
        invite: carolInvite,
      }),
    ).rejects.toThrow(InviteRecipientMismatchError)
  })

  test('a joiner refuses a Welcome whose invite names someone else', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'wrong-invite-at-joiner',
      }),
    )

    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })

    const { invite: carolInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })

    await expect(
      processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: bob,
        invite: carolInvite,
        welcome: welcomeMessage,
        keyPackageBundle: bobKP,
      }),
    ).rejects.toThrow(/invite recipient is not this identity/)
  })
})

function rosterEntries(group: { roster: { roles: ReadonlyMap<string, string> } }) {
  return [...group.roster.roles.entries()].sort(([a], [b]) => a.localeCompare(b))
}

describe('an invite carries the group ledger', () => {
  test('a joiner agrees with the group about a role change that predates its invite', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'ledger-before-join',
      }),
    )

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
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const { invite } = await createInvite({
      group: alicePromoted,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(alicePromoted),
      now: Date.now,
      group: alicePromoted,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: carol,
      invite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
    })

    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(alice.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
  })

  test('a joiner accepts a commit from an admin promoted before it joined', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = await randomIdentity()
    const dave = await randomIdentity()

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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })

    const { invite: carolInvite } = await createInvite({
      group: promotion.newGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, carolInvite)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(promotion.newGroup),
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
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCarol.carriedTokens,
      message: addCarol.commitMessage,
    })

    const { invite: daveInvite } = await createInvite({
      group: bobGroup,
      identity: bob,
      recipientDID: dave.id,
      permission: 'member',
    })
    publishInvite(tokens, daveInvite)
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    const addDave = await commitInvite({
      identity: identityForGroup(bobGroup),
      now: Date.now,
      group: bobGroup,
      keyPackage: daveKP.publicPackage,
      invite: daveInvite,
    })

    await carolGroup.processMessage({
      resolveCarriedTokens: async () => addDave.carriedTokens,
      message: addDave.commitMessage,
    })
    expect(carolGroup.epoch).toBe(addDave.newGroup.epoch)
    expect(carolGroup.findMemberLeafIndex(dave.id)).toBeDefined()
    expect(rosterEntries(carolGroup)).toEqual(rosterEntries(addDave.newGroup))
  })

  test('three members converge on one roster after a promotion and two joins', async () => {
    const tokens = new Map<string, string>()
    const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
      bobOptions: { resolveLedgerEntries: mapResolver(tokens) },
    })
    const carol = await randomIdentity()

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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })

    const { invite } = await createInvite({
      group: promotion.newGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(promotion.newGroup),
      now: Date.now,
      group: promotion.newGroup,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: carol,
      invite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addCarol.carriedTokens,
      message: addCarol.commitMessage,
    })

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
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'token-roundtrip',
      }),
    )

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
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    const { invite } = await createInvite({
      group: alicePromoted,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const { newGroup } = await commitInvite({
      identity: identityForGroup(alicePromoted),
      now: Date.now,
      group: alicePromoted,
      keyPackage: carolKP.publicPackage,
      invite,
    })

    const restored = await restoreFromState({
      state: engineState(newGroup),
      credential: newGroup.credential,
      ledgerEntries: newGroup.ledgerTokens,
    })

    expect(newGroup.ledgerTokens).toHaveLength(2)
    expect(restored.ledgerTokens).toEqual(newGroup.ledgerTokens)
    expect(rosterEntries(restored)).toEqual(rosterEntries(newGroup))
  })

  test('a member-signed entry smuggled into an invite is refused before it is committed', async () => {
    const { bob, aliceGroup, alice, groupID } = await twoMemberGroup()
    const carol = await randomIdentity()
    const dave = await randomIdentity()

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

    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    await expect(
      commitInvite({
        identity: identityForGroup(aliceGroup),
        now: Date.now,
        group: aliceGroup,
        keyPackage: daveKP.publicPackage,
        invite: tampered,
      }),
    ).rejects.toThrow(/cannot enact ledger entry/)
    expect(aliceGroup.roster.roles.get(normalizeDID(carol.id))).toBeUndefined()
  })

  test('the ledger keeps its order across the wire: promote then demote folds to demoted', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'ordered-ledger',
      }),
    )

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
      identity: identityForGroup(aliceGroup),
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
    expect(invite.ledgerEntries.slice(0, 2)).toEqual([promoteBob, demoteBob])

    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceRotated),
      now: Date.now,
      group: aliceRotated,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: carol,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: carolKP,
    })

    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('an invite after an admin rotation is accepted by an up-to-date receiver', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const tokens = new Map<string, string>()
    const options: GroupOptions = { resolveLedgerEntries: mapResolver(tokens) }
    const publish = (list: Array<string>) => {
      for (const token of list) tokens.set(ledgerEntryDigest(token), token)
    }

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'rotation-group',
        ...options,
      }),
    )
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
      identity: identityForGroup(aliceGroup),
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
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const addBob = await commitInvite({
      identity: identityForGroup(alicePromoted),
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
      options,
    })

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
    const demotion = await commitLedgerEntries({
      identity: identityForGroup(bobGroup),
      group: bobGroup,
      tokens: [demoteAlice],
    })
    await addBob.newGroup.processMessage({
      resolveCarriedTokens: async () => demotion.carriedTokens,
      message: demotion.commitMessage,
    })
    expect(demotion.newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')
    expect(addBob.newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')

    const { invite: carolInvite } = await createInvite({
      group: demotion.newGroup,
      identity: bob,
      recipientDID: carol.id,
      permission: 'member',
    })
    publish(carolInvite.ledgerEntries)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(demotion.newGroup),
      now: Date.now,
      group: demotion.newGroup,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })

    await addBob.newGroup.processMessage({
      resolveCarriedTokens: async () => addCarol.carriedTokens,
      message: addCarol.commitMessage,
    })
    expect(addBob.newGroup.epoch).toBe(addCarol.newGroup.epoch)
    expect(addBob.newGroup.roster.roles.get(normalizeDID(carol.id))).toBe('member')
    expect(addBob.newGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')
  })
})

async function threeMemberGroup() {
  const tokens = new Map<string, string>()
  const options: GroupOptions = { resolveLedgerEntries: mapResolver(tokens) }
  const { alice, bob, aliceGroup, bobGroup, groupID } = await twoMemberGroup({
    aliceOptions: options,
    bobOptions: options,
  })
  const carol = await randomIdentity()
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: alice,
    recipientDID: carol.id,
    permission: 'member',
  })
  publishInvite(tokens, invite)
  const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
  const addCarol = await commitInvite({
    identity: identityForGroup(aliceGroup),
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
    options,
  })
  await bobGroup.processMessage({
    resolveCarriedTokens: async () => addCarol.carriedTokens,
    message: addCarol.commitMessage,
  })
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
    const carol = await randomIdentity()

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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })

    const { invite } = await createInvite({
      group: bobGroup,
      identity: bob,
      recipientDID: carol.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(bobGroup),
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
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })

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
    const carol = await randomIdentity()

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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })
    const demotion = await commitLedgerEntries({
      identity: identityForGroup(promotion.newGroup),
      group: promotion.newGroup,
      tokens: [demoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => demotion.carriedTokens,
      message: demotion.commitMessage,
    })
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')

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
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })

    expect(newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')
    expect(head(newGroup)).not.toEqual(before)
    expect(head(bobGroup)).toEqual(head(newGroup))
    expect(head(carolGroup)).toEqual(head(newGroup))
    expect(head(newGroup)).toEqual(computeHead({ groupID, entryIDs: ledgerIDs(newGroup) }))
  })

  test('the head still matches after an entry commit and an invite', async () => {
    const { alice, bob, aliceGroup, bobGroup, groupID, tokens } = await threeMemberGroup()
    const dave = await randomIdentity()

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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })

    const { invite } = await createInvite({
      group: promotion.newGroup,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    publishInvite(tokens, invite)
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    const addDave = await commitInvite({
      identity: identityForGroup(promotion.newGroup),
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
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: mapResolver(tokens),
      },
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => addDave.carriedTokens,
      message: addDave.commitMessage,
    })

    const expected = computeHead({ groupID, entryIDs: invite.ledgerEntries.map(ledgerEntryDigest) })
    expect(head(addDave.newGroup)).toEqual(expected)
    expect(head(bobGroup)).toEqual(expected)
    expect(head(daveGroup)).toEqual(expected)
    expect(ledgerIDs(daveGroup)).toEqual(ledgerIDs(addDave.newGroup))
  })

  test('a member cannot write a ledger entry', async () => {
    const { bob, bobGroup, groupID } = await twoMemberGroup()
    const carol = await randomIdentity()

    const promoteCarol = await signLedgerEntry({
      identity: bob,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID,
        subject: carol.id,
        value: 'admin',
      },
    })
    await expect(
      commitLedgerEntries({
        identity: identityForGroup(bobGroup),
        group: bobGroup,
        tokens: [promoteCarol],
      }),
    ).rejects.toThrow(/admin/)
  })

  test('commitLedgerEntries refuses to author a commit that enacts nothing', async () => {
    const { aliceGroup } = await twoMemberGroup()

    await expect(
      commitLedgerEntries({
        identity: identityForGroup(aliceGroup),
        group: aliceGroup,
        tokens: [],
      }),
    ).rejects.toThrow(/no ledger entries/)
  })

  test('an inviter that omits an entry is caught by the joiner', async () => {
    const { alice, bob, aliceGroup, groupID, tokens } = await threeMemberGroup()
    const dave = await randomIdentity()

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
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const { invite } = await createInvite({
      group: afterPromotion,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    const addDave = await commitInvite({
      identity: identityForGroup(afterPromotion),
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
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: dave,
        invite: truncated,
        welcome: addDave.welcomeMessage,
        keyPackageBundle: daveKP,
      }),
    ).rejects.toThrow(LedgerIncompleteError)
  })

  test('an inviter that reorders the entries is caught by the joiner', async () => {
    const { alice, bob, aliceGroup, groupID, tokens } = await threeMemberGroup()
    const dave = await randomIdentity()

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
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })

    const { invite } = await createInvite({
      group: afterPromotion,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    const addDave = await commitInvite({
      identity: identityForGroup(afterPromotion),
      now: Date.now,
      group: afterPromotion,
      keyPackage: daveKP.publicPackage,
      invite,
    })

    const entries = [...invite.ledgerEntries]
    const [first, second] = [entries[0] as string, entries[1] as string]
    entries[0] = second
    entries[1] = first
    const reordered: Invite = { ...invite, ledgerEntries: entries }

    await expect(
      processWelcome({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        identity: dave,
        invite: reordered,
        welcome: addDave.welcomeMessage,
        keyPackageBundle: daveKP,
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

    const forged = await pathCommitBytes(
      aliceGroup,
      encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    )

    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(forged),
        message: forged,
      }),
    ).rejects.toThrow(CommitRejectedError)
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

    const anchor = readGroupAnchorExtension(aliceGroup)
    if (anchor == null) throw new Error('expected the group to carry an anchor')
    const forged = await gceCommitBytes({
      group: aliceGroup,
      extensions: [
        anchor,
        buildLedgerHeadExtension(
          extendHead({ head: head(aliceGroup), entryIDs: ['not-in-the-envelope'] }),
        ),
      ],
      authenticatedData: encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    })

    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(forged),
        message: forged,
      }),
    ).rejects.toThrow(CommitRejectedError)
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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })

    const bobLeaf = promotion.newGroup.findMemberLeafIndex(bob.id)
    expect(bobLeaf).toBeDefined()
    const bare = await removeMember({
      identity: identityForGroup(promotion.newGroup),
      group: promotion.newGroup,
      leafIndex: bobLeaf as number,
    })
    const epochBefore = bobGroup.epoch
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => bare.carriedTokens,
        message: bare.commitMessage,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)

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
      identity: identityForGroup(promotion.newGroup),
      group: promotion.newGroup,
      leafIndex: bobLeaf as number,
      ledgerEntries: [demoteBob],
    })

    await carolGroup.processMessage({
      resolveCarriedTokens: async () => removal.carriedTokens,
      message: removal.commitMessage,
    })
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

async function demotedThroughRepeat(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const { group, credential } = await createGroup(
    fixtureOptions({ now: Date.now, identity: alice, groupID }),
  )
  const role = async (value: 'admin' | 'member') =>
    await signLedgerEntry({
      identity: alice,
      entry: { type: ROLE_ENTRY_TYPE, groupID, subject: bob.id, value },
    })

  const granted = await commitLedgerEntries({
    identity: identityForGroup(group),
    group,
    tokens: [await role('member')],
  })
  const promoted = await commitLedgerEntries({
    identity: identityForGroup(granted.newGroup),
    group: granted.newGroup,
    tokens: [await role('admin')],
  })
  const demoted = await commitLedgerEntries({
    identity: identityForGroup(promoted.newGroup),
    group: promoted.newGroup,
    tokens: [await role('member')],
  })
  return { alice, bob, credential, group: demoted.newGroup }
}

describe('the ledger is an ordered log, not a set of claims', () => {
  test('an admin can be demoted back to a role they previously held', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({ now: Date.now, identity: alice, groupID: 'redemotion' }),
    )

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
    expect(demoteBob).toBe(grantMember)

    const granted = await commitLedgerEntries({
      identity: identityForGroup(group),
      group,
      tokens: [grantMember],
    })
    expect(granted.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')

    const promoted = await commitLedgerEntries({
      identity: identityForGroup(granted.newGroup),
      group: granted.newGroup,
      tokens: [promoteBob],
    })
    expect(promoted.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

    const demoted = await commitLedgerEntries({
      identity: identityForGroup(promoted.newGroup),
      group: promoted.newGroup,
      tokens: [demoteBob],
    })
    expect(demoted.newGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')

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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })
    expect(bobGroup.roster.roles.get(normalizeDID(bob.id))).toBe('admin')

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
    const demotion = await commitLedgerEntries({
      identity: identityForGroup(promotion.newGroup),
      group: promotion.newGroup,
      tokens: [demoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => demotion.carriedTokens,
      message: demotion.commitMessage,
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => demotion.carriedTokens,
      message: demotion.commitMessage,
    })

    for (const receiver of [demotion.newGroup, bobGroup, carolGroup]) {
      expect(receiver.roster.roles.get(normalizeDID(bob.id))).toBe('member')
      expect(receiver.epoch).toBe(demotion.epoch)
      expect(head(receiver)).toEqual(computeHead({ groupID, entryIDs: ledgerIDs(receiver) }))
    }

    const ids = ledgerIDs(demotion.newGroup)
    expect(ids.at(-1)).toBe(ids[0])
    expect(new Set(ids).size).toBe(ids.length - 1)
  })

  test('an admin who was demoted cannot have an older token of theirs enacted', async () => {
    const { alice, bob, aliceGroup, bobGroup, carolGroup, groupID, tokens } =
      await threeMemberGroup()
    const dave = await randomIdentity()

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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })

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
    const demotion = await commitLedgerEntries({
      identity: identityForGroup(bobGroup),
      group: bobGroup,
      tokens: [demoteAlice],
    })
    await carolGroup.processMessage({
      resolveCarriedTokens: async () => demotion.carriedTokens,
      message: demotion.commitMessage,
    })
    await promotion.newGroup.processMessage({
      resolveCarriedTokens: async () => demotion.carriedTokens,
      message: demotion.commitMessage,
    })
    expect(carolGroup.roster.roles.get(normalizeDID(alice.id))).toBe('member')

    await expect(
      commitLedgerEntries({
        identity: identityForGroup(demotion.newGroup),
        group: demotion.newGroup,
        tokens: [alicePromotesDave],
      }),
    ).rejects.toThrow(/cannot enact ledger entry/)
    expect(demotion.newGroup.roster.roles.get(normalizeDID(dave.id))).toBeUndefined()

    const forged = await entryCommitBytes(demotion.newGroup, [alicePromotesDave])
    const epochBefore = carolGroup.epoch
    await expect(
      carolGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(forged),
        message: forged,
      }),
    ).rejects.toThrow(CommitRejectedError)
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

    const forged = await pathCommitBytes(
      bobGroup,
      encodeControlEnvelope({ v: 1, entries: [ledgerEntryDigest(promoteBob)] }),
    )

    const epochBefore = carolGroup.epoch
    await expect(
      carolGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(forged),
        message: forged,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(carolGroup.epoch).toBe(epochBefore)
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
  })

  test('ledgerTokens round-trips a log with repeats through restoreGroup', async () => {
    const groupID = 'repeat-roundtrip'
    const { bob, credential, group } = await demotedThroughRepeat(groupID)

    const restored = await restoreFromState({
      state: engineState(group),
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
    const carol = await randomIdentity()

    const { invite } = await createInvite({
      group,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    expect(invite.ledgerEntries.slice(0, 3)).toEqual(group.ledgerTokens)

    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const addCarol = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: carolKP.publicPackage,
      invite,
    })
    const { group: carolGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: carol,
      invite,
      welcome: addCarol.welcomeMessage,
      keyPackageBundle: carolKP,
    })

    expect(carolGroup.ledgerTokens).toEqual(addCarol.newGroup.ledgerTokens)
    expect(rosterEntries(carolGroup)).toEqual(rosterEntries(addCarol.newGroup))
    expect(carolGroup.roster.roles.get(normalizeDID(bob.id))).toBe('member')
    expect(head(carolGroup)).toEqual(computeHead({ groupID, entryIDs: ledgerIDs(carolGroup) }))
  })
})

function decodeGroupInfo(bytes: Uint8Array) {
  const message = decode(mlsMessageDecoder, bytes)
  if (message == null || message.wireformat !== wireformats.mls_group_info) {
    throw new Error('expected a framed MLSMessage(GroupInfo)')
  }
  return message.groupInfo
}

describe('GroupHandle external-join commit enforcement', () => {
  test('rejects a stranger external-joining with a leaked GroupInfo', async () => {
    const { aliceGroup } = await twoMemberGroup()
    const mallory = await randomIdentity()

    const { groupInfo } = await exportGroupInfo({ group: aliceGroup })
    const malloryKP = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: mallory }),
    )
    const { commit } = await mlsJoinGroupExternal({
      context: engineContext(aliceGroup),
      groupInfo: decodeGroupInfo(groupInfo),
      keyPackage: engineKeyPackage(malloryKP.publicPackage),
      privateKeys: enginePrivatePackage(malloryKP.privatePackage),
      resync: false,
    })
    const commitBytes = encode(mlsMessageEncoder, commit)

    const epochBefore = aliceGroup.epoch
    const rosterBefore = [...aliceGroup.roster.roles.entries()]
    await expect(
      aliceGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(commitBytes),
        message: commitBytes,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(aliceGroup.epoch).toBe(epochBefore)
    expect(aliceGroup.findMemberLeafIndex(mallory.id)).toBeUndefined()
    expect([...aliceGroup.roster.roles.entries()]).toEqual(rosterBefore)
  })

  test('accepts a legitimate member resync and keeps them in the roster', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()

    const { group: aliceGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'resync-accept-group',
      }),
    )
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const bobKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const { welcomeMessage: bobWelcome, newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobKP.publicPackage,
      invite: bobInvite,
    })
    const { credential: bobCred } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite: bobInvite,
      welcome: bobWelcome,
      keyPackageBundle: bobKP,
    })

    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    const carolKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
    const { newGroup: aliceAfterCarol } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })
    const carolLeaf = aliceAfterCarol.findMemberLeafIndex(carol.id)
    if (carolLeaf == null) throw new Error('expected Carol to hold a leaf')
    const { newGroup: aliceAdvanced } = await removeMember({
      identity: identityForGroup(aliceAfterCarol),
      group: aliceAfterCarol,
      leafIndex: carolLeaf,
    })

    const { groupInfo } = await exportGroupInfo({ group: aliceAdvanced })
    const { commitMessage, group: bobRejoined } = await joinGroupExternal({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobCred,
      resync: true,
    })

    const epochBefore = aliceAdvanced.epoch
    await aliceAdvanced.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })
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
    const promotion = await commitLedgerEntries({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      tokens: [promoteBob],
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => promotion.carriedTokens,
      message: promotion.commitMessage,
    })

    const carolLeaf = bobGroup.findMemberLeafIndex(carol.id)
    const removal = await removeMember({
      identity: identityForGroup(bobGroup),
      group: bobGroup,
      leafIndex: carolLeaf as number,
    })

    const epochBefore = promotion.newGroup.epoch

    const [, ciphertext] = await Promise.all([
      promotion.newGroup.processMessage({
        resolveCarriedTokens: async () => removal.carriedTokens,
        message: removal.commitMessage,
      }),
      promotion.newGroup.encrypt({ plaintext: enc.encode('after the race') }),
    ])

    expect(promotion.newGroup.epoch).toBe(epochBefore + 1n)
    expect(promotion.newGroup.findMemberLeafIndex(carol.id)).toBeUndefined()
    expect(readMessageEpoch(ciphertext)).toBe(promotion.newGroup.epoch)

    const plaintext = await removal.newGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(ciphertext),
      message: ciphertext,
    })
    expect(dec.decode(plaintext as Uint8Array)).toBe('after the race')
  })

  test('encrypt wipes the retired secrets it consumed', async () => {
    const { aliceGroup } = await twoMemberGroup()
    consumedCapture.last = null
    await aliceGroup.encrypt({ plaintext: new TextEncoder().encode('x') })
    const consumed = consumedCapture.last
    expect(consumed).not.toBeNull()
    expect((consumed as unknown as Array<Uint8Array>).length).toBeGreaterThan(0)
    for (const buffer of consumed as unknown as Array<Uint8Array>) {
      expect(buffer.every((byte) => byte === 0)).toBe(true)
    }
  })
})

function addProposal(keyPackage: KeyPackageBytes): Proposal {
  return {
    proposalType: defaultProposalTypes.add,
    add: { keyPackage: engineKeyPackage(keyPackage) },
  } as Proposal
}

describe('standalone proposal admission', () => {
  it("rejects a non-admin member's standalone add on receipt and never stores it", async () => {
    const { bobGroup, aliceGroup } = await threeMemberGroup()
    const dave = await randomIdentity()
    const daveKP = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: dave }))
    const bobAdd = await createProposal({
      context: engineContext(bobGroup),
      state: engineState(bobGroup),
      proposal: addProposal(daveKP.publicPackage),
    })
    const bobAddBytes = encode(mlsMessageEncoder, bobAdd.message)

    await expect(
      aliceGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(bobAddBytes),
        message: bobAddBytes,
      }),
    ).rejects.toThrow(StandaloneProposalRefusedError)
    expect(aliceGroup.pendingProposals()).toHaveLength(0)
  })

  it("rejects a non-admin member's standalone group_context_extensions on receipt", async () => {
    const { bobGroup, aliceGroup } = await threeMemberGroup()
    const gce = await createProposal({
      context: engineContext(bobGroup),
      state: engineState(bobGroup),
      proposal: {
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: { extensions: engineState(bobGroup).groupContext.extensions },
      } as Proposal,
    })
    const gceBytes = encode(mlsMessageEncoder, gce.message)

    await expect(
      aliceGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(gceBytes),
        message: gceBytes,
      }),
    ).rejects.toThrow(CommitRejectedError)
    expect(aliceGroup.pendingProposals()).toHaveLength(0)
  })

  it("refuses a member's standalone update proposal", async () => {
    const { bobGroup, aliceGroup } = await threeMemberGroup()
    const update = await createUpdateProposal({
      context: engineContext(bobGroup),
      state: engineState(bobGroup),
    })
    await expect(
      aliceGroup.processMessage({
        resolveCarriedTokens: async () =>
          fixtureCarriedTokens(encode(mlsMessageEncoder, update.message)),
        message: encode(mlsMessageEncoder, update.message),
      }),
    ).rejects.toThrow(StandaloneProposalRefusedError)
    expect(aliceGroup.pendingProposals()).toHaveLength(0)
  })
})

describe('the committer refuses pending Add proposals', () => {
  for (const sender of ['admin', 'member'] as const) {
    it(`refuses a pending add from an ${sender}`, async () => {
      const { bob, bobGroup, aliceGroup } = await threeMemberGroup()
      const daveKP = await createKeyPackageBundle(
        fixtureOptions({ now: Date.now, identity: await randomIdentity() }),
      )
      const group = sender === 'admin' ? aliceGroup : bobGroup
      const pending = await createProposal({
        context: engineContext(group),
        state: engineState(group),
        proposal: addProposal(daveKP.publicPackage),
      })
      Object.assign(engineState(aliceGroup).unappliedProposals, pending.newState.unappliedProposals)
      const bobLeaf = aliceGroup.findMemberLeafIndex(bob.id)
      if (bobLeaf == null) throw new Error('expected bob to be a member')
      await expect(
        removeMember({
          identity: identityForGroup(aliceGroup),
          group: aliceGroup,
          leafIndex: bobLeaf,
        }),
      ).rejects.toThrow(StandaloneProposalRefusedError)
    })
  }
})

test('lifecycleGenesisPinsControllerAndCeilings', async () => {
  const leaf = await buildBoundLeaf()
  const identity = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(41) })
  const controller = parseMLSCredentialIdentity(leaf.identity).controller
  if (controller == null) throw new Error('fixture has no controller binding')
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'lifecycle-genesis',
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
    }),
  )
  const anchor = readGroupAnchor(group)
  if (anchor == null) throw new Error('group has no anchor')
  expect(anchor.controller).toBe(leaf.controllerID)
  expect(anchor.leafLifetime).toBe(86_400)
  expect(anchor.trustedGrantLifetime).toBe(2_592_000)
  expect(anchor.version).toBe(1)
  expect([...group.roster.roles]).toEqual([[leaf.controllerID, 'admin']])
  expect(group.listMembers()[0]?.controller).toBe(leaf.controllerID)
  const { group: maximum } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'maximum-genesis',
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
      leafLifetime: 604_800,
      trustedGrantLifetime: 31_536_000,
    }),
  )
  expect(readGroupAnchor(maximum)).toMatchObject({
    leafLifetime: 604_800,
    trustedGrantLifetime: 31_536_000,
  })
  const { group: standard } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'standard-genesis',
    }),
  )
  expect([...standard.roster.roles]).toEqual([[identity.id, 'admin']])
  expect(readGroupAnchor(standard)?.controller).toBeUndefined()
  for (const [field, maximum] of [
    ['leafLifetime', 604_800],
    ['trustedGrantLifetime', 31_536_000],
  ] as const) {
    for (const value of [0, maximum + 1, Number.POSITIVE_INFINITY, Number.NaN, 1.5]) {
      await expect(
        createGroup(
          fixtureOptions({
            now: Date.now,
            identity,
            groupID: 'invalid-genesis',
            controller,
            controllerLog: { chain: fixtureChain(controller.head), events: [] },
            [field]: value,
          }),
        ),
      ).rejects.toThrow()
    }
  }
  await expect(
    createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'short-genesis',
        controller,
        controllerLog: { chain: fixtureChain(controller.head), events: [] },
        leafLifetime: 3599,
      }),
    ),
  ).rejects.toThrow()
})

test('lifecycle authentication uses anchored lifetimes after creation and restore', async () => {
  const timestamp = Math.floor(Date.now() / 1000)
  const identity = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(41) })
  const leaf = await buildBoundLeaf()
  const controller = parseMLSCredentialIdentity(leaf.identity).controller
  if (controller == null) throw new Error('fixture has no controller binding')
  const created = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity,
      groupID: 'anchored-auth',
      controller,
      controllerLog: { chain: fixtureChain(controller.head), events: [] },
    }),
  )
  const restored = await restoreFromState({
    state: engineState(created.group),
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
    const service = engineContext(group).authService
    await expect(
      acceptsCredential(service, {
        credential: { credentialType: 1, identity: atLeafLimit.identity },
        signaturePublicKey: identity.writeKey.publicKey,
      }),
    ).resolves.toBe(true)
    await expect(
      acceptsCredential(service, {
        credential: { credentialType: 1, identity: aboveLeafLimit.identity },
        signaturePublicKey: identity.writeKey.publicKey,
      }),
    ).resolves.toBe(false)
    await expect(
      acceptsCredential(service, {
        credential: atTrustedLimit.credential(),
        signaturePublicKey: identity.writeKey.publicKey,
      }),
    ).resolves.toBe(true)
    await expect(
      acceptsCredential(service, {
        credential: aboveTrustedLimit.credential(),
        signaturePublicKey: identity.writeKey.publicKey,
      }),
    ).resolves.toBe(false)
  }
})
