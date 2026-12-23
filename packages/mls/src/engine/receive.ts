import { equalBytes } from '@sozai/bytes'
import {
  contentTypes,
  createProposal,
  decode,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  type IncomingMessageAction,
  type IncomingMessageCallback,
  isDefaultCredential,
  isDefaultProposal,
  type LeafNode,
  leafNodeSources,
  type MlsFramedMessage,
  mlsMessageDecoder,
  mlsMessageEncoder,
  processMessage as mlsProcessMessage,
  nodeTypes,
  senderTypes,
  wireformats,
} from 'ts-mls'

import type { TokenLookup } from '../capability-tokens.js'
import { advanceTokenSet, citedTokenDigests, tokenSetOf } from '../capability-tokens.js'
import { parseMLSCredentialIdentity } from '../credential.js'
import { decodeControlEnvelope } from '../envelope.js'
import { DecryptSenderMismatchError, StandaloneProposalRefusedError } from '../errors.js'
import { deviceDenyHolderFor, withJudging } from '../group-context.js'
import type {
  GroupHandle,
  GroupHandleDecryptParams,
  GroupHandleDecryptStagedParams,
  LedgerLogEntry,
} from '../group-handle.js'
import { treeBindings } from '../group-tokens.js'
import { assertSenderNotLapsed } from '../lifecycle.js'
import type { YieldOptions } from '../types.js'
import { encodeEnvelope } from './codec.js'
import { didFromCredential } from './credential.js'
import { fromEngineExtensionList } from './extensions.js'
import { type IncomingFacts, incomingFacts } from './incoming.js'
import { recordLeafChanges } from './leaf-changes.js'
import { leafAt } from './lifecycle.js'
import { type NativeContext, type NativeState, nativeContext, nativeState } from './native-state.js'
import { type PrivateCommitFrame, readSenderLeafIndex } from './sender-data.js'
import type { EngineCheckpoint, EngineContext, EngineState } from './state.js'
import { ownedLeaf, stateLeafTree } from './state-access.js'

export type EngineFrame = MlsFramedMessage
type ProcessedBase = {
  newState: EngineState
  consumed: Array<Uint8Array>
  aad: Uint8Array
  senderLeafIndex: number | undefined
}
export type ProcessedFrame = ProcessedBase &
  (
    | { kind: 'newState'; actionTaken: 'accept' | 'reject' }
    | { kind: 'applicationMessage'; message: Uint8Array }
  )
export type ReceiveCallback = (facts: IncomingFacts) => 'accept' | 'reject'
function zeroAll(buffers: Array<Uint8Array>): void {
  for (const buffer of buffers) buffer.fill(0)
}
export function decodeFrame(bytes: Uint8Array): EngineFrame | undefined {
  return decode(mlsMessageDecoder, bytes) as EngineFrame | undefined
}
export function isLeafNode(
  node: NativeState['ratchetTree'][number],
): node is Extract<NonNullable<NativeState['ratchetTree'][number]>, { nodeType: 1 }> {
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
    ? frame.publicMessage.content.commit.path?.leafNode == null
      ? undefined
      : ownedLeaf(frame.publicMessage.content.commit.path.leafNode)
    : undefined
}
function selfRemoval(state: EngineState) {
  return {
    proposalType: defaultProposalTypes.remove,
    remove: { removed: nativeState(state).privatePath.leafIndex },
  }
}
export function selfRemovalFacts(state: EngineState) {
  return incomingFacts(nativeState(state), {
    kind: 'proposal',
    proposal: {
      proposal: selfRemoval(nativeState(state)),
      senderLeafIndex: nativeState(state).privatePath.leafIndex,
    },
  })
}
export async function createSelfRemovalProposal(state: EngineState, context: EngineContext) {
  const result = await createProposal({
    context: nativeContext(context),
    state: nativeState(state),
    proposal: selfRemoval(nativeState(state)),
  })
  zeroAll(result.consumed)
  return { state: result.newState as NativeState, frame: encode(mlsMessageEncoder, result.message) }
}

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

export function readExternalCommit(
  decoded: unknown,
): { did: string | undefined; authenticatedData: Uint8Array } | undefined {
  if (decoded == null || typeof decoded !== 'object') return undefined
  const frame = decoded as { wireformat?: unknown; publicMessage?: unknown }
  if (frame.wireformat !== wireformats.mls_public_message) return undefined
  const pm = frame.publicMessage as { senderType?: unknown; content?: unknown } | undefined
  if (pm == null || pm.senderType !== senderTypes.new_member_commit) return undefined
  const content = pm.content as
    | { contentType?: unknown; commit?: unknown; authenticatedData: Uint8Array }
    | undefined
  if (content == null || content.contentType !== contentTypes.commit) return undefined
  const commit = content.commit as { path?: unknown } | undefined
  const path = commit?.path as { leafNode?: unknown } | undefined
  if (path == null) return { did: undefined, authenticatedData: content.authenticatedData }
  const leafNode = path.leafNode as { credential?: unknown } | undefined
  const credential = leafNode?.credential as { identity?: unknown } | undefined
  if (credential == null || !(credential.identity instanceof Uint8Array)) {
    return { did: undefined, authenticatedData: content.authenticatedData }
  }
  try {
    return {
      did: parseMLSCredentialIdentity(credential.identity).id,
      authenticatedData: content.authenticatedData,
    }
  } catch {
    return { did: undefined, authenticatedData: content.authenticatedData }
  }
}

export type ExternalCommitAuthenticatesParams = {
  tokens: TokenLookup
  ledger: Array<LedgerLogEntry>
  state: EngineState
  context: EngineContext
  decoded: unknown
  opts: YieldOptions
}

export async function externalCommitAuthenticates({
  tokens,
  ledger,
  state,
  context,
  decoded,
  opts,
}: ExternalCommitAuthenticatesParams): Promise<boolean> {
  try {
    const external = readExternalCommit(decoded)
    const leaf = readExternalLeaf(decoded)
    if (external == null || leaf?.identity == null) return false
    const envelope = decodeControlEnvelope(external.authenticatedData)
    if (!envelope.ok) return false
    const lookup: TokenLookup = {
      held: tokens.held,
      carried: tokenSetOf(envelope.envelope.tokens ?? []),
    }
    const pathBinding = {
      ...parseMLSCredentialIdentity(leaf.identity).controller,
      leafKey: leaf.signaturePublicKey,
    }
    const run = (context: EngineContext) =>
      mlsProcessMessage({
        context: nativeContext(context),
        state: nativeState(state),
        message: decoded as MlsFramedMessage,
        callback: (incoming): IncomingMessageAction => {
          const facts = incomingFacts(state, incoming)
          advanceTokenSet({
            ...lookup,
            cited: citedTokenDigests({
              leaves: [...treeBindings(facts.candidate), pathBinding],
              ledger,
            }),
          })
          return 'reject'
        },
      })
    const holder = deviceDenyHolderFor(nativeContext(context))
    const result =
      holder == null
        ? await run(nativeContext(context))
        : await withJudging({
            context: nativeContext(context),
            tokens: lookup,
            judging: {
              ...(holder.judging?.() ?? { stage: 'full', mode: 'admit' }),
              tokens: lookup,
              yield: opts.yield,
            },
            fn: run,
          })

    zeroAll(result.consumed)
    return result.kind === 'newState' && result.actionTaken === 'reject'
  } catch {
    return false
  }
}

export type DecryptParams = {
  state: EngineState
  context: EngineContext
  group: GroupHandle
  params: GroupHandleDecryptParams
}

export async function decrypt({
  state,
  context,
  group,
  params: { message, ...opts },
}: DecryptParams) {
  const decoded = decode(mlsMessageDecoder, message)
  if (decoded == null) throw new Error('decrypt: failed to decode MLSMessage')

  const pm = readPrivateFrame(decoded, contentTypes.application)
  if (pm == null) throw new Error('decrypt: not a PrivateMessage application frame')

  if (opts?.expectedAAD != null && !equalBytes(pm.authenticatedData, opts.expectedAAD)) {
    throw new Error('decrypt: frame authenticated data does not match expected AAD')
  }

  const historical = nativeState(state).historicalReceiverData.get(pm.epoch)
  const epochTree = historical?.ratchetTree ?? nativeState(state).ratchetTree
  const leafIndex = await readSenderLeafIndex({
    context: nativeContext(context),
    senderDataSecret:
      historical?.senderDataSecret ?? nativeState(state).keySchedule.senderDataSecret,
    pm,
  })
  await assertSenderNotLapsed({
    tokens: group.tokenLookup(pm.epoch),
    group,
    tree: stateLeafTree({ ...nativeState(state), ratchetTree: epochTree } as NativeState),
    leafIndex,
    extensions: fromEngineExtensionList(
      (historical?.groupContext ?? nativeState(state).groupContext).extensions,
    ),
  })
  const result = await mlsProcessMessage({
    context: nativeContext(context),
    state: nativeState(state),
    message: decoded as MlsFramedMessage,
  })
  if (result.kind !== 'applicationMessage') {
    throw new Error('decrypt: frame was not an application message')
  }
  if (result.senderLeafIndex !== leafIndex) throw new DecryptSenderMismatchError()
  const senderLeaf = leafIndex == null ? undefined : leafAt(epochTree, leafIndex)
  const senderDID = senderLeaf == null ? undefined : didFromCredential(senderLeaf.credential)
  return {
    state: result.newState as NativeState,
    consumed: result.consumed,
    opened: { payload: result.message, aad: result.aad, ...(senderDID != null && { senderDID }) },
  }
}

export type DecryptStagedParams = {
  checkpoint: EngineCheckpoint
  context: EngineContext
  group: GroupHandle
  params: GroupHandleDecryptStagedParams
}

export async function decryptStaged({
  checkpoint,
  context,
  group,
  params: { message, opts, persist },
}: DecryptStagedParams) {
  const state = nativeState(checkpoint.state)
  const decoded = decode(mlsMessageDecoder, message)
  if (decoded == null) throw new Error('decryptStaged: failed to decode MLSMessage')

  const pm = readPrivateFrame(decoded, contentTypes.application)
  if (pm == null) throw new Error('decryptStaged: not a PrivateMessage application frame')
  if (opts.expectedAAD != null && !equalBytes(pm.authenticatedData, opts.expectedAAD)) {
    throw new Error('decryptStaged: frame authenticated data does not match expected AAD')
  }
  const historical = nativeState(state).historicalReceiverData.get(pm.epoch)
  const epochTree = historical?.ratchetTree ?? nativeState(state).ratchetTree
  const leafIndex = await readSenderLeafIndex({
    context: nativeContext(context),
    senderDataSecret:
      historical?.senderDataSecret ?? nativeState(state).keySchedule.senderDataSecret,
    pm,
  })
  await assertSenderNotLapsed({
    tokens: group.tokenLookup(pm.epoch),
    group,
    tree: stateLeafTree({ ...nativeState(state), ratchetTree: epochTree } as NativeState),
    leafIndex,
    extensions: fromEngineExtensionList(
      (historical?.groupContext ?? nativeState(state).groupContext).extensions,
    ),
  })
  const result = await mlsProcessMessage({
    context: nativeContext(context),
    state: nativeState(state),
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
    encodeEnvelope({ state: result.newState as NativeState, reservation: checkpoint.reservation }),
    opened,
  )
  return { state: result.newState as NativeState, consumed: result.consumed, opened }
}

export type AuthenticatedCommitHeaderParams = {
  tokens: TokenLookup
  ledger: Array<LedgerLogEntry>
  state: EngineState
  context: EngineContext
  commit: Uint8Array
  didOfLeaf: (index: number) => string | undefined
  opts: YieldOptions
}

export async function authenticatedCommitHeader({
  tokens,
  ledger,
  state,
  context,
  commit,
  didOfLeaf,
  opts,
}: AuthenticatedCommitHeaderParams) {
  let decoded: unknown
  try {
    decoded = decode(mlsMessageDecoder, commit)
  } catch {
    return null
  }
  if (decoded == null) return null
  const epoch = readCommitHeader(decoded as EngineFrame)?.epoch
  if (epoch == null) return null

  const external = readExternalCommit(decoded)
  if (external != null) {
    const authentic =
      external.did != null &&
      (await externalCommitAuthenticates({
        tokens,
        ledger,
        state: nativeState(state),
        context: nativeContext(context),
        decoded,
        opts,
      }))
    return {
      epoch,
      external: true,
      ...(authentic && { committerDID: external.did }),
    }
  }

  const pm = readPrivateFrame(decoded, contentTypes.commit)

  if (pm == null) return null

  const leafIndex = await readSenderLeafIndex({
    context: nativeContext(context),
    senderDataSecret: nativeState(state).keySchedule.senderDataSecret,
    pm,
  })
  if (leafIndex == null) return { epoch }
  const committerDID = didOfLeaf(leafIndex)
  return committerDID == null ? { epoch } : { epoch, committerDID, committerLeafIndex: leafIndex }
}

type RunFrameParams = {
  state: EngineState
  context: EngineContext
  frame: EngineFrame
  action?: ReceiveCallback
}

async function runFrame({ state, context, frame, action }: RunFrameParams) {
  let commit: Extract<Parameters<IncomingMessageCallback>[0], { kind: 'commit' }> | undefined
  const result = await mlsProcessMessage({
    context: nativeContext(context),
    state: nativeState(state),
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
      } else {
        commit = incoming
      }
      return action?.(incomingFacts(nativeState(state), incoming)) ?? 'accept'
    },
  })
  if (commit != null && result.kind === 'newState' && result.actionTaken === 'accept')
    recordLeafChanges({
      before: state,
      after: result.newState as NativeState,
      proposals: commit.proposals,
      external: commit.senderLeafIndex == null,
    })
  return result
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
  const judgingContext: NativeContext = {
    ...nativeContext(context),
    authService: { batchSize: 1, validateCredentialBatch: async () => ({ kind: 'ok' }) },
  }
  await runFrame({
    state: nativeState(state),
    context: judgingContext,
    frame,
    action: (seen) => {
      incoming = seen
      return 'reject'
    },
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
  if (readApplicationFrame(frame) == null && callback != null) {
    const facts = await prejudge({
      state: nativeState(state),
      context: nativeContext(context),
      frame,
    })
    if (facts != null) await judge(facts)
  }
  const result = await runFrame({ state, context, frame, action: callback })
  const base = {
    newState: result.newState as NativeState,
    consumed: result.consumed,
    aad: result.aad,
    senderLeafIndex: result.senderLeafIndex,
  }
  return result.kind === 'newState'
    ? { ...base, kind: 'newState', actionTaken: result.actionTaken }
    : { ...base, kind: 'applicationMessage', message: result.message }
}

export function readPublicCommitData(decoded: unknown): Uint8Array | undefined {
  const frame = decoded as {
    wireformat?: number
    publicMessage?: { content?: { contentType?: number; authenticatedData?: Uint8Array } }
  }
  if (
    frame.wireformat !== wireformats.mls_public_message ||
    frame.publicMessage?.content?.contentType !== contentTypes.commit
  )
    return undefined
  return frame.publicMessage.content.authenticatedData
}
