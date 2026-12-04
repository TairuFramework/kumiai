import type { ControllerLog } from '@kokuin/controller'
import type { OwnIdentity } from '@kokuin/token'
import {
  buildGroupAnchorExtension,
  buildLedgerHeadExtension,
  type ControllerBinding,
  computeHead,
  DEVICE_ENTRY_TYPE,
  encodeControlEnvelope,
  LEDGER_HEAD_EXTENSION_TYPE,
  ledgerEntryDigest,
  makeMLSCredential,
  signLedgerEntry,
  verifyRecoveryRequest,
} from '@kumiai/mls'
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
import { sealRecoveryGroupInfo } from './recovery-wire.js'

export async function boundAuthor(params: {
  identity: OwnIdentity
  binding: ControllerBinding
  log: ControllerLog
  groupID: string
}) {
  const { identity, binding, groupID } = params
  const peer = await independentPeer(identity, binding)
  const log = params.log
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
  // These keys belong only to this stock peer; no kumiai snapshot is opened.
  await peer.create(groupID, extensions)
  const commit = async (
    proposals: Array<DefaultProposal>,
    entries: Array<string> = [],
    adopt = true,
  ) => {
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
      return sealRecoveryGroupInfo({
        groupInfo,
        ledgerTokens: tokens,
        signer: identity,
        hpke: peer.context.cipherSuite.hpke,
        request: verified,
      })
    },
    async add(bytes: Uint8Array, adopt = true) {
      const keyPackage = decode(keyPackageDecoder, bytes)
      if (keyPackage == null) throw new Error('Missing key package')
      return commit([{ proposalType: defaultProposalTypes.add, add: { keyPackage } }], [], adopt)
    },
  }
}
