import { encodeMultibase, type MultiKeyIdentity, stringifyToken } from '@kokuin/token'
import { concatBytes } from '@sozai/bytes'
import { type ClientState, nodeTypes } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { XWING_KEM } from '../src/engine/xwing.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  inspectGroupInfo,
  joinGroupExternal,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import {
  createRecoveryRequest,
  openSealedGroupInfo,
  RecoveryRequestError,
  SealedGroupInfoError,
  sealGroupInfo,
  verifyRecoveryRequest,
} from '../src/recovery.js'
import type { Invite } from '../src/types.js'
import { fixtureCarriedTokens, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineState } from './fixtures/engine.js'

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

function leafPublicKey(state: ClientState, leafIndex: number): Uint8Array {
  const node = state.ratchetTree[leafIndex * 2]
  if (node == null || node.nodeType !== nodeTypes.leaf) {
    throw new Error(`no leaf node at leaf index ${leafIndex}`)
  }
  return node.leaf.hpkePublicKey
}

function ownLeafPrivateKey(state: ClientState): Uint8Array {
  const key = state.privatePath.privateKeys[state.privatePath.leafIndex * 2]
  if (key == null) throw new Error('client state holds no private key for its own leaf')
  return key
}

function tamperPayload(token: string, edit: (payload: Record<string, unknown>) => void): string {
  const [header, payload, signature] = token.split('.')
  const decoded = JSON.parse(Buffer.from(payload as string, 'base64url').toString('utf8'))
  edit(decoded)
  const forged = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url')
  expect(forged).not.toBe(payload)
  return [header, forged, signature].join('.')
}

type RecoveryAADParams = {
  groupID: string
  requesterDID: string
  requestID: string
}

function recoveryAAD({ groupID, requesterDID, requestID }: RecoveryAADParams): Uint8Array {
  const utf8 = new TextEncoder()
  const parts = [utf8.encode('kumiai/mls/recovery-aad/v1')]
  for (const field of [groupID, requesterDID, requestID]) {
    const bytes = utf8.encode(field)
    const framed = new Uint8Array(4 + bytes.length)
    new DataView(framed.buffer).setUint32(0, bytes.length, false)
    framed.set(bytes, 4)
    parts.push(framed)
  }
  return concatBytes(parts)
}

describe('sealed GroupInfo recovery', () => {
  test('a sealed reply opens for its requester and feeds joinGroupExternal unchanged', async () => {
    const { fixture, alice, bob, aliceGroup, bobGroup } = await threeMemberGroup('recovery-happy')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })

    expect((await verifyRecoveryRequest({ token: request })).delegateKey).toBeNull()

    const sealed = await sealGroupInfo({ group: aliceGroup, identity: alice, request })
    const groupInfo = await openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'req-1',
      ephemeralPrivateKey,
    })

    const inspected = inspectGroupInfo(groupInfo)
    expect(inspected.epoch).toBe(aliceGroup.epoch)
    expect(inspected.treeHash).toEqual(aliceGroup.treeHash)
    expect(groupInfo).toEqual((await exportGroupInfo({ group: aliceGroup })).groupInfo)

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
    expect(aliceGroup.epoch).toBe(bobRejoined.epoch)

    const message = await aliceGroup.encrypt({
      plaintext: new TextEncoder().encode('back in the group'),
    })
    const received = await bobRejoined.processMessage({ message })
    expect(new TextDecoder().decode(received as Uint8Array)).toBe('back in the group')
  })

  test('a sealed reply does not open for another member, or for a non-member holding the bytes', async () => {
    const { alice, bob, carol, aliceGroup, bobGroup, carolGroup } =
      await threeMemberGroup('recovery-others')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const sealed = await sealGroupInfo({ group: aliceGroup, identity: alice, request })

    await expect(
      openSealedGroupInfo({
        group: carolGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(engineState(carolGroup)),
      }),
    ).rejects.toThrow(SealedGroupInfoError)

    await expect(
      openSealedGroupInfo({
        group: aliceGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(engineState(aliceGroup)),
      }),
    ).rejects.toThrow(SealedGroupInfoError)

    await expect(
      openSealedGroupInfo({
        group: bobGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(engineState(bobGroup)),
      }),
    ).rejects.toThrow(SealedGroupInfoError)

    const { hpke } = engineContext(aliceGroup).cipherSuite
    const info = new TextEncoder().encode('kumiai/mls/recovery/v1')
    const aad = recoveryAAD({ groupID: bobGroup.groupID, requesterDID: bob.id, requestID: 'req-1' })
    const enc = sealed.slice(1, 1 + XWING_KEM.encLength)
    const ct = sealed.slice(1 + XWING_KEM.encLength)
    const hubKeyPair = await hpke.generateKeyPair()
    await expect(hpke.open(hubKeyPair.privateKey, enc, ct, info, aad)).rejects.toThrow()

    await expect(
      hpke.open(await hpke.importPrivateKey(ephemeralPrivateKey), enc, ct, info, aad),
    ).resolves.toBeInstanceOf(Uint8Array)

    await expect(
      openSealedGroupInfo({ group: bobGroup, sealed, requestID: 'req-1', ephemeralPrivateKey }),
    ).resolves.toBeInstanceOf(Uint8Array)

    const carolRequest = await createRecoveryRequest({
      group: carolGroup,
      identity: carol,
      requestID: 'req-2',
    })
    await expect(
      sealGroupInfo({ group: aliceGroup, identity: alice, request: carolRequest.request }),
    ).resolves.toBeInstanceOf(Uint8Array)
  })

  test('a reply replayed at another member does not open, even with the ephemeral key', async () => {
    const { alice, bob, aliceGroup, bobGroup, carolGroup } =
      await threeMemberGroup('recovery-replay-member')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const sealed = await sealGroupInfo({ group: aliceGroup, identity: alice, request })

    const replayed = openSealedGroupInfo({
      group: carolGroup,
      sealed,
      requestID: 'req-1',
      ephemeralPrivateKey,
    })
    await expect(replayed).rejects.toThrow(SealedGroupInfoError)
    await expect(replayed).rejects.toMatchObject({ reason: 'not-for-me' })
  })

  test('a reply sealed for one request does not open for another', async () => {
    const { alice, bob, aliceGroup, bobGroup } = await threeMemberGroup('recovery-replay-request')

    const first = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const second = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-2',
    })
    const sealedForFirst = await sealGroupInfo({
      group: aliceGroup,
      identity: alice,
      request: first.request,
    })

    const wrongRequest = openSealedGroupInfo({
      group: bobGroup,
      sealed: sealedForFirst,
      requestID: 'req-2',
      ephemeralPrivateKey: first.ephemeralPrivateKey,
    })
    await expect(wrongRequest).rejects.toMatchObject({ reason: 'not-for-me' })

    await expect(
      openSealedGroupInfo({
        group: bobGroup,
        sealed: sealedForFirst,
        requestID: 'req-1',
        ephemeralPrivateKey: second.ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })

    const sealedForSecond = await sealGroupInfo({
      group: aliceGroup,
      identity: alice,
      request: second.request,
    })
    await expect(
      openSealedGroupInfo({
        group: bobGroup,
        sealed: sealedForSecond,
        requestID: 'req-2',
        ephemeralPrivateKey: second.ephemeralPrivateKey,
      }),
    ).resolves.toBeInstanceOf(Uint8Array)
  })

  test('a request signed for another group is refused', async () => {
    const { alice, aliceGroup } = await threeMemberGroup('recovery-group-a')

    const mallory = await randomIdentity()
    const { group: otherGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: mallory,
        groupID: 'recovery-group-b',
      }),
    )
    const { request } = await createRecoveryRequest({
      group: otherGroup,
      identity: mallory,
      requestID: 'req-1',
    })

    const refusal = sealGroupInfo({ group: aliceGroup, identity: alice, request })
    await expect(refusal).rejects.toThrow(RecoveryRequestError)
    await expect(refusal).rejects.toMatchObject({ reason: 'group-mismatch' })
  })

  test('a requester with no leaf in the current tree is refused', async () => {
    const { alice, bob, carol, aliceGroup, bobGroup, carolGroup } =
      await threeMemberGroup('recovery-roster')

    const outsider = await randomIdentity()
    const { group: outsiderGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: outsider,
        groupID: 'recovery-roster',
      }),
    )
    const outsiderRequest = await createRecoveryRequest({
      group: outsiderGroup,
      identity: outsider,
      requestID: 'req-1',
    })
    const outsiderRefusal = sealGroupInfo({
      group: aliceGroup,
      identity: alice,
      request: outsiderRequest.request,
    })
    await expect(outsiderRefusal).rejects.toThrow(RecoveryRequestError)
    await expect(outsiderRefusal).rejects.toMatchObject({ reason: 'not-a-member' })

    const carolLeaf = aliceGroup.findMemberLeafIndex(carol.id)
    expect(carolLeaf).toBeDefined()
    const removal = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: carolLeaf as number,
    })
    expect(removal.newGroup.findMemberLeafIndex(carol.id)).toBeUndefined()

    const carolRequest = await createRecoveryRequest({
      group: carolGroup,
      identity: carol,
      requestID: 'req-2',
    })
    const removedRefusal = sealGroupInfo({
      group: removal.newGroup,
      identity: alice,
      request: carolRequest.request,
    })
    await expect(removedRefusal).rejects.toThrow(RecoveryRequestError)
    await expect(removedRefusal).rejects.toMatchObject({ reason: 'not-a-member' })

    await expect(
      sealGroupInfo({ group: bobGroup, identity: bob, request: carolRequest.request }),
    ).resolves.toBeInstanceOf(Uint8Array)
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => removal.carriedTokens,
      message: removal.commitMessage,
    })
    await expect(
      sealGroupInfo({ group: bobGroup, identity: bob, request: carolRequest.request }),
    ).rejects.toMatchObject({ reason: 'not-a-member' })
  })

  test('a request with a bad signature is refused', async () => {
    const { alice, bob, aliceGroup, bobGroup } = await threeMemberGroup('recovery-signature')

    const { request } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })

    const rewritten = tamperPayload(request, (payload) => {
      payload.requestID = 'req-2'
    })
    await expect(
      sealGroupInfo({ group: aliceGroup, identity: alice, request: rewritten }),
    ).rejects.toMatchObject({
      reason: 'unverified',
    })

    const { hpke } = engineContext(aliceGroup).cipherSuite
    const attackerKeyPair = await hpke.generateKeyPair()
    const attackerKey = await hpke.exportPublicKey(attackerKeyPair.publicKey)
    const substituted = tamperPayload(request, (payload) => {
      payload.ephemeralKey = encodeMultibase(attackerKey)
    })
    await expect(
      sealGroupInfo({ group: aliceGroup, identity: alice, request: substituted }),
    ).rejects.toMatchObject({
      reason: 'unverified',
    })

    const mallory = await randomIdentity()
    const { group: malloryGroup } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: mallory,
        groupID: 'recovery-signature',
      }),
    )
    const malloryRequest = await createRecoveryRequest({
      group: malloryGroup,
      identity: mallory,
      requestID: 'req-3',
    })
    const impersonated = tamperPayload(malloryRequest.request, (payload) => {
      payload.iss = bob.id
    })
    await expect(
      sealGroupInfo({ group: aliceGroup, identity: alice, request: impersonated }),
    ).rejects.toMatchObject({
      reason: 'unverified',
    })

    await expect(
      sealGroupInfo({ group: aliceGroup, identity: alice, request: 'not-a-token' }),
    ).rejects.toMatchObject({ reason: 'unverified' })
  })

  test('a truncated or unversioned reply is malformed, not silently ignored', async () => {
    const { alice, bob, aliceGroup, bobGroup } = await threeMemberGroup('recovery-frame')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const sealed = await sealGroupInfo({ group: aliceGroup, identity: alice, request })

    await expect(
      openSealedGroupInfo({
        group: bobGroup,
        sealed: sealed.slice(0, 20),
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'malformed' })

    const wrongVersion = sealed.slice()
    wrongVersion[0] = 2
    await expect(
      openSealedGroupInfo({
        group: bobGroup,
        sealed: wrongVersion,
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'malformed' })

    const flipped = sealed.slice()
    // biome-ignore lint/style/noNonNullAssertion: index is within bounds
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 0xff
    await expect(
      openSealedGroupInfo({
        group: bobGroup,
        sealed: flipped,
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })
  })

  test('a peer whose own commit was accepted and then lost recovers from a sealed reply', async () => {
    const fixture = createFixture()
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const dave = await randomIdentity()

    const { group: created } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: alice,
        groupID: 'recovery-stranded',
        resolveLedgerEntries: fixture.resolveLedgerEntries,
      }),
    )
    const { admin: aliceGroup, group: bobGroup } = await inviteMember({
      fixture,
      admin: created,
      adminIdentity: alice,
      invitee: bob,
    })

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: dave.id,
      permission: 'member',
    })
    fixture.publish(invite)
    const daveBundle = await createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: dave }),
    )
    const accepted = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: daveBundle.publicPackage,
      invite,
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => accepted.carriedTokens,
      message: accepted.commitMessage,
    })
    expect(bobGroup.epoch).toBe(2n)
    expect(aliceGroup.epoch).toBe(1n)

    const aliceLeaf = bobGroup.findMemberLeafIndex(alice.id)
    expect(aliceLeaf).toBeDefined()

    const staleLeafPrivateKey = ownLeafPrivateKey(engineState(aliceGroup))
    const treeLeafPublicKey = leafPublicKey(engineState(bobGroup), aliceLeaf as number)
    expect(treeLeafPublicKey).not.toEqual(
      leafPublicKey(engineState(aliceGroup), aliceLeaf as number),
    )

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: aliceGroup,
      identity: alice,
      requestID: 'heal-1',
    })
    const sealed = await sealGroupInfo({ group: bobGroup, identity: bob, request })

    await expect(
      openSealedGroupInfo({
        group: aliceGroup,
        sealed,
        requestID: 'heal-1',
        ephemeralPrivateKey: staleLeafPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })

    const groupInfo = await openSealedGroupInfo({
      group: aliceGroup,
      sealed,
      requestID: 'heal-1',
      ephemeralPrivateKey,
    })
    expect(inspectGroupInfo(groupInfo).epoch).toBe(bobGroup.epoch)

    const { commitMessage, group: aliceRejoined } = await joinGroupExternal({
      now: Date.now,
      identity: alice,
      groupInfo,
      credential: aliceGroup.credential,
      resync: true,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: fixture.resolveLedgerEntries,
      },
    })
    await bobGroup.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(commitMessage),
      message: commitMessage,
    })
    expect(bobGroup.epoch).toBe(3n)
    expect(aliceRejoined.epoch).toBe(bobGroup.epoch)
    expect(aliceRejoined.treeHash).toEqual(bobGroup.treeHash)

    const fromBob = await bobGroup.encrypt({ plaintext: new TextEncoder().encode('you are back') })
    expect(
      new TextDecoder().decode(
        (await aliceRejoined.processMessage({
          resolveCarriedTokens: async () => fixtureCarriedTokens(fromBob),
          message: fromBob,
        })) as Uint8Array,
      ),
    ).toBe('you are back')
    const fromAlice = await aliceRejoined.encrypt({ plaintext: new TextEncoder().encode('thanks') })
    expect(
      new TextDecoder().decode(
        (await bobGroup.processMessage({
          resolveCarriedTokens: async () => fixtureCarriedTokens(fromAlice),
          message: fromAlice,
        })) as Uint8Array,
      ),
    ).toBe('thanks')
  })
})

test.each([false, true])(
  'a recovery request asks everyone only when requested: %s',
  async (asksEveryone) => {
    const { bob, bobGroup } = await threeMemberGroup('asks-everyone')
    const { request } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'asks-everyone',
      ...(asksEveryone ? { asksEveryone: true as const } : {}),
    })
    const verified = await verifyRecoveryRequest({ token: request })
    expect(verified.asksEveryone).toBe(asksEveryone ? true : undefined)
    const payload = JSON.parse(
      Buffer.from(request.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>
    expect(Object.hasOwn(payload, 'asksEveryone')).toBe(asksEveryone)
  },
)

test.each([false, null, 0, 'true'])(
  'a signed non-true asksEveryone field is malformed: %s',
  async (asksEveryone) => {
    const { bob, bobGroup } = await threeMemberGroup('invalid-asks-everyone')
    const { request } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'invalid-everyone',
    })
    const payload = JSON.parse(
      Buffer.from(request.split('.')[1] ?? '', 'base64url').toString('utf8'),
    ) as Record<string, unknown>
    const signed = await identityForGroup(bobGroup).signAuthorityToken({
      payload: { ...payload, asksEveryone },
    })
    await expect(verifyRecoveryRequest({ token: stringifyToken(signed) })).rejects.toMatchObject({
      reason: 'malformed',
    })
  },
)
