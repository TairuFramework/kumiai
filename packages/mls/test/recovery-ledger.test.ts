import type { MultiKeyIdentity } from '@kokuin/token'
import { concatBytes } from '@sozai/bytes'
import type { ClientState } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import { XWING_KEM } from '../src/engine/xwing.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import {
  createRecoveryRequest,
  openSealedGroupInfo,
  openSealedLedger,
  RecoveryRequestError,
  SealedGroupInfoError,
  SealedLedgerError,
  sealGroupInfo,
  sealLedger,
} from '../src/recovery.js'
import type { Invite } from '../src/types.js'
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
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: invitee,
  })
  const commit = await commitInvite({
    identity: identityForGroup(admin),
    now: Date.now,
    group: admin,
    keyPackage: bundle.publicPackage,
    invite,
  })
  for (const other of others) {
    await other.processMessage({ message: commit.commitMessage })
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

  const { group: created } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries: fixture.resolveLedgerEntries,
  })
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

function ownLeafPrivateKey(state: ClientState): Uint8Array {
  const key = state.privatePath.privateKeys[state.privatePath.leafIndex * 2]
  if (key == null) throw new Error('client state holds no private key for its own leaf')
  return key
}

type LedgerAADParams = {
  groupID: string
  requesterDID: string
  requestID: string
}

function ledgerAAD({ groupID, requesterDID, requestID }: LedgerAADParams): Uint8Array {
  const utf8 = new TextEncoder()
  const parts = [utf8.encode('kumiai/mls/recovery-ledger-aad/v1')]
  for (const field of [groupID, requesterDID, requestID]) {
    const bytes = utf8.encode(field)
    const framed = new Uint8Array(4 + bytes.length)
    new DataView(framed.buffer).setUint32(0, bytes.length, false)
    framed.set(bytes, 4)
    parts.push(framed)
  }
  return concatBytes(parts)
}

function encodeLedger(tokens: Array<string>): Uint8Array {
  const utf8 = new TextEncoder()
  const encoded = tokens.map((token) => utf8.encode(token))
  const out = new Uint8Array(encoded.reduce((total, bytes) => total + 4 + bytes.length, 4))
  const view = new DataView(out.buffer)
  view.setUint32(0, encoded.length, false)
  let offset = 4
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.length, false)
    out.set(bytes, offset + 4)
    offset += 4 + bytes.length
  }
  return out
}

async function sealLedgerPlaintext(opts: {
  group: GroupHandle
  ephemeralPublicKey: Uint8Array
  requesterDID: string
  requestID: string
  plaintext: Uint8Array
}): Promise<Uint8Array> {
  const { hpke } = engineContext(opts.group).cipherSuite
  const info = new TextEncoder().encode('kumiai/mls/recovery-ledger/v1')
  const aad = ledgerAAD({
    groupID: opts.group.groupID,
    requesterDID: opts.requesterDID,
    requestID: opts.requestID,
  })
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(opts.ephemeralPublicKey),
    opts.plaintext,
    info,
    aad,
  )
  const sealed = new Uint8Array(1 + enc.length + ct.length)
  sealed[0] = 1
  sealed.set(enc, 1)
  sealed.set(ct, 1 + enc.length)
  return sealed
}

describe('sealed ledger gather', () => {
  test('a sealed ledger opens for its requester, in order, and for nobody else', async () => {
    const { bob, aliceGroup, bobGroup, carolGroup } = await threeMemberGroup('ledger-happy')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const expected = await aliceGroup.getLedger()
    expect(expected.length).toBeGreaterThan(0)
    const sealed = await sealLedger({ group: aliceGroup, request })

    await expect(
      openSealedLedger({ group: bobGroup, sealed, requestID: 'req-1', ephemeralPrivateKey }),
    ).resolves.toEqual(expected)

    await expect(
      openSealedLedger({
        group: carolGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(engineState(carolGroup)),
      }),
    ).rejects.toThrow(SealedLedgerError)

    await expect(
      openSealedLedger({
        group: aliceGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(engineState(aliceGroup)),
      }),
    ).rejects.toThrow(SealedLedgerError)
    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(engineState(bobGroup)),
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })
  })

  test('the hub holds every input but the key, and the ledger stays shut', async () => {
    const { bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-hub')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const ledger = await aliceGroup.getLedger()
    const sealed = await sealLedger({ group: aliceGroup, request })

    const { hpke } = engineContext(aliceGroup).cipherSuite
    const info = new TextEncoder().encode('kumiai/mls/recovery-ledger/v1')
    const aad = ledgerAAD({ groupID: bobGroup.groupID, requesterDID: bob.id, requestID: 'req-1' })
    const enc = sealed.slice(1, 1 + XWING_KEM.encLength)
    const ct = sealed.slice(1 + XWING_KEM.encLength)
    const hubKeyPair = await hpke.generateKeyPair()
    await expect(hpke.open(hubKeyPair.privateKey, enc, ct, info, aad)).rejects.toThrow()

    await expect(
      hpke.open(await hpke.importPrivateKey(ephemeralPrivateKey), enc, ct, info, aad),
    ).resolves.toBeInstanceOf(Uint8Array)

    const wire = new TextDecoder().decode(sealed)
    for (const token of ledger) expect(wire).not.toContain(token)
  })

  test('a sealed GroupInfo does not open as a ledger, and a sealed ledger does not open as a GroupInfo', async () => {
    const { alice, bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-domain')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const sealedGroupInfo = await sealGroupInfo({ group: aliceGroup, identity: alice, request })
    const ledger = await aliceGroup.getLedger()
    const sealedLedger = await sealLedger({ group: aliceGroup, request })

    const asLedger = openSealedLedger({
      group: bobGroup,
      sealed: sealedGroupInfo,
      requestID: 'req-1',
      ephemeralPrivateKey,
    })
    await expect(asLedger).rejects.toThrow(SealedLedgerError)
    await expect(asLedger).rejects.toMatchObject({ reason: 'not-for-me' })

    const asGroupInfo = openSealedGroupInfo({
      group: bobGroup,
      sealed: sealedLedger,
      requestID: 'req-1',
      ephemeralPrivateKey,
    })
    await expect(asGroupInfo).rejects.toThrow(SealedGroupInfoError)
    await expect(asGroupInfo).rejects.toMatchObject({ reason: 'not-for-me' })

    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed: sealedLedger,
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).resolves.toEqual(ledger)
    await expect(
      openSealedGroupInfo({
        group: bobGroup,
        sealed: sealedGroupInfo,
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).resolves.toBeInstanceOf(Uint8Array)
  })

  test('a requester with no leaf in the current tree is refused the ledger', async () => {
    const { carol, aliceGroup, bobGroup, carolGroup } = await threeMemberGroup('ledger-roster')

    const outsider = await randomIdentity()
    const { group: outsiderGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: outsider,
      groupID: 'ledger-roster',
    })
    const outsiderRequest = await createRecoveryRequest({
      group: outsiderGroup,
      identity: outsider,
      requestID: 'req-1',
    })
    const refusal = sealLedger({
      group: aliceGroup,
      request: outsiderRequest.request,
    })
    await expect(refusal).rejects.toThrow(RecoveryRequestError)
    await expect(refusal).rejects.toMatchObject({ reason: 'not-a-member' })

    const carolLeaf = aliceGroup.findMemberLeafIndex(carol.id)
    expect(carolLeaf).toBeDefined()
    const removal = await removeMember({
      identity: identityForGroup(aliceGroup),
      group: aliceGroup,
      leafIndex: carolLeaf as number,
    })
    const carolRequest = await createRecoveryRequest({
      group: carolGroup,
      identity: carol,
      requestID: 'req-2',
    })
    await expect(
      sealLedger({ group: removal.newGroup, request: carolRequest.request }),
    ).rejects.toMatchObject({ reason: 'not-a-member' })

    await expect(
      sealLedger({ group: bobGroup, request: carolRequest.request }),
    ).resolves.toBeInstanceOf(Uint8Array)
    await bobGroup.processMessage({ message: removal.commitMessage })
    await expect(
      sealLedger({ group: bobGroup, request: carolRequest.request }),
    ).rejects.toMatchObject({ reason: 'not-a-member' })

    await expect(sealLedger({ group: aliceGroup, request: 'not-a-token' })).rejects.toMatchObject({
      reason: 'unverified',
    })
    const { group: elsewhere } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: outsider,
      groupID: 'ledger-roster-other',
    })
    const elsewhereRequest = await createRecoveryRequest({
      group: elsewhere,
      identity: outsider,
      requestID: 'req-3',
    })
    await expect(
      sealLedger({ group: aliceGroup, request: elsewhereRequest.request }),
    ).rejects.toMatchObject({ reason: 'group-mismatch' })
  })

  test('a reply sealed for one request does not open for another', async () => {
    const { bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-request')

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
    const sealed = await sealLedger({ group: aliceGroup, request: first.request })

    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed,
        requestID: 'req-2',
        ephemeralPrivateKey: first.ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })

    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: second.ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })
  })

  test('an empty ledger seals and opens as an empty ledger', async () => {
    const alice = await randomIdentity()
    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'ledger-empty',
    })
    expect(await aliceGroup.getLedger()).toEqual([])

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: aliceGroup,
      identity: alice,
      requestID: 'req-1',
    })
    const sealed = await sealLedger({ group: aliceGroup, request })
    await expect(
      openSealedLedger({ group: aliceGroup, sealed, requestID: 'req-1', ephemeralPrivateKey }),
    ).resolves.toEqual([])
  })

  test('a truncated or unversioned reply is malformed, not silently ignored', async () => {
    const { bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-frame')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const sealed = await sealLedger({ group: aliceGroup, request })

    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed: sealed.slice(0, 20),
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'malformed' })

    const wrongVersion = sealed.slice()
    wrongVersion[0] = 2
    await expect(
      openSealedLedger({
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
      openSealedLedger({
        group: bobGroup,
        sealed: flipped,
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })
  })

  test('a responder seals only its own ledger, never one handed in for another group', async () => {
    const { bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-cross-a')

    const groupB = await threeMemberGroup('ledger-cross-b')
    const bLedger = await groupB.aliceGroup.getLedger()
    const aLedger = await aliceGroup.getLedger()
    expect(aLedger.length).toBeGreaterThan(0)
    expect(bLedger).not.toEqual(aLedger)

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const sealed = await sealLedger({ group: aliceGroup, request })
    const opened = await openSealedLedger({
      group: bobGroup,
      sealed,
      requestID: 'req-1',
      ephemeralPrivateKey,
    })

    expect(opened).toEqual(aLedger)
    expect(opened).not.toEqual(bLedger)
  })

  test('a corrupt retained ephemeral key is a loud host fault, not not-for-me', async () => {
    const { bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-corrupt-key')

    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const sealed = await sealLedger({ group: aliceGroup, request })

    const loud = openSealedLedger({
      group: bobGroup,
      sealed,
      requestID: 'req-1',
      ephemeralPrivateKey: ephemeralPrivateKey.slice(0, 20),
    })
    await expect(loud).rejects.toThrow(/retained ephemeral private key must be/)
    const err = await loud.catch((error: unknown) => error)
    expect(err).not.toBeInstanceOf(SealedLedgerError)
    expect((err as { reason?: unknown }).reason).toBeUndefined()

    const other = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-2',
    })
    expect(other.ephemeralPrivateKey.length).toBe(ephemeralPrivateKey.length)
    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: other.ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })
  })

  test('trailing bytes after the last ledger token are malformed, not silently accepted', async () => {
    const { bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-trailing')

    const { ephemeralPublicKey, ephemeralPrivateKey } = await createRecoveryRequest({
      group: bobGroup,
      identity: bob,
      requestID: 'req-1',
    })
    const tokens = await aliceGroup.getLedger()

    const body = encodeLedger(tokens)
    const withTrailing = new Uint8Array(body.length + 1)
    withTrailing.set(body)
    withTrailing[body.length] = 0x00
    const sealedTrailing = await sealLedgerPlaintext({
      group: aliceGroup,
      ephemeralPublicKey,
      requesterDID: bob.id,
      requestID: 'req-1',
      plaintext: withTrailing,
    })
    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed: sealedTrailing,
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'malformed' })

    const sealedClean = await sealLedgerPlaintext({
      group: aliceGroup,
      ephemeralPublicKey,
      requesterDID: bob.id,
      requestID: 'req-1',
      plaintext: body,
    })
    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed: sealedClean,
        requestID: 'req-1',
        ephemeralPrivateKey,
      }),
    ).resolves.toEqual(tokens)
  })
})

test('the recovery opener retains the authenticated reply ledger and signer', async () => {
  const recovery = await import('../src/recovery.js')
  const { alice, bob, aliceGroup, bobGroup } = await threeMemberGroup('reply-ledger')
  const { request, ephemeralPrivateKey } = await createRecoveryRequest({
    group: bobGroup,
    identity: bob,
    requestID: 'reply-ledger',
  })
  const sealed = await sealGroupInfo({ group: aliceGroup, identity: alice, request })
  expect(typeof recovery.openRecoveryGroupInfo).toBe('function')
  const opened = await recovery.openRecoveryGroupInfo({
    group: bobGroup,
    sealed,
    requestID: 'reply-ledger',
    ephemeralPrivateKey,
  })
  expect(opened.signer).toBe(alice.id)
  expect(opened.groupInfo).toEqual(
    await openSealedGroupInfo({
      group: bobGroup,
      sealed,
      requestID: 'reply-ledger',
      ephemeralPrivateKey,
    }),
  )
})

test('a lifecycle reply authenticates the complete ordered ledger', async () => {
  const { pipelineGroup } = await import('./fixtures/lifecycle-pipeline.js')
  const { commitLedgerEntries } = await import('../src/group.js')
  const { signLedgerEntry } = await import('../src/ledger.js')
  const { openRecoveryGroupInfo } = await import('../src/recovery.js')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const { group, identity } = await pipelineGroup()
    const token = await signLedgerEntry({
      identity,
      entry: {
        groupID: group.groupID,
        type: 'note',
        subject: identity.id,
        value: 'reply-ledger-entry',
      },
    })
    const responder = (
      await commitLedgerEntries({ identity: identityForGroup(group), group, tokens: [token] })
    ).newGroup
    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group,
      identity,
      requestID: 'authenticated-ledger',
    })
    const sealed = await sealGroupInfo({ group: responder, identity, request })
    const opened = await openRecoveryGroupInfo({
      group,
      sealed,
      requestID: 'authenticated-ledger',
      ephemeralPrivateKey,
    })
    expect(opened.ledger).toEqual(responder.ledgerTokens)
    expect(opened.signer).toBe(identity.id)
    const { hpke } = engineContext(group).cipherSuite
    const aad = ledgerAAD({
      groupID: group.groupID,
      requesterDID: identity.id,
      requestID: 'authenticated-ledger',
    })
    const domain = new TextEncoder().encode('kumiai/mls/recovery-ledger-aad/v1')
    const infoAAD = concatBytes([
      new TextEncoder().encode('kumiai/mls/recovery-aad/v1'),
      aad.slice(domain.length),
    ])
    const info = new TextEncoder().encode('kumiai/mls/recovery/v1')
    const plaintext = await hpke.open(
      await hpke.importPrivateKey(ephemeralPrivateKey),
      sealed.slice(1, 1 + XWING_KEM.encLength),
      sealed.slice(1 + XWING_KEM.encLength),
      info,
      infoAAD,
    )
    const tampered = plaintext.slice()
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1
    const parsed = JSON.parse(
      new TextDecoder().decode(Buffer.from(request.split('.')[1] ?? '', 'base64url')),
    ) as { ephemeralKey: string }
    const { decodeMultibase } = await import('@kokuin/token')
    const forged = await hpke.seal(
      await hpke.importPublicKey(decodeMultibase(parsed.ephemeralKey)),
      tampered,
      info,
      infoAAD,
    )
    const reply = concatBytes([new Uint8Array([1]), forged.enc, forged.ct])
    await expect(
      openRecoveryGroupInfo({
        group,
        sealed: reply,
        requestID: 'authenticated-ledger',
        ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'unauthenticated' })
  } finally {
    clock.mockRestore()
  }
})

test('a lifecycle reply with a valid ledger is refused when the attester did not sign the GroupInfo', async () => {
  const { pipelineGroup } = await import('./fixtures/lifecycle-pipeline.js')
  const { openRecoveryGroupInfo, RECOVERY_GROUPINFO_TYPE } = await import('../src/recovery.js')
  const { decodeMultibase, encodeMultibase, stringifyToken } = await import('@kokuin/token')
  const { sha256 } = await import('@noble/hashes/sha2.js')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const { group, identity } = await pipelineGroup()
    const requestID = 'lifecycle-attester'
    const { request, ephemeralPrivateKey } = await createRecoveryRequest({
      group,
      identity,
      requestID,
    })
    const honest = await sealGroupInfo({ group, identity, request })
    await expect(
      openRecoveryGroupInfo({ group, sealed: honest, requestID, ephemeralPrivateKey }),
    ).resolves.toMatchObject({ signer: identity.id })

    const { hpke } = engineContext(group).cipherSuite
    const utf8 = new TextEncoder()
    const aad = ledgerAAD({ groupID: group.groupID, requesterDID: identity.id, requestID })
    const infoAAD = concatBytes([
      utf8.encode('kumiai/mls/recovery-aad/v1'),
      aad.slice(utf8.encode('kumiai/mls/recovery-ledger-aad/v1').length),
    ])
    const info = utf8.encode('kumiai/mls/recovery/v1')
    const plaintext = await hpke.open(
      await hpke.importPrivateKey(ephemeralPrivateKey),
      honest.slice(1, 1 + XWING_KEM.encLength),
      honest.slice(1 + XWING_KEM.encLength),
      info,
      infoAAD,
    )
    const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)
    const tokenLength = view.getUint32(0, false)
    const groupInfoLength = view.getUint32(4 + tokenLength, false)
    const groupInfo = plaintext.slice(8 + tokenLength, 8 + tokenLength + groupInfoLength)
    const ledger = plaintext.slice(8 + tokenLength + groupInfoLength)

    const other = await randomIdentity()
    const token = utf8.encode(
      stringifyToken(
        await other.signAuthorityToken({
          payload: {
            type: RECOVERY_GROUPINFO_TYPE,
            groupID: group.groupID,
            requestID,
            groupInfoDigest: encodeMultibase(sha256(groupInfo)),
            ledgerDigest: encodeMultibase(sha256(ledger)),
          },
          embedLongForm: true,
        }),
      ),
    )
    const framed = new Uint8Array(8 + token.length + groupInfo.length + ledger.length)
    const framedView = new DataView(framed.buffer)
    framedView.setUint32(0, token.length, false)
    framed.set(token, 4)
    framedView.setUint32(4 + token.length, groupInfo.length, false)
    framed.set(groupInfo, 8 + token.length)
    framed.set(ledger, 8 + token.length + groupInfo.length)

    const parsed = JSON.parse(
      new TextDecoder().decode(Buffer.from(request.split('.')[1] ?? '', 'base64url')),
    ) as { ephemeralKey: string }
    const forged = await hpke.seal(
      await hpke.importPublicKey(decodeMultibase(parsed.ephemeralKey)),
      framed,
      info,
      infoAAD,
    )
    const reply = concatBytes([new Uint8Array([1]), forged.enc, forged.ct])
    await expect(
      openRecoveryGroupInfo({ group, sealed: reply, requestID, ephemeralPrivateKey }),
    ).rejects.toMatchObject({
      reason: 'unauthenticated',
      message: 'responder attestation signer did not sign the GroupInfo',
    })
  } finally {
    clock.mockRestore()
  }
})
