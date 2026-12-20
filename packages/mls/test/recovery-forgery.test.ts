import { encodeMultibase, type MultiKeyIdentity, normalizeDID, stringifyToken } from '@kokuin/token'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'
import {
  type ClientState,
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  type KeyPackage,
  type MlsContext,
  makeCustomExtension,
  createGroup as mlsCreateGroup,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import {
  buildCurrentGroupAnchorExtension,
  controlCapabilities,
  GROUP_ANCHOR_EXTENSION_TYPE,
  readGroupAnchorExtension,
} from '../src/anchor.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import { toEngineExtensions } from '../src/engine/extensions.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { buildLedgerHeadExtension, genesisHead } from '../src/head.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import {
  createRecoveryRequest,
  openSealedGroupInfo,
  RECOVERY_GROUPINFO_TYPE,
  SEALED_GROUP_INFO_VERSION,
  SealedGroupInfoError,
  sealGroupInfo,
} from '../src/recovery.js'
import type { GroupExtension, Invite } from '../src/types.js'
import {
  fixtureCarriedTokens,
  fixtureOptions,
  fixtureTokenExtensions,
} from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  constructFromEngine,
  engineContext,
  engineKeyPackage,
  engineState,
} from './fixtures/engine.js'

const utf8 = new TextEncoder()

type Fixture = {
  publish: (invite: Invite) => void
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
}

function createFixture(): Fixture {
  const tokens = new Map<string, string>()
  return {
    publish: (invite: Invite) => {
      for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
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

async function threeMemberGroup(groupID: string) {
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

  return {
    fixture,
    alice,
    bob,
    carol,
    aliceGroup: withCarol.admin,
    bobGroup: withBob.group,
    carolGroup: withCarol.group,
  }
}

type RecoveryAADParams = {
  groupID: string
  requesterDID: string
  requestID: string
}

function recoveryAAD({ groupID, requesterDID, requestID }: RecoveryAADParams): Uint8Array {
  const parts = [utf8.encode('kumiai/mls/recovery-aad/v1')]
  for (const field of [groupID, normalizeDID(requesterDID), requestID]) {
    const bytes = utf8.encode(field)
    const framed = new Uint8Array(4 + bytes.length)
    new DataView(framed.buffer).setUint32(0, bytes.length, false)
    framed.set(bytes, 4)
    parts.push(framed)
  }
  return concatBytes(parts)
}

async function forgeGroupState(opts: {
  creator: MultiKeyIdentity
  groupID: string
  anchorExtension: GroupExtension
  context: MlsContext
  splice: KeyPackage
}): Promise<ClientState> {
  const extensions = [opts.anchorExtension, buildLedgerHeadExtension(genesisHead(opts.groupID))]
  const creatorPackage = await generateKeyPackageWithKey({
    extensions: fixtureTokenExtensions(makeMLSCredential({ identity: opts.creator })),
    credential: makeMLSCredential({ identity: opts.creator }),
    signatureKeyPair: {
      signKey: opts.creator.writeKey.privateKey,
      publicKey: opts.creator.writeKey.publicKey,
    },
    cipherSuite: opts.context.cipherSuite,
    capabilities: controlCapabilities(),
  })
  const state = await mlsCreateGroup({
    context: opts.context,
    groupId: utf8.encode(opts.groupID),
    keyPackage: creatorPackage.publicPackage,
    privateKeyPackage: creatorPackage.privatePackage,
    extensions: toEngineExtensions(extensions),
  })
  const added = await createCommit({
    context: opts.context,
    state,
    extraProposals: [{ proposalType: defaultProposalTypes.add, add: { keyPackage: opts.splice } }],
    ratchetTreeExtension: true,
  })
  return added.newState
}

async function sealForgedReply(opts: {
  requesterGroup: GroupHandle
  signer: MultiKeyIdentity
  ephemeralPublicKey: Uint8Array
  groupID: string
  requesterDID: string
  requestID: string
  groupInfo: Uint8Array
}): Promise<Uint8Array> {
  const signed = await opts.signer.signAuthorityToken({
    payload: {
      type: RECOVERY_GROUPINFO_TYPE,
      groupID: opts.groupID,
      requestID: opts.requestID,
      groupInfoDigest: encodeMultibase(sha256(opts.groupInfo)),
    },
    embedLongForm: true,
  })
  const token = utf8.encode(stringifyToken(signed))
  const plaintext = new Uint8Array(4 + token.length + opts.groupInfo.length)
  new DataView(plaintext.buffer).setUint32(0, token.length, false)
  plaintext.set(token, 4)
  plaintext.set(opts.groupInfo, 4 + token.length)

  const { hpke } = engineContext(opts.requesterGroup).cipherSuite
  const info = utf8.encode('kumiai/mls/recovery/v1')
  const aad = recoveryAAD({
    groupID: opts.groupID,
    requesterDID: opts.requesterDID,
    requestID: opts.requestID,
  })
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(opts.ephemeralPublicKey),
    plaintext,
    info,
    aad,
  )
  const sealed = new Uint8Array(1 + enc.length + ct.length)
  sealed[0] = SEALED_GROUP_INFO_VERSION
  sealed.set(enc, 1)
  sealed.set(ct, 1 + enc.length)
  return sealed
}

type ExportForgedParams = {
  state: ClientState
  creator: MultiKeyIdentity
  groupID: string
  context: MlsContext
}

async function exportForged({
  state,
  creator,
  groupID,
  context,
}: ExportForgedParams): Promise<Uint8Array> {
  const handle = await constructFromEngine({
    state,
    credential: { id: creator.id, groupID },
    context,
  })
  return (await exportGroupInfo({ group: handle })).groupInfo
}

describe('a forged GroupInfo reply is refused', () => {
  test('(b) an observer with no group state cannot answer: not in the requester tree', async () => {
    const { bob, bobGroup, carolGroup } = await threeMemberGroup('forgery-never-member')
    const mallory = await randomIdentity()

    const { request, ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })
    void request

    const bobBundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const state = await forgeGroupState({
      creator: mallory,
      groupID: bobGroup.groupID,
      anchorExtension: buildCurrentGroupAnchorExtension({ creatorDID: mallory.id }),
      context: engineContext(carolGroup),
      splice: engineKeyPackage(bobBundle.publicPackage),
    })
    const forgedGroupInfo = await exportForged({
      state,
      creator: mallory,
      groupID: bobGroup.groupID,
      context: engineContext(carolGroup),
    })
    const sealed = await sealForgedReply({
      requesterGroup: bobGroup,
      signer: mallory,
      ephemeralPublicKey,
      groupID: bobGroup.groupID,
      requesterDID: bob.id,
      requestID: 'heal-1',
      groupInfo: forgedGroupInfo,
    })

    const opening = openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    await expect(opening).rejects.toThrow(SealedGroupInfoError)
    await expect(opening).rejects.toMatchObject({ reason: 'unauthenticated' })
  })

  test('(a) a current member cannot redirect a healer to a different group', async () => {
    const { carol, bob, bobGroup, carolGroup } = await threeMemberGroup('forgery-wrong-anchor')

    const { ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })
    const bobBundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const state = await forgeGroupState({
      creator: carol,
      groupID: bobGroup.groupID,
      anchorExtension: buildCurrentGroupAnchorExtension({ creatorDID: carol.id }),
      context: engineContext(carolGroup),
      splice: engineKeyPackage(bobBundle.publicPackage),
    })
    const forgedGroupInfo = await exportForged({
      state,
      creator: carol,
      groupID: bobGroup.groupID,
      context: engineContext(carolGroup),
    })
    const sealed = await sealForgedReply({
      requesterGroup: bobGroup,
      signer: carol,
      ephemeralPublicKey,
      groupID: bobGroup.groupID,
      requesterDID: bob.id,
      requestID: 'heal-1',
      groupInfo: forgedGroupInfo,
    })

    const opening = openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    await expect(opening).rejects.toThrow(SealedGroupInfoError)
    await expect(opening).rejects.toMatchObject({ reason: 'group-mismatch' })
  })

  test('(b) a removed member cannot answer, even holding the real anchor and the victim leaf', async () => {
    const { alice, carol, bob, aliceGroup, bobGroup, carolGroup } =
      await threeMemberGroup('forgery-removed-member')

    const carolLeaf = aliceGroup.findMemberLeafIndex(carol.id)
    expect(carolLeaf).toBeDefined()
    const removal = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: carolLeaf as number,
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => removal.carriedTokens,
      message: removal.commitMessage,
    })
    expect(bobGroup.findMemberLeafIndex(carol.id)).toBeUndefined()

    const { ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })

    const realAnchor = readGroupAnchorExtension(bobGroup)
    expect(realAnchor).not.toBeNull()
    if (realAnchor == null) throw new Error('Missing anchor')
    const anchorCopy: GroupExtension = {
      type: GROUP_ANCHOR_EXTENSION_TYPE,
      data: new Uint8Array(realAnchor.data),
    }
    const bobBundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
    const state = await forgeGroupState({
      creator: carol,
      groupID: bobGroup.groupID,
      anchorExtension: anchorCopy,
      context: engineContext(carolGroup),
      splice: engineKeyPackage(bobBundle.publicPackage),
    })
    const forgedGroupInfo = await exportForged({
      state,
      creator: carol,
      groupID: bobGroup.groupID,
      context: engineContext(carolGroup),
    })
    const sealed = await sealForgedReply({
      requesterGroup: bobGroup,
      signer: carol,
      ephemeralPublicKey,
      groupID: bobGroup.groupID,
      requesterDID: bob.id,
      requestID: 'heal-1',
      groupInfo: forgedGroupInfo,
    })

    const opening = openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    await expect(opening).rejects.toThrow(SealedGroupInfoError)
    await expect(opening).rejects.toMatchObject({ reason: 'unauthenticated' })
    void alice
  })

  test('an honest heal still works, and names the responders the fix now refuses', async () => {
    const fixture = createFixture()
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const dave = await randomIdentity()

    const { group: created } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'forgery-availability',
        resolveLedgerEntries: fixture.resolveLedgerEntries,
      }),
    )
    const withBob = await inviteMember({
      fixture,
      admin: created,
      adminIdentity: alice,
      invitee: bob,
    })
    let aliceGroup = withBob.admin
    const bobGroup = withBob.group

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })

    const withDave = await inviteMember({
      fixture,
      admin: aliceGroup,
      adminIdentity: alice,
      invitee: dave,
      others: [],
    })
    aliceGroup = withDave.admin
    const daveGroup = withDave.group

    const honest = await sealGroupInfo({ group: aliceGroup, identity: alice, request })
    const groupInfo = await openSealedGroupInfo({
      group: bobGroup,
      sealed: honest,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    const { commitMessage, group: bobRejoined } = await joinGroupExternal({
      now: Date.now,
      identity: bob,
      groupInfo,
      credential: bobGroup.credential,
      resync: true,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: fixture.resolveLedgerEntries,
      },
    })
    await aliceGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })
    expect(bobRejoined.epoch).toBe(aliceGroup.epoch)
    const traffic = await aliceGroup.encrypt({ plaintext: utf8.encode('welcome back') })
    expect(
      new TextDecoder().decode(
        (await bobRejoined.processMessage({
          resolveCarriedTokens: async () => fixtureCarriedTokens(traffic),
          message: traffic,
        })) as Uint8Array,
      ),
    ).toBe('welcome back')

    const daveRequest = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-2',
    })
    const fromDave = await sealGroupInfo({
      group: daveGroup,
      identity: dave,
      request: daveRequest.request,
    })
    const refusedDave = openSealedGroupInfo({
      group: bobGroup,
      sealed: fromDave,
      requestID: 'heal-2',
      ephemeralPrivateKey: daveRequest.ephemeralPrivateKey,
    })
    await expect(refusedDave).rejects.toMatchObject({ reason: 'unauthenticated' })
  })
})

describe('the attester must be the GroupInfo signer', () => {
  test('a member attesting a GroupInfo signed by another leaf is refused', async () => {
    const { bob, carol, aliceGroup, bobGroup } = await threeMemberGroup('attester-not-signer')
    const { ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })

    const { groupInfo } = await exportGroupInfo({ group: aliceGroup })
    const sealed = await sealForgedReply({
      requesterGroup: bobGroup,
      signer: carol,
      ephemeralPublicKey,
      groupID: bobGroup.groupID,
      requesterDID: bob.id,
      requestID: 'heal-1',
      groupInfo,
    })

    const opening = openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    await expect(opening).rejects.toThrow(SealedGroupInfoError)
    await expect(opening).rejects.toMatchObject({
      reason: 'unauthenticated',
      message: 'responder attestation signer did not sign the GroupInfo',
    })
  })

  test('a member attesting its own GroupInfo is accepted', async () => {
    const { bob, carol, bobGroup, carolGroup } = await threeMemberGroup('attester-is-signer')
    const { ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })

    const { groupInfo } = await exportGroupInfo({ group: carolGroup })
    const sealed = await sealForgedReply({
      requesterGroup: bobGroup,
      signer: carol,
      ephemeralPublicKey,
      groupID: bobGroup.groupID,
      requesterDID: bob.id,
      requestID: 'heal-1',
      groupInfo,
    })

    const opened = await openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    expect(opened).toEqual(groupInfo)
  })
})

describe('a recovery GroupInfo must be canonically encoded', () => {
  async function carolReply(groupID: string, mutate: (groupInfo: Uint8Array) => Uint8Array) {
    const { bob, carol, bobGroup, carolGroup } = await threeMemberGroup(groupID)
    const { ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })
    const groupInfo = mutate((await exportGroupInfo({ group: carolGroup })).groupInfo)
    const sealed = await sealForgedReply({
      requesterGroup: bobGroup,
      signer: carol,
      ephemeralPublicKey,
      groupID: bobGroup.groupID,
      requesterDID: bob.id,
      requestID: 'heal-1',
      groupInfo,
    })
    return {
      groupInfo,
      open: () =>
        openSealedGroupInfo({ group: bobGroup, sealed, requestID: 'heal-1', ephemeralPrivateKey }),
    }
  }

  test('a nonminimal signature length prefix is malformed', async () => {
    const { open } = await carolReply('canonical-nonminimal', (honest) => {
      const signature = honest.subarray(honest.length - 64)
      expect(Array.from(honest.subarray(honest.length - 66, honest.length - 64))).toEqual([
        0x40, 0x40,
      ])
      const out = new Uint8Array(honest.length + 2)
      out.set(honest.subarray(0, honest.length - 66))
      out.set([0x80, 0x00, 0x00, 0x40], honest.length - 66)
      out.set(signature, honest.length - 62)
      return out
    })
    await expect(open()).rejects.toThrow(SealedGroupInfoError)
    await expect(open()).rejects.toMatchObject({ reason: 'malformed' })
  })

  test('trailing bytes after the GroupInfo are malformed', async () => {
    const { open } = await carolReply('canonical-trailing', (honest) => {
      const out = new Uint8Array(honest.length + 1)
      out.set(honest)
      return out
    })
    await expect(open()).rejects.toThrow(SealedGroupInfoError)
    await expect(open()).rejects.toMatchObject({ reason: 'malformed' })
  })

  test('an honest GroupInfo with unknown extensions at length boundaries is accepted', async () => {
    const { bob, carol, bobGroup, carolGroup } = await threeMemberGroup('canonical-extensions')
    const { ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'heal-1',
    })
    const extensions = [63, 64, 16383, 16384].map((length, index) =>
      makeCustomExtension({
        extensionType: 0xf0a0 + index,
        extensionData: new Uint8Array(length).fill(index + 1),
      }),
    )
    const info = await createGroupInfoWithExternalPubAndRatchetTree(
      engineState(carolGroup),
      extensions,
      engineContext(carolGroup).cipherSuite,
    )
    const groupInfo = encode(mlsMessageEncoder, {
      version: protocolVersions.mls10,
      wireformat: wireformats.mls_group_info,
      groupInfo: info,
    })
    const sealed = await sealForgedReply({
      requesterGroup: bobGroup,
      signer: carol,
      ephemeralPublicKey,
      groupID: bobGroup.groupID,
      requesterDID: bob.id,
      requestID: 'heal-1',
      groupInfo,
    })
    const opened = await openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    expect(opened).toEqual(groupInfo)
  })
})
