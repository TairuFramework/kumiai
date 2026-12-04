import type { ControllerLog } from '@kokuin/controller'
import { encodeMultibase, normalizeDID, type OwnIdentity, stringifyToken } from '@kokuin/token'
import {
  buildGroupAnchorExtension,
  buildLedgerHeadExtension,
  type ControllerBinding,
  claimsFor,
  computeHead,
  DEVICE_ENTRY_TYPE,
  encodeControlEnvelope,
  LEDGER_HEAD_EXTENSION_TYPE,
  ledgerEntryDigest,
  makeMLSCredential,
  signLedgerEntry,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'
import {
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  type DefaultProposal,
  decode,
  defaultProposalTypes,
  encode,
  keyPackageDecoder,
  makeCustomExtension,
  mlsMessageEncoder,
  protocolVersions,
  wireformats,
} from 'ts-mls'

import { independentPeer } from './independent-peer.js'

type CommitParams = {
  proposals: Array<DefaultProposal>
  entries?: Array<string>
  adopt?: boolean
}

export async function boundAuthor(params: {
  identity: OwnIdentity
  binding: ControllerBinding
  log: ControllerLog
  groupID: string
  lifetime?: { notBefore: bigint; notAfter: bigint }
}) {
  const { identity, binding, groupID } = params
  const peer = await independentPeer({ identity, controller: binding, lifetime: params.lifetime })
  let log = params.log
  const tokens = [
    await signLedgerEntry({
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID,
        subject: binding.id,
        value: { op: 'seed', proof: log },
      },
    }),
  ]
  const extensions = [
    buildGroupAnchorExtension({
      creatorDID: identity.id,
      version: 1,
      controller: binding.id,
      leafLifetime: 86_400,
      trustedGrantLifetime: 2_592_000,
    }),
    buildLedgerHeadExtension(computeHead({ groupID, entryIDs: tokens.map(ledgerEntryDigest) })),
  ]

  await peer.create(groupID, extensions)
  const commit = async ({ proposals, entries = [], adopt = true }: CommitParams) => {
    const nextTokens = [...tokens, ...entries]
    if (entries.length > 0) {
      const head = buildLedgerHeadExtension(
        computeHead({ groupID, entryIDs: nextTokens.map(ledgerEntryDigest) }),
      )
      proposals.push({
        proposalType: defaultProposalTypes.group_context_extensions,
        groupContextExtensions: {
          extensions: peer.state.groupContext.extensions.map((held) =>
            held.extensionType === LEDGER_HEAD_EXTENSION_TYPE
              ? makeCustomExtension({ extensionType: head.type, extensionData: head.data })
              : held,
          ),
        },
      })
    }
    const result = await createCommit({
      context: peer.context,
      state: structuredClone(peer.state),
      extraProposals: proposals,
      ratchetTreeExtension: true,
      ...(entries.length === 0
        ? {}
        : {
            authenticatedData: encodeControlEnvelope({
              v: 1,
              entries: entries.map(ledgerEntryDigest),
            }),
          }),
    })
    if (adopt) {
      peer.adopt(result.newState)
      tokens.push(...entries)
    }
    return {
      message: encode(mlsMessageEncoder, result.commit),
      welcome: result.welcome == null ? undefined : encode(mlsMessageEncoder, result.welcome),
    }
  }
  return {
    peer,
    commit,
    async groupInfo() {
      return encode(mlsMessageEncoder, {
        version: protocolVersions.mls10,
        wireformat: wireformats.mls_group_info,
        groupInfo: await createGroupInfoWithExternalPubAndRatchetTree(
          peer.state,
          [],
          peer.context.cipherSuite,
        ),
      })
    },
    async renew(binding: ControllerBinding, entries: Array<string> = []) {
      const head = buildLedgerHeadExtension(
        computeHead({ groupID, entryIDs: [...tokens, ...entries].map(ledgerEntryDigest) }),
      )
      const result = await createCommit({
        context: peer.context,
        state: structuredClone(peer.state),
        leafNodePatch: {
          credential: {
            credentialType: 1,
            identity: makeMLSCredential({ identity, controller: binding }),
          },
        },
        extraProposals:
          entries.length === 0
            ? []
            : [
                {
                  proposalType: defaultProposalTypes.group_context_extensions,
                  groupContextExtensions: {
                    extensions: peer.state.groupContext.extensions.map((held) =>
                      held.extensionType === LEDGER_HEAD_EXTENSION_TYPE
                        ? makeCustomExtension({
                            extensionType: head.type,
                            extensionData: head.data,
                          })
                        : held,
                    ),
                  },
                },
              ],
        authenticatedData:
          entries.length === 0
            ? undefined
            : encodeControlEnvelope({ v: 1, entries: entries.map(ledgerEntryDigest) }),
        ratchetTreeExtension: true,
      })
      peer.adopt(result.newState)
      tokens.push(...entries)
    },
    tokens,
    async sealGroupInfo(request: Uint8Array) {
      const text = new TextEncoder()
      const verified = await verifyRecoveryRequest({ token: new TextDecoder().decode(request) })
      if (verified.groupID !== groupID) throw new Error('Recovery group mismatch')
      const groupInfo = encode(mlsMessageEncoder, {
        version: protocolVersions.mls10,
        wireformat: wireformats.mls_group_info,
        groupInfo: await createGroupInfoWithExternalPubAndRatchetTree(
          peer.state,
          [],
          peer.context.cipherSuite,
        ),
      })
      const uint32 = (value: number) => {
        const bytes = new Uint8Array(4)
        new DataView(bytes.buffer).setUint32(0, value)
        return bytes
      }
      const field = (bytes: Uint8Array) => concatBytes([uint32(bytes.length), bytes])
      const ledger = concatBytes([
        uint32(tokens.length),
        ...tokens.map((token) => field(text.encode(token))),
      ])
      const signed = await identity.signToken({
        payload: {
          type: 'kumiai.recovery-groupinfo',
          groupID,
          requestID: verified.requestID,
          groupInfoDigest: encodeMultibase(sha256(groupInfo)),
          ledgerDigest: encodeMultibase(sha256(ledger)),
        },
        embedLongForm: true,
      })
      const plaintext = concatBytes([
        field(text.encode(stringifyToken(signed))),
        field(groupInfo),
        ledger,
      ])
      const { hpke } = peer.context.cipherSuite
      const { ct, enc } = await hpke.seal(
        await hpke.importPublicKey(verified.ephemeralPublicKey),
        plaintext,
        text.encode('kumiai/mls/recovery/v1'),
        concatBytes([
          text.encode('kumiai/mls/recovery-aad/v1'),
          field(text.encode(groupID)),
          field(text.encode(normalizeDID(verified.requesterDID))),
          field(text.encode(verified.requestID)),
        ]),
      )
      return concatBytes([new Uint8Array([1]), enc, ct])
    },
    async add(bytes: Uint8Array, adopt = true) {
      const keyPackage = decode(keyPackageDecoder, bytes)
      if (keyPackage == null) throw new Error('Missing key package')
      return commit({
        proposals: [{ proposalType: defaultProposalTypes.add, add: { keyPackage } }],
        entries: [],
        adopt,
      })
    },
    async management(next: ControllerLog, op: 'log' | 'deny' | 'deny-alias' | 'remove') {
      const proof = {
        chain: next.chain.slice(log.chain.length),
        events: next.events.slice(log.events.length),
      }
      const effects = await claimsFor({
        controller: binding.id,
        recorded: log,
        merged: next,
        genFloor: 0,
      })
      const entries = [
        await signLedgerEntry({
          identity,
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID,
            subject: binding.id,
            value:
              op === 'log'
                ? { op: 'log', proof }
                : {
                    op: 'revoke',
                    proof,
                    effects,
                    revoked: effects.flatMap((claim) =>
                      claim.kind === 'deny' ? [{ did: claim.did }] : [],
                    ),
                    removed: [],
                  },
          },
        }),
      ]
      const result = await commit({ proposals: [], entries })
      log = next
      return { ...result, entries }
    },
  }
}
