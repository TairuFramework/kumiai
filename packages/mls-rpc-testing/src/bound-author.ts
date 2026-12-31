import type { ControllerLog } from '@kokuin/controller'
import { encodeMultibase, type MultiKeyIdentity, normalizeDID, stringifyToken } from '@kokuin/token'
import {
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  advanceTokenSet,
  buildGroupAnchorExtension,
  buildLedgerHeadExtension,
  CAPABILITY_TOKENS_EXTENSION_TYPE,
  type ControllerBinding,
  citedTokenDigests,
  claimsFor,
  computeHead,
  DEVICE_ENTRY_TYPE,
  decodeControlEnvelope,
  encodeControlEnvelope,
  type HubAnchorKeys,
  LEDGER_HEAD_EXTENSION_TYPE,
  type LeafBinding,
  ledgerEntryDigest,
  makeMLSCredential,
  parseMLSCredentialIdentity,
  signLedgerEntry,
  tokenSetOf,
  verifyLedgerEntry,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'
import { toB64U } from '@sozai/codec'
import {
  type ClientState,
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  type DefaultProposal,
  decode,
  defaultProposalTypes,
  encode,
  isDefaultCredential,
  keyPackageDecoder,
  makeCustomExtension,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  protocolVersions,
  wireformats,
} from 'ts-mls'

import { independentPeer } from './independent-peer.js'

type CommitParams = {
  proposals: Array<DefaultProposal>
  entries?: Array<string>
  adopt?: boolean
}

type ClosureParams = {
  state?: ClientState
  carried?: Array<string>
  ledgerTokens?: Array<string>
  proposals?: Array<DefaultProposal>
}

export async function boundAuthor(params: {
  identity: MultiKeyIdentity
  binding: ControllerBinding
  capabilityTokens?: Array<string>
  log: ControllerLog
  groupID: string
  hub?: {
    anchor: HubAnchorKeys
    epochKey: () => Promise<{ secretKey: Uint8Array; publicKey: Uint8Array }>
  }
  lifetime?: { notBefore: bigint; notAfter: bigint }
  directGrantsOnly?: true
}) {
  const { identity, binding, groupID } = params
  const peer = await independentPeer({
    identity,
    controller: binding,
    capabilityTokens: params.capabilityTokens,
    lifetime: params.lifetime,
  })
  let available = tokenSetOf(params.capabilityTokens ?? [])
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
      ...(params.hub == null
        ? {}
        : {
            hubGenesis: toB64U(params.hub.anchor.genesisKey),
            ...(params.hub.anchor.initialControllerKey == null
              ? {}
              : { hubInitialController: toB64U(params.hub.anchor.initialControllerKey) }),
          }),
      version: 1,
      controller: binding.id,
      leafLifetime: 86_400,
      trustedGrantLifetime: 2_592_000,
      ...(params.directGrantsOnly === true ? { directGrantsOnly: true } : {}),
    }),
    buildLedgerHeadExtension(computeHead({ groupID, entryIDs: tokens.map(ledgerEntryDigest) })),
  ]

  await peer.create(groupID, extensions)
  const closure = async ({
    state = peer.state,
    carried = [],
    ledgerTokens = tokens,
    proposals = [],
  }: ClosureParams = {}): Promise<Array<string>> => {
    const removed = new Set(
      proposals.flatMap((proposal) =>
        proposal.proposalType === defaultProposalTypes.remove ? [proposal.remove.removed] : [],
      ),
    )
    const leaves: Array<LeafBinding> = state.ratchetTree.flatMap((node, index) => {
      if (
        removed.has(index / 2) ||
        node?.nodeType !== nodeTypes.leaf ||
        !isDefaultCredential(node.leaf.credential) ||
        node.leaf.credential.credentialType !== 1
      )
        return []
      const binding = parseMLSCredentialIdentity(node.leaf.credential.identity).controller
      return [
        {
          capabilityDigest: binding?.capabilityDigest,
          holderGrantDigest: binding?.holderGrantDigest,
          leafKey: node.leaf.signaturePublicKey,
        },
      ]
    })
    for (const proposal of proposals) {
      if (proposal.proposalType !== defaultProposalTypes.add) continue
      const leaf = proposal.add.keyPackage.leafNode
      if (!isDefaultCredential(leaf.credential) || leaf.credential.credentialType !== 1) continue
      const binding = parseMLSCredentialIdentity(leaf.credential.identity).controller
      leaves.push({
        capabilityDigest: binding?.capabilityDigest,
        holderGrantDigest: binding?.holderGrantDigest,
        leafKey: leaf.signaturePublicKey,
      })
    }
    const ledger = await Promise.all(
      ledgerTokens.map(async (token) => {
        const verified = await verifyLedgerEntry({ token })
        if (verified == null) throw new Error('Invalid ledger entry')
        return { entryID: ledgerEntryDigest(token), token, verified }
      }),
    )
    return [
      ...advanceTokenSet({
        held: available,
        carried: tokenSetOf(carried),
        cited: citedTokenDigests({ leaves, ledger }),
      }).values(),
    ]
  }
  const tokenExtension = (tokens: Array<string>) =>
    makeCustomExtension({
      extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
      extensionData: new TextEncoder().encode(JSON.stringify(tokens)),
    })
  const commit = async ({ proposals, entries = [], adopt = true }: CommitParams) => {
    const added = proposals.flatMap((proposal) =>
      proposal.proposalType === defaultProposalTypes.add
        ? proposal.add.keyPackage.extensions.flatMap((extension) => {
            if (extension.extensionType !== CAPABILITY_TOKENS_EXTENSION_TYPE) return []
            const tokens: unknown = JSON.parse(new TextDecoder().decode(extension.extensionData))
            if (!Array.isArray(tokens) || !tokens.every((token) => typeof token === 'string'))
              throw new Error('Invalid token extension')
            return tokens
          })
        : [],
    )
    const nextTokens = [...tokens, ...entries]
    const nextClosure = await closure({
      state: peer.state,
      carried: added,
      ledgerTokens: nextTokens,
      proposals,
    })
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
      groupInfoExtensions: [tokenExtension(nextClosure)],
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
      available = tokenSetOf(nextClosure)
    }
    return {
      message: encode(mlsMessageEncoder, result.commit),
      welcome: result.welcome == null ? undefined : encode(mlsMessageEncoder, result.welcome),
    }
  }
  return {
    peer: {
      ...peer,
      get state() {
        return peer.state
      },
      async process(bytes: Uint8Array) {
        const message = decode(mlsMessageDecoder, bytes)
        const carried: Array<string> = []
        if (message?.wireformat === wireformats.mls_public_message) {
          const decoded = decodeControlEnvelope(message.publicMessage.content.authenticatedData)
          if (!decoded.ok) throw new Error(decoded.reason)
          carried.push(...(decoded.envelope.tokens ?? []))
        }
        await peer.process(bytes)
        available = tokenSetOf(await closure({ state: peer.state, carried }))
      },
    },
    commit,
    async groupInfo() {
      return encode(mlsMessageEncoder, {
        version: protocolVersions.mls10,
        wireformat: wireformats.mls_group_info,
        groupInfo: await createGroupInfoWithExternalPubAndRatchetTree(
          peer.state,
          [tokenExtension(await closure())],
          peer.context.cipherSuite,
        ),
      })
    },
    async renew(
      binding: ControllerBinding,
      entries: Array<string> = [],
      capabilityTokens: Array<string> = [],
    ) {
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
      available = tokenSetOf(
        await closure({
          state: result.newState,
          carried: capabilityTokens,
          ledgerTokens: [...tokens, ...entries],
        }),
      )
      tokens.push(...entries)
      return { message: encode(mlsMessageEncoder, result.commit) }
    },
    tokens,
    async sealGroupInfo(request: Uint8Array) {
      const text = new TextEncoder()
      const verified = await verifyRecoveryRequest({ token: new TextDecoder().decode(request) })
      if (verified.groupID !== groupID) throw new Error('Recovery group mismatch')
      const member = peer.state.ratchetTree.some((node) => {
        if (
          node?.nodeType !== nodeTypes.leaf ||
          !isDefaultCredential(node.leaf.credential) ||
          node.leaf.credential.credentialType !== 1
        )
          return false
        const credential = parseMLSCredentialIdentity(node.leaf.credential.identity)
        return normalizeDID(credential.id) === verified.requesterDID
      })
      if (!member) throw new Error('Recovery requester is not a member')
      const groupInfo = encode(mlsMessageEncoder, {
        version: protocolVersions.mls10,
        wireformat: wireformats.mls_group_info,
        groupInfo: await createGroupInfoWithExternalPubAndRatchetTree(
          peer.state,
          [tokenExtension(await closure())],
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
      let delegationFields: { delegation: string; parentKey: string } | undefined
      if (verified.delegateKey != null && params.hub != null) {
        const key = await params.hub.epochKey()
        try {
          const chainID = deriveChainID(params.hub.anchor.genesisKey)
          const signed = signHubStatement({
            secretKey: key.secretKey,
            statement: {
              kind: 'delegation',
              chainID,
              parent: deriveNodeID({ chainID, publicKey: key.publicKey }),
              delegateKey: verified.delegateKey,
              requesterDID: normalizeDID(verified.requesterDID),
              notAfter: Math.floor(Date.now() / 1000) + 600,
              nonce: peer.context.cipherSuite.rng.randomBytes(32),
            },
          })
          delegationFields = {
            delegation: toB64U(encodeSignedHubStatement(signed)),
            parentKey: encodeMultibase(key.publicKey),
          }
        } finally {
          key.secretKey.fill(0)
        }
      }
      const signed = await identity.signAuthorityToken({
        payload: {
          type: 'kumiai.recovery-groupinfo',
          ...delegationFields,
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
