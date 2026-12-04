import { equalBytes } from '@sozai/bytes'
import {
  contentTypes,
  createProposal,
  decode,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  type IncomingMessageAction,
  isDefaultCredential,
  isDefaultProposal,
  type LeafNode,
  leafNodeSources,
  type MlsFramedMessage,
  mlsMessageDecoder,
  mlsMessageEncoder,
  processMessage as mlsProcessMessage,
  nodeTypes,
  type ProcessMessageResult,
  senderTypes,
  wireformats,
} from 'ts-mls'

import { parseMLSCredentialIdentity } from '../credential.js'
import { DecryptSenderMismatchError, StandaloneProposalRefusedError } from '../errors.js'
import { deviceDenyHolderFor, withJudging } from '../group-context.js'
import type {
  GroupHandle,
  GroupHandleDecryptParams,
  GroupHandleDecryptStagedParams,
} from '../group-handle.js'
import { assertSenderNotLapsed, leafAt } from '../lifecycle.js'
import type { YieldOptions } from '../types.js'
import { encodeEnvelope } from './codec.js'
import { didFromCredential } from './credential.js'
import { fromEngineExtensionList } from './extensions.js'
import { type IncomingFacts, incomingFacts } from './incoming.js'
import { type PrivateCommitFrame, readSenderLeafIndex } from './sender-data.js'
import type { EngineCheckpoint, EngineContext, EngineState } from './state.js'

export type EngineFrame = MlsFramedMessage
export type ProcessedFrame = ProcessMessageResult extends infer Result
  ? Result extends { newState: unknown }
    ? Omit<Result, 'newState'> & { newState: EngineState }
    : never
  : never
export type ReceiveCallback = (facts: IncomingFacts) => 'accept' | 'reject'
function zeroAll(buffers: Array<Uint8Array>): void {
  for (const buffer of buffers) buffer.fill(0)
}
export function decodeFrame(bytes: Uint8Array): EngineFrame | undefined {
  return decode(mlsMessageDecoder, bytes) as EngineFrame | undefined
}
export function isLeafNode(
  node: EngineState['ratchetTree'][number],
): node is Extract<NonNullable<EngineState['ratchetTree'][number]>, { nodeType: 1 }> {
  return node != null && node.nodeType === nodeTypes.leaf
}
export function isBasicCredential(credential: LeafNode['credential']) {
  return (
    isDefaultCredential(credential) && credential.credentialType === defaultCredentialTypes.basic
  )
}
export function isKeyPackageLeaf(leaf: LeafNode) {
  return leaf.leafNodeSource === leafNodeSources.key_package
}
export function readApplicationFrame(frame: unknown) {
  return readPrivateFrame(frame, contentTypes.application)
}
export type CommitHeader = { epoch: bigint; external?: true }

export function readCommitHeader(frame: EngineFrame): CommitHeader | undefined {
  const external = readExternalCommit(frame)
  if (external != null && frame.wireformat === wireformats.mls_public_message)
    return { epoch: frame.publicMessage.content.epoch, external: true }
  const member = readPrivateFrame(frame, contentTypes.commit)
  return member == null ? undefined : { epoch: member.epoch }
}

export function isCommitFrame(decoded: unknown) {
  const frame = decoded as EngineFrame
  return (
    readPrivateFrame(decoded, contentTypes.commit) != null ||
    (frame.wireformat === wireformats.mls_public_message &&
      frame.publicMessage.content.contentType === contentTypes.commit)
  )
}
export function readProposalEpoch(decoded: unknown) {
  const frame = decoded as EngineFrame
  return (
    readPrivateFrame(decoded, contentTypes.proposal)?.epoch ??
    (frame.wireformat === wireformats.mls_public_message &&
    frame.publicMessage.content.contentType === contentTypes.proposal
      ? frame.publicMessage.content.epoch
      : undefined)
  )
}
export function readExternalLeaf(decoded: unknown) {
  const frame = decoded as EngineFrame
  return frame.wireformat === wireformats.mls_public_message &&
    frame.publicMessage.content.contentType === contentTypes.commit &&
    frame.publicMessage.senderType === senderTypes.new_member_commit
    ? frame.publicMessage.content.commit.path?.leafNode
    : undefined
}
function selfRemoval(state: EngineState) {
  return {
    proposalType: defaultProposalTypes.remove,
    remove: { removed: state.privatePath.leafIndex },
  }
}
export function selfRemovalFacts(state: EngineState) {
  return incomingFacts(state, {
    kind: 'proposal',
    proposal: { proposal: selfRemoval(state), senderLeafIndex: state.privatePath.leafIndex },
  })
}
export async function createSelfRemovalProposal(state: EngineState, context: EngineContext) {
  const result = await createProposal({ context, state, proposal: selfRemoval(state) })
  zeroAll(result.consumed)
  return { state: result.newState as EngineState, frame: encode(mlsMessageEncoder, result.message) }
}
/**
 * Read a PrivateMessage commit's cleartext `authenticatedData`, available before
 * any epoch secret. Returns undefined for anything that is not a PrivateMessage of
 * contentType commit (those keep the pre-envelope path). Narrows the `unknown`
 * frame structurally, not by cast.
 */
export function readPrivateCommit(decoded: unknown): { authenticatedData: Uint8Array } | undefined {
  if (decoded == null || typeof decoded !== 'object') return undefined
  const frame = decoded as { wireformat?: unknown; privateMessage?: unknown }
  if (frame.wireformat !== wireformats.mls_private_message) return undefined
  const pm = frame.privateMessage as
    | { contentType?: unknown; authenticatedData?: unknown }
    | undefined
  if (pm == null || pm.contentType !== contentTypes.commit) return undefined
  const data = pm.authenticatedData
  return { authenticatedData: data instanceof Uint8Array ? data : new Uint8Array() }
}

/**
 * Narrow a decoded frame to the PrivateMessage fields sender-data decrypt reads, for one
 * content type. Returns undefined for anything that is not a PrivateMessage of that type.
 *
 * The sender-data derivation (RFC 9420 §6.3.2) is content-type-agnostic - the type is one
 * byte of the AAD - so the same read serves a commit's committer and an application
 * message's author.
 */
export function readPrivateFrame(
  decoded: unknown,
  contentType: number,
): PrivateCommitFrame | undefined {
  if (decoded == null || typeof decoded !== 'object') return undefined
  const frame = decoded as { wireformat?: unknown; privateMessage?: unknown }
  if (frame.wireformat !== wireformats.mls_private_message) return undefined
  const pm = frame.privateMessage as
    | {
        groupId?: unknown
        epoch?: unknown
        contentType?: unknown
        encryptedSenderData?: unknown
        ciphertext?: unknown
        authenticatedData?: unknown
      }
    | undefined
  if (pm == null || pm.contentType !== contentType) return undefined
  if (
    !(pm.groupId instanceof Uint8Array) ||
    typeof pm.epoch !== 'bigint' ||
    !(pm.encryptedSenderData instanceof Uint8Array) ||
    !(pm.ciphertext instanceof Uint8Array) ||
    !(pm.authenticatedData instanceof Uint8Array)
  ) {
    return undefined
  }
  return {
    groupId: pm.groupId,
    epoch: pm.epoch,
    contentType: pm.contentType,
    encryptedSenderData: pm.encryptedSenderData,
    ciphertext: pm.ciphertext,
    authenticatedData: pm.authenticatedData,
  }
}

/**
 * Read the DID an external-join commit CLAIMS control of. An external join is a
 * PublicMessage from a joining non-member (senderType new_member_commit) carrying a
 * commit; the committer holds no pre-commit leaf, so its DID rides the commit's own
 * UpdatePath leaf credential. Returns undefined for anything else (keeps the
 * pre-envelope path). Returns `{ did: undefined }` when the UpdatePath is absent or
 * the leaf credential does not resolve to a basic-credential DID - cannot be a valid
 * resync, so the caller rejects it. Narrows structurally.
 *
 * CLAIMS, not proves: this reads the credential and checks no signature, and the
 * credential is a plain field any publisher can write. The DID it yields is the
 * frame's word until {@link GroupHandle.readCommitHeader} has authenticated it, and
 * a caller that reports it unauthenticated hands a forger the choice of committer.
 */
export function readExternalCommit(decoded: unknown): { did: string | undefined } | undefined {
  if (decoded == null || typeof decoded !== 'object') return undefined
  const frame = decoded as { wireformat?: unknown; publicMessage?: unknown }
  if (frame.wireformat !== wireformats.mls_public_message) return undefined
  const pm = frame.publicMessage as { senderType?: unknown; content?: unknown } | undefined
  if (pm == null || pm.senderType !== senderTypes.new_member_commit) return undefined
  const content = pm.content as { contentType?: unknown; commit?: unknown } | undefined
  if (content == null || content.contentType !== contentTypes.commit) return undefined
  const commit = content.commit as { path?: unknown } | undefined
  const path = commit?.path as { leafNode?: unknown } | undefined
  if (path == null) return { did: undefined }
  const leafNode = path.leafNode as { credential?: unknown } | undefined
  const credential = leafNode?.credential as { identity?: unknown } | undefined
  if (credential == null || !(credential.identity instanceof Uint8Array)) {
    return { did: undefined }
  }
  try {
    return { did: parseMLSCredentialIdentity(credential.identity).id }
  } catch {
    return { did: undefined }
  }
}

export async function externalCommitAuthenticates(
  state: EngineState,
  context: EngineContext,
  decoded: unknown,
  opts: YieldOptions,
): Promise<boolean> {
  try {
    const run = (context: EngineContext) =>
      mlsProcessMessage({
        context,
        state,
        message: decoded as MlsFramedMessage,
        callback: (): IncomingMessageAction => 'reject',
      })
    const holder = deviceDenyHolderFor(context)
    const result =
      holder == null
        ? await run(context)
        : await withJudging(
            context,
            {
              ...(holder.judging?.() ?? { stage: 'full', mode: 'admit' }),
              yield: opts.yield,
            },
            run,
          )
    // Zeroed rather than assumed empty: the refusal path hands back nothing to retire today,
    // and this must not become a way to leak retired key material if that ever changes.
    zeroAll(result.consumed)
    return result.kind === 'newState' && result.actionTaken === 'reject'
  } catch {
    return false
  }
}

export async function decrypt(
  state: EngineState,
  context: EngineContext,
  group: GroupHandle,
  { message, ...opts }: GroupHandleDecryptParams,
) {
  const decoded = decode(mlsMessageDecoder, message)
  if (decoded == null) throw new Error('decrypt: failed to decode MLSMessage')

  const pm = readPrivateFrame(decoded, contentTypes.application)
  if (pm == null) throw new Error('decrypt: not a PrivateMessage application frame')
  // Pre-open: reject a wrong-topic frame from its CLEARTEXT authenticatedData before
  // mlsProcessMessage consumes a ratchet generation. Same lane as the sender-leaf read below.
  if (opts?.expectedAAD != null && !equalBytes(pm.authenticatedData, opts.expectedAAD)) {
    throw new Error('decrypt: frame authenticated data does not match expected AAD')
  }
  // Read the sender BEFORE opening: the sender-data secret is epoch-level and this
  // consumes no ratchet key, so a frame that then fails to open has cost nothing.
  const historical = state.historicalReceiverData.get(pm.epoch)
  const epochTree = historical?.ratchetTree ?? state.ratchetTree
  const leafIndex = await readSenderLeafIndex(
    context,
    historical?.senderDataSecret ?? state.keySchedule.senderDataSecret,
    pm,
  )
  await assertSenderNotLapsed({
    group,
    tree: epochTree,
    leafIndex,
    extensions: fromEngineExtensionList(
      (historical?.groupContext ?? state.groupContext).extensions,
    ),
  })
  const result = await mlsProcessMessage({
    context,
    state,
    message: decoded as MlsFramedMessage,
  })
  if (result.kind !== 'applicationMessage') {
    throw new Error('decrypt: frame was not an application message')
  }
  if (result.senderLeafIndex !== leafIndex) throw new DecryptSenderMismatchError()
  const senderLeaf = leafIndex == null ? undefined : leafAt(epochTree, leafIndex)
  const senderDID = senderLeaf == null ? undefined : didFromCredential(senderLeaf.credential)
  return {
    state: result.newState as EngineState,
    consumed: result.consumed,
    opened: { payload: result.message, aad: result.aad, ...(senderDID != null && { senderDID }) },
  }
}

export async function decryptStaged(
  checkpoint: EngineCheckpoint,
  context: EngineContext,
  group: GroupHandle,
  { message, opts, persist }: GroupHandleDecryptStagedParams,
) {
  const state = checkpoint.state
  const decoded = decode(mlsMessageDecoder, message)
  if (decoded == null) throw new Error('decryptStaged: failed to decode MLSMessage')

  const pm = readPrivateFrame(decoded, contentTypes.application)
  if (pm == null) throw new Error('decryptStaged: not a PrivateMessage application frame')
  if (opts.expectedAAD != null && !equalBytes(pm.authenticatedData, opts.expectedAAD)) {
    throw new Error('decryptStaged: frame authenticated data does not match expected AAD')
  }
  const historical = state.historicalReceiverData.get(pm.epoch)
  const epochTree = historical?.ratchetTree ?? state.ratchetTree
  const leafIndex = await readSenderLeafIndex(
    context,
    historical?.senderDataSecret ?? state.keySchedule.senderDataSecret,
    pm,
  )
  await assertSenderNotLapsed({
    group,
    tree: epochTree,
    leafIndex,
    extensions: fromEngineExtensionList(
      (historical?.groupContext ?? state.groupContext).extensions,
    ),
  })
  const result = await mlsProcessMessage({
    context,
    state,
    message: decoded as MlsFramedMessage,
  })
  if (result.kind !== 'applicationMessage') {
    throw new Error('decryptStaged: frame was not an application message')
  }
  if (result.senderLeafIndex !== leafIndex) throw new DecryptSenderMismatchError()
  const senderLeaf = leafIndex == null ? undefined : leafAt(epochTree, leafIndex)
  const senderDID = senderLeaf == null ? undefined : didFromCredential(senderLeaf.credential)
  if (senderDID == null) throw new Error('decryptStaged: unnamed sender')
  const opened = { payload: result.message, senderDID, aad: result.aad }
  await persist(
    encodeEnvelope({ state: result.newState as EngineState, reservation: checkpoint.reservation }),
    opened,
  )
  return { state: result.newState as EngineState, consumed: result.consumed, opened }
}

export async function authenticatedCommitHeader(
  state: EngineState,
  context: EngineContext,
  commit: Uint8Array,
  didOfLeaf: (index: number) => string | undefined,
  opts: YieldOptions,
) {
  let decoded: unknown
  try {
    decoded = decode(mlsMessageDecoder, commit)
  } catch {
    // ts-mls `decode` throws CodecError on malformed/truncated frames; the contract is
    // "null for bytes that are not a Commit", and the lane treats null as poison (advance
    // the cursor, never retry). An unguarded throw would instead wedge the commit lane on
    // this frame forever. Mirrors readMessageEpoch, which guards this same decode.
    return null
  }
  if (decoded == null) return null
  const epoch = readCommitHeader(decoded as EngineFrame)?.epoch
  if (epoch == null) return null

  // External-join commit: the committer holds no pre-commit leaf, so its DID rides the
  // commit's own UpdatePath leaf. No tree lookup, no sender-data decrypt.
  //
  // `external: true` is reported, not just consumed to find the committer: a resync rejoin
  // is invisible to every before/after diff a caller could run - it changes no member DID
  // (the roster already held it); its leaf lands on the leftmost blank and may shift, but
  // the DID set is unchanged. A caller that must know the group's membership shifted has no
  // other way to see it, so the fact is surfaced here rather than discarded. Absent means a
  // member commit.
  const external = readExternalCommit(decoded)
  if (external != null) {
    // It IS a commit, so it gets a header even when the leaf credential will not parse to a
    // DID and even when the signature will not verify - the epoch is readable and the
    // caller's epoch rows are entitled to it. Only the committer goes missing.
    //
    // The signature is checkable only where this handle holds the GroupContext the commit's
    // signature is bound to, which is the epoch this handle stands at. A commit framed
    // anywhere else comes back with no committer - indistinguishable, from here, from a
    // forgery, and treated as one.
    const authentic =
      external.did != null && (await externalCommitAuthenticates(state, context, decoded, opts))
    return {
      epoch,
      external: true,
      ...(authentic && { committerDID: external.did }),
    }
  }

  const pm = readPrivateFrame(decoded, contentTypes.commit)
  // The ONLY "not a Commit" verdict on this path, and the only thing `null` is for: the
  // frame is not a PrivateMessage of contentType commit. Both of those fields are cleartext,
  // so this verdict needs no key and is the same at every epoch.
  if (pm == null) return null
  // From here the bytes ARE a commit, and every exit carries its epoch. The committer is
  // what may be missing: sender-data is sealed under the epoch secret this handle holds
  // right now, so a commit framed at any other epoch decrypts to nothing, and a leaf this
  // tree does not hold resolves to nobody. Neither is a reason to call the frame garbage.
  const leafIndex = await readSenderLeafIndex(context, state.keySchedule.senderDataSecret, pm)
  if (leafIndex == null) return { epoch }
  const committerDID = didOfLeaf(leafIndex)
  return committerDID == null ? { epoch } : { epoch, committerDID }
}

function runFrame(
  state: EngineState,
  context: EngineContext,
  frame: EngineFrame,
  action?: ReceiveCallback,
) {
  return mlsProcessMessage({
    context,
    state,
    message: frame,
    callback: (incoming) => {
      if (incoming.kind === 'proposal') {
        const { proposal } = incoming.proposal
        if (
          isDefaultProposal(proposal) &&
          (proposal.proposalType === defaultProposalTypes.add ||
            proposal.proposalType === defaultProposalTypes.update)
        )
          throw new StandaloneProposalRefusedError()
      }
      return action?.(incomingFacts(state, incoming)) ?? 'accept'
    },
  })
}
export async function prejudge({
  state,
  context,
  frame,
}: {
  state: EngineState
  context: EngineContext
  frame: EngineFrame
}): Promise<IncomingFacts | undefined> {
  let incoming: IncomingFacts | undefined
  await runFrame(state, context, frame, (seen) => {
    incoming = seen
    return 'reject'
  })
  return incoming
}
export async function processFrame({
  state,
  context,
  frame,
  callback,
  prejudge: judge,
}: {
  state: EngineState
  context: EngineContext
  frame: EngineFrame
  callback?: ReceiveCallback
  prejudge: (facts: IncomingFacts) => Promise<void>
}): Promise<ProcessedFrame> {
  // A rejected private frame advances the upstream ratchet; discard that returned state.
  // Both passes must read the same state.
  if (readApplicationFrame(frame) == null && callback != null) {
    const facts = await prejudge({ state, context, frame })
    if (facts != null) await judge(facts)
  }
  return (await runFrame(state, context, frame, callback)) as ProcessedFrame
}
