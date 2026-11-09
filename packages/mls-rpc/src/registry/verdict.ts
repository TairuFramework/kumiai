import { normalizeDID } from '@kokuin/token'
import {
  assertHeadMatches,
  authenticateRecoveryReply,
  type ClientState,
  computeHead,
  decodeGroupAnchor,
  encodeClientState,
  type GroupHandle,
  type GroupOptions,
  ledgerEntryDigest,
  openRecoveryVerdict,
  openRecoveryVerdictFromTrust,
  parseMLSCredentialIdentity,
  readGroupAnchorExtension,
  readLedgerHead,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import {
  decodeCommitFrame,
  decodeHandshakeFrame,
  digestAppliedCommit,
  HANDSHAKE_KIND,
  type ResyncProof,
  type StoredRejoinRecord,
} from '@kumiai/rpc'
import {
  createGroupInfoWithExternalPubAndRatchetTree,
  decode,
  defaultExtensionTypes,
  mlsMessageDecoder,
  wireformats,
} from 'ts-mls'

import {
  type RegistryResyncRefusalReason,
  RegistryResyncRefusedError,
} from '../persistence-errors.js'
import { createVerdictJudge, knownRecoveryRegistry } from '../recovery.js'
import { decodeRecoveryCandidate, validateRecoverySource } from '../recovery-codec.js'
import { capturedRecoveryAssociation, validateCapturedRecoveryRecord } from '../recovery-record.js'
import type {
  LegacyRegistryRecoverySource,
  LegacyResyncProof,
  RegistryRecoverySource,
} from './types.js'

function requireMatch(condition: boolean, reason: RegistryResyncRefusalReason): asserts condition {
  if (!condition) throw new RegistryResyncRefusedError({ reason })
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left instanceof Uint8Array || right instanceof Uint8Array)
    return left instanceof Uint8Array && right instanceof Uint8Array && sameBytes(left, right)
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index++) {
      if (!sameValue(left[index], right[index])) return false
    }
    return true
  }
  if (left == null || right == null || typeof left !== 'object' || typeof right !== 'object')
    return false
  if (
    ![Object.prototype, null].includes(Object.getPrototypeOf(left)) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(right))
  )
    return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const keys = Object.keys(leftRecord)
  return (
    keys.length === Object.keys(rightRecord).length &&
    keys.every(
      (key) => Object.hasOwn(rightRecord, key) && sameValue(leftRecord[key], rightRecord[key]),
    )
  )
}

function ownCredential(state: ClientState) {
  const leaf = state.ratchetTree[state.privatePath.leafIndex * 2]
  if (leaf?.nodeType !== 1 || !('identity' in leaf.leaf.credential))
    throw new Error('Recovery own leaf missing')
  return parseMLSCredentialIdentity(leaf.leaf.credential.identity)
}

export async function verifyRegistryResync(params: {
  source: LegacyRegistryRecoverySource | RegistryRecoverySource
  candidate: GroupHandle
  record: StoredRejoinRecord
  requestKey?: Uint8Array
  authorisationID?: string
  options?: GroupOptions
  proof: LegacyResyncProof | ResyncProof
}): Promise<void> {
  const { candidate, record, proof } = params
  const requestKey = params.requestKey ?? record.requestKey
  let source = params.source
  let reason: RegistryResyncRefusalReason = 'malformed'
  try {
    const captured = 'format' in record ? validateCapturedRecoveryRecord(record) : null
    const capturedSnapshot =
      captured === null ? null : capturedRecoveryAssociation(captured, requestKey)
    // Legacy records are non-executable; their proof target/topic/head remain unbound.
    if (captured !== null) {
      requireMatch(
        params.authorisationID === undefined
          ? captured.trigger === 'automatic' && captured.authorisationID === null
          : captured.trigger === 'manual' &&
              captured.authorisationID === params.authorisationID &&
              captured.forkRecovery === undefined,
        'unaccepted',
      )
      const current = validateRecoverySource(source as RegistryRecoverySource)
      source = current
      requireMatch(
        current.trustDigest === captured.source.trustDigest &&
          sameValue(current.key, captured.source.key) &&
          sameValue(current.identity, captured.source.identity),
        'source',
      )
      requireMatch(
        sameValue(captured.target, {
          targetID: proof.targetID,
          topicID: proof.topicID,
          groupInfoEpoch: proof.groupInfoEpoch,
          groupInfoAuthenticator:
            'groupInfoAuthenticator' in proof ? proof.groupInfoAuthenticator : undefined,
          captureHead: proof.captureHead,
        }),
        'tuple',
      )
    }
    requireMatch(
      proof != null &&
        typeof proof.targetID === 'string' &&
        proof.targetID.length > 0 &&
        typeof proof.topicID === 'string' &&
        proof.topicID.length > 0 &&
        Number.isSafeInteger(proof.groupInfoEpoch) &&
        proof.groupInfoEpoch >= 0 &&
        (proof.captureHead === null ||
          (typeof proof.captureHead === 'string' && proof.captureHead.length > 0)) &&
        typeof proof.position === 'string' &&
        proof.position.length > 0 &&
        typeof proof.payloadDigest === 'string' &&
        proof.payloadDigest.length > 0 &&
        proof.verdict instanceof Uint8Array,
      'malformed',
    )
    requireMatch(record.stage === 'confirmed', 'unaccepted')
    requireMatch(
      record.position === proof.position &&
        record.payloadDigest === proof.payloadDigest &&
        record.verdict instanceof Uint8Array &&
        sameBytes(record.verdict, proof.verdict),
      'tuple',
    )

    reason = 'source'
    const installed = source.trust.installed
    requireMatch(
      (captured !== null || source.identity !== null) &&
        source.key.groupID === record.source.key.groupID &&
        source.key.incarnation === record.source.key.incarnation &&
        source.key.groupID === source.trust.groupID &&
        source.key.groupID === installed.groupID &&
        source.key.incarnation === installed.incarnation &&
        (source.identity === null ||
          (source.identity.groupID === installed.groupID &&
            source.identity.incarnation === installed.incarnation &&
            source.identity.epoch === installed.epoch &&
            sameBytes(source.identity.authenticator, installed.authenticator))) &&
        ('format' in record ||
          (record.source.epoch === installed.epoch &&
            sameBytes(record.source.authenticator, installed.authenticator))) &&
        (captured === null
          ? sameValue(record.ledgerBefore, source.trust.ledger)
          : source.trust.ledger.every((token) => record.ledgerBefore.includes(token))),
      'source',
    )

    reason = 'candidate'
    requireMatch(
      sameValue(record.candidateIdentity, {
        ...source.key,
        incarnation: source.key.incarnation + 1,
        epoch: Number(candidate.epoch),
        authenticator: candidate.state.keySchedule.epochAuthenticator,
      }),
      'candidate',
    )
    const snapshot = capturedSnapshot ?? decodeRecoveryCandidate(record.candidate, requestKey)
    if (capturedSnapshot !== null) {
      const reply = await authenticateRecoveryReply({
        trust: source.trust,
        sealed: capturedSnapshot.attestedReply,
        requestID: record.requestID,
        requestKey: requestKey,
        options: params.options ?? {},
      })
      requireMatch(
        reply !== null &&
          sameBytes(reply.groupInfo, snapshot.groupInfo) &&
          sameValue(reply.ledger, snapshot.replyLedger) &&
          normalizeDID(reply.signer) === normalizeDID(snapshot.signer) &&
          reply.captureHead === capturedSnapshot.captureHead &&
          sameBytes(reply.groupInfoAuthenticator, capturedSnapshot.target.groupInfoAuthenticator),
        'candidate',
      )
      const offered = decode(mlsMessageDecoder, reply.groupInfo)
      requireMatch(offered?.wireformat === wireformats.mls_group_info, 'candidate')
      // Use the public MLS encoder for tree comparison without importing codec internals.
      const encoded = await createGroupInfoWithExternalPubAndRatchetTree(
        { ...snapshot.state, ratchetTree: snapshot.sourceTree },
        [],
        candidate.context.cipherSuite,
      )
      const tree = (extensions: typeof encoded.extensions) =>
        extensions.find(
          (extension) => extension.extensionType === defaultExtensionTypes.ratchet_tree,
        )?.extensionData
      requireMatch(
        sameValue(tree(encoded.extensions), tree(offered.groupInfo.extensions)),
        'candidate',
      )
    }
    const credential = ownCredential(snapshot.state)
    const binding = candidate.bindingOfDID(candidate.credential.id)
    const controller =
      binding?.controller == null || binding.prefix == null || binding.capability == null
        ? undefined
        : {
            id: binding.controller,
            prefix: binding.prefix,
            capability: binding.capability,
            ...(binding.holderGrant == null ? {} : { holderGrant: binding.holderGrant }),
          }
    const frame = decodeHandshakeFrame(record.payload)
    requireMatch(frame.kind === HANDSHAKE_KIND.commit, 'candidate')
    const anchor = readGroupAnchorExtension(candidate)?.extensionData
    requireMatch(anchor instanceof Uint8Array, 'candidate')
    const standardCapture = captured !== null && decodeGroupAnchor(anchor)?.controller == null
    requireMatch(
      snapshot.requestID === record.requestID &&
        snapshot.epoch === record.epochAfter &&
        snapshot.epoch === Number(candidate.epoch) &&
        new TextDecoder('utf-8', { fatal: true }).decode(snapshot.state.groupContext.groupId) ===
          source.key.groupID &&
        candidate.groupID === source.key.groupID &&
        candidate.credential.groupID === source.key.groupID &&
        source.trust.credential.groupID === source.key.groupID &&
        normalizeDID(credential.id) === normalizeDID(candidate.credential.id) &&
        sameValue(credential.controller, controller) &&
        sameBytes(encodeClientState(snapshot.state), encodeClientState(candidate.state)) &&
        (standardCapture
          ? snapshot.replyLedger.length === 0
          : sameValue(snapshot.replyLedger, candidate.ledgerTokens)) &&
        digestAppliedCommit(snapshot.commit) === record.digest &&
        sameBytes(decodeCommitFrame(frame.payload).commit, snapshot.commit) &&
        digestAppliedCommit(record.payload) === record.payloadDigest &&
        sameBytes(anchor, source.trust.genesisAnchor),
      'candidate',
    )
    if (standardCapture) {
      const head = readLedgerHead(candidate)
      requireMatch(head !== null, 'candidate')
      // Empty candidates bootstrap through the destination against this authenticated head.
      if (candidate.ledgerTokens.length > 0)
        assertHeadMatches({
          expected: head.head,
          actual: computeHead({
            groupID: candidate.groupID,
            entryIDs: candidate.ledgerTokens.map(ledgerEntryDigest),
          }),
        })
    }

    reason = 'source'
    requireMatch(normalizeDID(credential.id) === normalizeDID(source.trust.credential.id), 'source')
    // sourceState carries the candidate context/schedule: only its public tree belongs to the source.
    if (captured === null)
      requireMatch(
        sameBytes(
          encodeClientState({ ...snapshot.state, ratchetTree: snapshot.sourceTree }),
          encodeClientState({ ...snapshot.state, ratchetTree: source.trust.signerTree }),
        ),
        'source',
      )
    const sourceLeaf = snapshot.sourceTree.find((node) => {
      return (
        node?.nodeType === 1 &&
        'identity' in node.leaf.credential &&
        normalizeDID(parseMLSCredentialIdentity(node.leaf.credential.identity).id) ===
          normalizeDID(source.trust.credential.id)
      )
    })
    requireMatch(
      sameValue(
        sourceLeaf?.nodeType === 1 && 'identity' in sourceLeaf.leaf.credential
          ? (parseMLSCredentialIdentity(sourceLeaf.leaf.credential.identity).controller ?? null)
          : null,
        source.trust.binding,
      ),
      'source',
    )

    reason = 'candidate'
    const request = await verifyRecoveryRequest({
      crypto: candidate.crypto,
      token: new TextDecoder('utf-8', { fatal: true }).decode(record.request),
      requestKey: captured === null ? undefined : requestKey,
    })
    requireMatch(
      request.groupID === candidate.groupID &&
        request.requestID === record.requestID &&
        normalizeDID(request.requesterDID) === normalizeDID(candidate.credential.id),
      'candidate',
    )

    reason = 'tuple'
    const tuple = snapshot.boundCommit
    requireMatch(
      tuple != null && tuple.position === proof.position && tuple.commitDigest === record.digest,
      'tuple',
    )
    // The judge reads the mutable cached anchor, not the authenticated extension bytes.
    requireMatch(sameValue(candidate.anchor, decodeGroupAnchor(anchor)), 'candidate')
    reason = 'ineligible'
    const known = await knownRecoveryRegistry(source.trust.registry, snapshot.knownRegistry, {
      crypto: candidate.crypto,
    })
    reason = 'tuple'
    const judge = createVerdictJudge({
      group: candidate,
      sourceTree: snapshot.sourceTree,
      known,
      requestID: record.requestID,
      boundCommit: tuple,
    })
    await judge.confirmationKey({ position: proof.position, commitDigest: record.digest })
    requireMatch(tuple.tag === judge.boundCommit()?.tag, 'tuple')

    reason = 'malformed'
    const opened =
      captured === null
        ? await openRecoveryVerdict({
            group: candidate,
            sealed: proof.verdict,
            requestID: record.requestID,
            ephemeralPrivateKey: requestKey,
          })
        : await openRecoveryVerdictFromTrust({
            trust: source.trust,
            sealed: proof.verdict,
            requestID: record.requestID,
            requestKey: requestKey,
            options: params.options ?? {},
          })
    requireMatch(opened.verdict.verdict === 'confirmed', 'unaccepted')
    // Captured signer eligibility and floors were authenticated against origin trust above.
    if (captured !== null)
      requireMatch(
        normalizeDID(opened.signer) !== normalizeDID(candidate.credential.id) &&
          opened.verdict.groupID === candidate.groupID &&
          opened.verdict.requestID === record.requestID &&
          opened.verdict.position === tuple.position &&
          opened.verdict.commitDigest === tuple.commitDigest &&
          opened.verdict.epoch === Number(candidate.epoch) &&
          opened.verdict.tag === judge.boundCommit()?.tag,
        'tuple',
      )
    else if ((await judge.judgeVerdict(opened)) !== 'authoritative')
      throw new RegistryResyncRefusedError({
        reason: (await judge.verdictRefusal(opened)) ?? 'tuple',
      })
  } catch (cause) {
    if (cause instanceof RegistryResyncRefusedError) throw cause
    // biome-ignore lint/style/useErrorCause: The constructor forwards params.cause to Error.
    throw new RegistryResyncRefusedError({ reason, cause })
  }
}
