import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { concatBytes } from '@noble/hashes/utils.js'
import type { ClientState } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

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

// ---------------------------------------------------------------------------
// Fixtures — the same three-member group the GroupInfo rendezvous is tested on.
// ---------------------------------------------------------------------------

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

async function inviteMember(
  fixture: Fixture,
  admin: GroupHandle,
  adminIdentity: OwnIdentity,
  invitee: OwnIdentity,
  others: Array<GroupHandle> = [],
): Promise<{ admin: GroupHandle; group: GroupHandle }> {
  const { invite } = await createInvite({
    group: admin,
    identity: adminIdentity,
    recipientDID: invitee.id,
    permission: 'member',
  })
  fixture.publish(invite)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: invitee })
  const commit = await commitInvite({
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
    ratchetTree: commit.newGroup.state.ratchetTree,
    options: { resolveLedgerEntries: fixture.resolveLedgerEntries },
  })
  return { admin: commit.newGroup, group }
}

async function threeMemberGroup(groupID: string) {
  const fixture = createFixture()
  const alice = randomIdentity()
  const bob = randomIdentity()
  const carol = randomIdentity()

  const { group: created } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries: fixture.resolveLedgerEntries,
  })
  const withBob = await inviteMember(fixture, created, alice, bob)
  const withCarol = await inviteMember(fixture, withBob.admin, alice, carol, [withBob.group])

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

/** The private half of a member's own leaf key — held only in its own state. */
function ownLeafPrivateKey(state: ClientState): Uint8Array {
  const key = state.privatePath.privateKeys[state.privatePath.leafIndex * 2]
  if (key == null) throw new Error('client state holds no private key for its own leaf')
  return key
}

/** The AAD a sealed LEDGER reply is bound to, rebuilt independently of the implementation —
 *  the ledger's own domain separator, then each field length-framed. Lets a test hold
 *  everything a responder held except the ephemeral private key. */
function ledgerAAD(groupID: string, requesterDID: string, requestID: string): Uint8Array {
  const utf8 = new TextEncoder()
  const parts = [utf8.encode('kumiai/mls/recovery-ledger-aad/v1')]
  for (const field of [groupID, requesterDID, requestID]) {
    const bytes = utf8.encode(field)
    const framed = new Uint8Array(4 + bytes.length)
    new DataView(framed.buffer).setUint32(0, bytes.length, false)
    framed.set(bytes, 4)
    parts.push(framed)
  }
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Frame a ledger token list exactly as recovery.ts does — `[count(4)][ (len(4)|token)... ]`,
 *  big-endian — so a test can build a plaintext with, or without, trailing garbage. */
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

/** Seal an ARBITRARY plaintext to a request's ephemeral key over the ledger domain — the
 *  way a responder (or a forger) would, letting a test frame a plaintext the primitive
 *  never would, e.g. one with trailing bytes past the last token. */
async function sealLedgerPlaintext(opts: {
  group: GroupHandle
  ephemeralPublicKey: Uint8Array
  requesterDID: string
  requestID: string
  plaintext: Uint8Array
}): Promise<Uint8Array> {
  const { hpke } = opts.group.context.cipherSuite
  const info = new TextEncoder().encode('kumiai/mls/recovery-ledger/v1')
  const aad = ledgerAAD(opts.group.groupID, opts.requesterDID, opts.requestID)
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(opts.ephemeralPublicKey),
    opts.plaintext,
    info,
    aad,
  )
  const sealed = new Uint8Array(1 + enc.length + ct.length)
  sealed[0] = 1 // SEALED_LEDGER_VERSION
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
    // The responder seals its OWN ledger, read from the handle — never a list handed in.
    const expected = await aliceGroup.getLedger()
    expect(expected.length).toBeGreaterThan(0)
    const sealed = await sealLedger({ group: aliceGroup, request })

    // The order comes back as it went in: the head is a chain digest, so a permuted list of
    // the same tokens folds to a different head and the caller's head check rejects it.
    await expect(
      openSealedLedger({ group: bobGroup, sealed, requestID: 'req-1', ephemeralPrivateKey }),
    ).resolves.toEqual(expected)

    // Another member, holding her own keys — her MLS leaf private key is the closest thing to
    // a "group key" she has — opens nothing.
    await expect(
      openSealedLedger({
        group: carolGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(carolGroup.state),
      }),
    ).rejects.toThrow(SealedLedgerError)

    // Neither does the responder that sealed it, nor the requester's own leaf key — the key a
    // leaf-sealing design would have used. The reply is bound to the ephemeral key alone.
    await expect(
      openSealedLedger({
        group: aliceGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(aliceGroup.state),
      }),
    ).rejects.toThrow(SealedLedgerError)
    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed,
        requestID: 'req-1',
        ephemeralPrivateKey: ownLeafPrivateKey(bobGroup.state),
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

    // The hub holds no group state, so it cannot even form the call: it attacks the bytes.
    // Every input it could actually have is granted to it — the request rides the wire in the
    // clear, so the group id, the requester's DID and the request id are all known to it, and
    // it rebuilds the exact AAD and info the responder used. Only the ephemeral private key is
    // missing, and that is enough.
    const { hpke } = aliceGroup.context.cipherSuite
    const info = new TextEncoder().encode('kumiai/mls/recovery-ledger/v1')
    const aad = ledgerAAD(bobGroup.groupID, bob.id, 'req-1')
    const enc = sealed.slice(1, 33)
    const ct = sealed.slice(33)
    const hubKeyPair = await hpke.generateKeyPair()
    await expect(hpke.open(hubKeyPair.privateKey, enc, ct, info, aad)).rejects.toThrow()

    // Positive control on the attack itself: that same reconstructed AAD and info, with the
    // ephemeral private key, DO open the ciphertext. So the hub's failure is the missing key —
    // not a test that reconstructed the wrong AAD and would have "passed" against any input.
    await expect(
      hpke.open(await hpke.importPrivateKey(ephemeralPrivateKey), enc, ct, info, aad),
    ).resolves.toBeInstanceOf(Uint8Array)

    // And the plaintext is nowhere in the frame: the tokens are the bodies the commit lane
    // seals under the epoch secret, and the heal lane gives the relay no more than it does.
    const wire = new TextDecoder().decode(sealed)
    for (const token of ledger) expect(wire).not.toContain(token)
  })

  test('a sealed GroupInfo does not open as a ledger, and a sealed ledger does not open as a GroupInfo', async () => {
    const { alice, bob, aliceGroup, bobGroup } = await threeMemberGroup('ledger-domain')

    // ONE request: the same group, the same member, the same request id, and the same ephemeral
    // key. So the AADs differ in nothing but the domain — the separation cannot be coming from
    // the request ids happening to differ, which is what a caller could stop being true.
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
    // `not-for-me`, and not `malformed`: the AEAD refuses before a byte of plaintext exists.
    // A design that separated the two by inspecting what came out would have had to decrypt it
    // first.
    await expect(asLedger).rejects.toMatchObject({ reason: 'not-for-me' })

    const asGroupInfo = openSealedGroupInfo({
      group: bobGroup,
      sealed: sealedLedger,
      requestID: 'req-1',
      ephemeralPrivateKey,
    })
    await expect(asGroupInfo).rejects.toThrow(SealedGroupInfoError)
    await expect(asGroupInfo).rejects.toMatchObject({ reason: 'not-for-me' })

    // Each still opens as what it is: the refusals above are the domains, not a broken seal.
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

    // A DID that was never in the group. Its request is validly signed for this group id — the
    // signature verifies; the tree is what refuses it. A seal WITHOUT this check would hand the
    // group's whole authority state to any stranger, encrypted neatly to the stranger's key.
    const outsider = randomIdentity()
    const { group: outsiderGroup } = await createGroup({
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

    // A removed member is refused by the same check, and by nothing else: removal takes her
    // leaf out of the tree, so there is no policy for a host to forget.
    const carolLeaf = aliceGroup.findMemberLeafIndex(carol.id)
    expect(carolLeaf).toBeDefined()
    const removal = await removeMember({ group: aliceGroup, leafIndex: carolLeaf as number })
    const carolRequest = await createRecoveryRequest({
      group: carolGroup,
      identity: carol,
      requestID: 'req-2',
    })
    await expect(
      sealLedger({ group: removal.newGroup, request: carolRequest.request }),
    ).rejects.toMatchObject({ reason: 'not-a-member' })

    // Authorization is only as fresh as the responder's own tree: bob has not applied the
    // removal, so he still answers her. The window closes for each responder as it applies the
    // commit, and not the instant the removal is issued.
    await expect(
      sealLedger({ group: bobGroup, request: carolRequest.request }),
    ).resolves.toBeInstanceOf(Uint8Array)
    await bobGroup.processMessage({ message: removal.commitMessage })
    await expect(
      sealLedger({ group: bobGroup, request: carolRequest.request }),
    ).rejects.toMatchObject({ reason: 'not-a-member' })

    // Garbage, and a request signed for another group, are refused too — the ledger gather is
    // authorized on exactly the terms the GroupInfo rendezvous is.
    await expect(sealLedger({ group: aliceGroup, request: 'not-a-token' })).rejects.toMatchObject({
      reason: 'unverified',
    })
    const { group: elsewhere } = await createGroup({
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

    // Same member, same group, same ephemeral key — only the request id differs.
    await expect(
      openSealedLedger({
        group: bobGroup,
        sealed,
        requestID: 'req-2',
        ephemeralPrivateKey: first.ephemeralPrivateKey,
      }),
    ).rejects.toMatchObject({ reason: 'not-for-me' })

    // And the other request's key does not open this one's reply.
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
    // A group whose ledger is genuinely empty is not the same thing as a peer that could not
    // gather one, and the codec must not blur them: the head check is what tells them apart.
    // A freshly created group holds no role entries — its ledger is empty — and its creator is
    // the member who both requests and answers here.
    const alice = randomIdentity()
    const { group: aliceGroup } = await createGroup({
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

    // A flipped ciphertext byte is an AEAD failure, and reads as "not mine" rather than as
    // corruption — the AEAD cannot tell the two apart, and neither can we.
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

    // Group B is a wholly separate group with a DIFFERENT ledger. Its tokens sit right here in
    // scope, exactly as a buggy caller would hold them — but there is no parameter to hand them
    // through. `sealLedger` reads group A's own ledger from the handle and nothing else, so a
    // responder authorized against A can only ever seal A's authority state, never B's.
    const groupB = await threeMemberGroup('ledger-cross-b')
    const bLedger = await groupB.aliceGroup.getLedger()
    const aLedger = await aliceGroup.getLedger()
    expect(aLedger.length).toBeGreaterThan(0)
    expect(bLedger).not.toEqual(aLedger) // the two ledgers genuinely differ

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

    // A's ledger comes back, never B's: the payload is bound to the sealing handle, not to
    // anything a caller passed alongside the request.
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

    // A truncated own key is a host storage fault, not a reply addressed elsewhere: it throws a
    // distinct, loud error — NOT the benign `not-for-me` a lane-sifter drops quietly, and not a
    // SealedLedgerError at all.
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

    // A valid-but-wrong ephemeral key — a different request's key, of the right length, genuinely
    // not this reply's — still yields `not-for-me`. The fix SEPARATES a corrupt own key from a
    // reply for someone else; it does not reclassify both.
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

    // A valid ledger framing with one garbage byte appended past the last token: the count and
    // its framed tokens no longer consume the whole payload. A lax decoder would return the
    // tokens and drop the tail — a parser differential the head check downstream might not catch.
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

    // Control: the very same framing WITHOUT the trailing byte opens cleanly to the tokens — so
    // the refusal above is the trailing byte, not the forge path itself.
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
    const responder = (await commitLedgerEntries({ group, tokens: [token] })).newGroup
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
    const { hpke } = group.context.cipherSuite
    const aad = ledgerAAD(group.groupID, identity.id, 'authenticated-ledger')
    const domain = new TextEncoder().encode('kumiai/mls/recovery-ledger-aad/v1')
    const infoAAD = concatBytes(
      new TextEncoder().encode('kumiai/mls/recovery-aad/v1'),
      aad.slice(domain.length),
    )
    const info = new TextEncoder().encode('kumiai/mls/recovery/v1')
    const plaintext = await hpke.open(
      await hpke.importPrivateKey(ephemeralPrivateKey),
      sealed.slice(1, 33),
      sealed.slice(33),
      info,
      infoAAD,
    )
    const tampered = plaintext.slice()
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1
    // Re-seal to the request's actual key; base-mode HPKE permits anyone observing the request to do this.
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
    const reply = concatBytes(new Uint8Array([1]), forged.enc, forged.ct)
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
    // The honest reply opens: same GroupInfo, same ledger, signer == attester.
    await expect(
      openRecoveryGroupInfo({ group, sealed: honest, requestID, ephemeralPrivateKey }),
    ).resolves.toMatchObject({ signer: identity.id })

    const { hpke } = group.context.cipherSuite
    const utf8 = new TextEncoder()
    const aad = ledgerAAD(group.groupID, identity.id, requestID)
    const infoAAD = concatBytes(
      utf8.encode('kumiai/mls/recovery-aad/v1'),
      aad.slice(utf8.encode('kumiai/mls/recovery-ledger-aad/v1').length),
    )
    const info = utf8.encode('kumiai/mls/recovery/v1')
    const plaintext = await hpke.open(
      await hpke.importPrivateKey(ephemeralPrivateKey),
      honest.slice(1, 33),
      honest.slice(33),
      info,
      infoAAD,
    )
    // [len][attestation][len][GroupInfo][ledger]: keep the GroupInfo and ledger, re-attest.
    const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)
    const tokenLength = view.getUint32(0, false)
    const groupInfoLength = view.getUint32(4 + tokenLength, false)
    const groupInfo = plaintext.slice(8 + tokenLength, 8 + tokenLength + groupInfoLength)
    const ledger = plaintext.slice(8 + tokenLength + groupInfoLength)

    const other = randomIdentity()
    const token = utf8.encode(
      stringifyToken(
        await other.signToken({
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
    const reply = concatBytes(new Uint8Array([1]), forged.enc, forged.ct)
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
