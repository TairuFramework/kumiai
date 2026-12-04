import { createHash } from 'node:crypto'
import { decodeMultibase, encodeMultibase, normalizeDID, stringifyToken } from '@kokuin/token'
import { exportGroupInfo, SEALED_GROUP_INFO_VERSION } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory, type RealMember } from '@kumiai/mls-rpc-testing'
import { concatBytes } from '@sozai/bytes'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupMLS } from '../src/mls.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

const utf8 = new TextEncoder()

function frameField(value: string): Uint8Array {
  const bytes = utf8.encode(value)
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, bytes.length, false)
  out.set(bytes, 4)
  return out
}

/** Seal a GroupInfo reply as any observer of `request` can: HPKE base mode over the public
 *  request fields, with `attester`'s attestation over exactly `groupInfo`. */
async function sealAttestedReply(opts: {
  attester: RealMember
  requesterDID: string
  request: Uint8Array
  groupInfo: Uint8Array
}): Promise<Uint8Array> {
  const token = new TextDecoder().decode(opts.request)
  const payload = JSON.parse(
    new TextDecoder().decode(Buffer.from(token.split('.')[1] ?? '', 'base64url')),
  ) as { groupID: string; requestID: string; ephemeralKey: string }
  const attestation = utf8.encode(
    stringifyToken(
      await opts.attester.identity.signToken({
        payload: {
          type: 'kumiai.recovery-groupinfo',
          groupID: payload.groupID,
          requestID: payload.requestID,
          groupInfoDigest: encodeMultibase(
            new Uint8Array(createHash('sha256').update(opts.groupInfo).digest()),
          ),
        },
        embedLongForm: true,
      }),
    ),
  )
  const attestationLength = new Uint8Array(4)
  new DataView(attestationLength.buffer).setUint32(0, attestation.length, false)
  const plaintext = concatBytes([attestationLength, attestation, opts.groupInfo])
  const aad = concatBytes([
    utf8.encode('kumiai/mls/recovery-aad/v1'),
    frameField(payload.groupID),
    frameField(normalizeDID(opts.requesterDID)),
    frameField(payload.requestID),
  ])
  if (opts.attester.peer == null) throw new Error('missing independent attester')
  const { hpke } = opts.attester.peer.context.cipherSuite
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(decodeMultibase(payload.ephemeralKey)),
    plaintext,
    utf8.encode('kumiai/mls/recovery/v1'),
    aad,
  )
  return concatBytes([new Uint8Array([SEALED_GROUP_INFO_VERSION]), enc, ct])
}

test('applyRecovery refuses a reply whose attester did not sign the GroupInfo', async () => {
  const group = await createRealGroup(2, 'rpc-attester-not-signer')
  const [member, attester] = group.members
  if (member == null || attester == null) throw new Error('missing members')
  const requester = createGroupMLS({
    access: simpleHandleAccess({ handle: () => member.handle, adopt: vi.fn() }),
    identity: member.identity,
    entrySlot: member.slot,
  })
  const committerInfo = (await exportGroupInfo({ group: group.committer.handle })).groupInfo
  const attesterInfo = (await exportGroupInfo({ group: attester.handle })).groupInfo

  // The attester is in the requester's tree, but the GroupInfo is the committer's.
  const refusedID = 'attester-not-signer'
  const refused = await sealAttestedReply({
    attester,
    requesterDID: member.identity.id,
    request: await requester.createRecoveryRequest({ requestID: refusedID }),
    groupInfo: committerInfo,
  })
  expect(await requester.applyRecovery({ sealed: refused, requestID: refusedID })).toBeNull()

  // The same attester vouching for its own GroupInfo recovers.
  const acceptedID = 'attester-is-signer'
  const accepted = await sealAttestedReply({
    attester,
    requesterDID: member.identity.id,
    request: await requester.createRecoveryRequest({ requestID: acceptedID }),
    groupInfo: attesterInfo,
  })
  const pending = await requester.applyRecovery({ sealed: accepted, requestID: acceptedID })
  expect(pending).not.toBeNull()
  expect(pending).toMatchObject({ signer: normalizeDID(attester.identity.id) })
})
