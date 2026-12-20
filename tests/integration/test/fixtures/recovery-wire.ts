import { encodeMultibase, type MultiKeyIdentity, normalizeDID, stringifyToken } from '@kokuin/token'
import {
  exportGroupInfo,
  type GroupHandle,
  type VerifiedRecoveryRequest,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { independentPeer } from '@kumiai/mls-rpc-testing'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'
import {
  decode,
  encode,
  type MlsContext,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'

import { fixtureOptions } from './capability-tokens.js'

export type AttestPublicGroupInfoParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  request: Uint8Array
}

export async function attestPublicGroupInfo({
  group,
  identity,
  request,
}: AttestPublicGroupInfoParams) {
  const peer = await independentPeer(
    fixtureOptions({
      identity,
      lifetime: {
        notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
        notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
      },
    }),
  )
  const verified = await verifyRecoveryRequest({ token: new TextDecoder().decode(request) })
  const exported = await exportGroupInfo({ group })
  return sealRecoveryGroupInfo({
    groupInfo: exported.groupInfo,
    ledgerTokens: group.ledgerTokens,
    signer: identity,
    hpke: peer.context.cipherSuite.hpke,
    request: verified,
  })
}

export async function sealRecoveryGroupInfo(params: {
  groupInfo: Uint8Array
  ledgerTokens: Array<string>
  signer: MultiKeyIdentity
  hpke: MlsContext['cipherSuite']['hpke']
  request: VerifiedRecoveryRequest
}) {
  const verified = params.request
  const message = decode(mlsMessageDecoder, params.groupInfo)
  if (message?.wireformat !== wireformats.mls_group_info) throw new Error('Missing GroupInfo')
  const groupInfo = encode(mlsMessageEncoder, message)
  const text = new TextEncoder()
  const uint32 = (value: number) => {
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setUint32(0, value)
    return bytes
  }
  const field = (bytes: Uint8Array) => concatBytes([uint32(bytes.length), bytes])
  const tokens = params.ledgerTokens
  const ledger = concatBytes([
    uint32(tokens.length),
    ...tokens.map((token) => field(text.encode(token))),
  ])
  const signed = await params.signer.signAuthorityToken({
    payload: {
      type: 'kumiai.recovery-groupinfo',
      groupID: verified.groupID,
      requestID: verified.requestID,
      groupInfoDigest: encodeMultibase(sha256(groupInfo)),
      ledgerDigest: encodeMultibase(sha256(ledger)),
    },
    embedLongForm: true,
  })
  const { hpke } = params
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(verified.ephemeralPublicKey),
    concatBytes([field(text.encode(stringifyToken(signed))), field(groupInfo), ledger]),
    text.encode('kumiai/mls/recovery/v1'),
    concatBytes([
      text.encode('kumiai/mls/recovery-aad/v1'),
      field(text.encode(verified.groupID)),
      field(text.encode(normalizeDID(verified.requesterDID))),
      field(text.encode(verified.requestID)),
    ]),
  )
  return concatBytes([new Uint8Array([1]), enc, ct])
}

export type SealStockVerdictParams = {
  identity: MultiKeyIdentity
  request: Uint8Array
  verdict: Record<string, unknown>
}

export async function sealStockVerdict({ identity, request, verdict }: SealStockVerdictParams) {
  const peer = await independentPeer(
    fixtureOptions({
      identity,
      lifetime: {
        notBefore: BigInt(Math.max(0, Math.floor(Date.now() / 1000) - 3600)),
        notAfter: BigInt(Math.floor(Date.now() / 1000) + 86400 * 28),
      },
    }),
  )
  const verified = await verifyRecoveryRequest({ token: new TextDecoder().decode(request) })
  const text = new TextEncoder()
  const field = (value: string) => {
    const bytes = text.encode(value)
    const header = new Uint8Array(4)
    new DataView(header.buffer).setUint32(0, bytes.length)
    return concatBytes([header, bytes])
  }
  const signed = await identity.signAuthorityToken({
    payload: { ...verdict, type: 'kumiai.recovery-verdict' },
    embedLongForm: true,
  })
  const { hpke } = peer.context.cipherSuite
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(verified.ephemeralPublicKey),
    text.encode(stringifyToken(signed)),
    text.encode('kumiai/mls/recovery-verdict/v1'),
    concatBytes([
      text.encode('kumiai/mls/recovery-verdict-aad/v1'),
      field(verified.groupID),
      field(normalizeDID(verified.requesterDID)),
      field(verified.requestID),
    ]),
  )
  return concatBytes([new Uint8Array([1]), enc, ct])
}
