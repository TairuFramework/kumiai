import type { OwnIdentity } from '@kokuin/token'
import { createFullIdentity, getSignatureInfo, normalizeDID } from '@kokuin/token'
import {
  buildGroupAnchorExtension,
  buildLedgerHeadExtension,
  type ClientState,
  type CommitPolicyContext,
  CommitRejectedError,
  CommitValidationUnavailableError,
  computeHead,
  controllerOf,
  DEVICE_ENTRY_TYPE,
  type DeviceValue,
  decodeClientState,
  decodeGroupAnchor,
  defaultCommitPolicy,
  encodeClientState,
  encodeControlEnvelope,
  foldEnvelope,
  GROUP_ANCHOR_EXTENSION_TYPE,
  GroupHandle,
  type GroupMember,
  type GroupOptions,
  type HoldingToken,
  GroupRestoreError as InvalidCandidateError,
  LEDGER_HEAD_EXTENSION_TYPE,
  type LeafBinding,
  LeafLapsedError,
  ledgerEntryDigest,
  type MemberCredential,
  MissingLedgerEntriesError,
  parseMLSCredentialIdentity,
  readLedgerHead,
  restoreGroup,
  restrictCommitAuthoring,
  revokeWithProof,
  type SendAdmission,
  signLedgerEntry,
  type VerifiedLedgerEntry,
  verifyLedgerEntry,
  withCommitPermit,
} from '@kumiai/mls'
import {
  assertApplicationSend,
  reserveApplicationKernel,
  serializeHandle,
  withReservationLock,
} from '@kumiai/mls/testing'
import {
  type ControlValidationPort,
  DeliveredEntryCopyError,
  decodeCommitFrame,
  decodeHandshakeFrame,
  encodeLedgerEntries,
  type GroupMLS,
  type HostBuilt,
  LedgerEntryRefusedError,
  type Operation,
  OperationRejectedError,
} from '@kumiai/rpc'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { defer } from '@sozai/async'
import { fromB64U, toB64U } from '@sozai/codec'
import {
  contentTypes,
  decode,
  defaultKeyRetentionConfig,
  defaultProposalTypes,
  type EpochReceiverData,
  encode,
  type GenerationSecret,
  type KeyPackage,
  type LeafNode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  type PrivateMessage,
  type ProposalWithSender,
  protocolVersions,
  type SecretTree,
  wireformats,
} from 'ts-mls'

import { authorPrivateCommit } from '../../../mls/lib/authoring.js'
import {
  assertAutoRotation,
  decodeAutoRotationCandidate,
  isAutoRotation,
} from '../../src/auto-rotation.js'
import { decodeControlJournal } from '../../src/control-journal.js'
import { ENTRY_SEAL_LABEL, openEntries, sealEntries } from '../../src/crypto.js'
import { decodeStoredValue, encodeStoredValue } from '../../src/persistence-codec.js'
import {
  bindSourceControlPrimitives,
  type ManagedBuildInput,
} from '../../src/registry/source-control-commands.js'
import {
  encodeMemoryKeyPackage,
  encodeMemoryLeaf,
  type MemoryLeafCommit,
  memoryExternalSignatureInput,
  memoryLeafProjection,
  verifyMemoryLeafInputs,
} from './memory-leaves.js'
import { requireValue } from './require-value.js'

type MemoryMLS = GroupMLS & {
  ledgerTokens(): Array<string>
  authenticatedLedgerHead(): string
  applyLedgerEntries(tokens: Array<string>): Promise<void>
  bootstrapLedger(tokens: Array<string>, persist?: () => Promise<void> | void): Promise<void>
  memberSlots(): Array<[number, string]>
  setReceiveState(state: Uint8Array): void
  setReceiveHistory(history: Array<[number, { identity: string; state: Uint8Array }]>): void
  receiveHistory(): Array<[number, { identity: string; state: Uint8Array }]>
  carryReceiveProgress(candidate: MemoryMLS): void
  epoch(): number
  authenticator(): Uint8Array
  serializeState(): Uint8Array
  restoreState(bytes: Uint8Array): void
  buildCommit(
    tokens?: Array<string>,
    options?: { adds?: Array<string>; removes?: Array<string> },
  ): Uint8Array
  adopt(commit: Uint8Array): void | Promise<void>
}

const memoryModule = (await import(
  new URL('../../../rpc/test/fixtures/memory-group-mls.ts', import.meta.url).href
)) as {
  verifyMemoryCommitTag(bytes: Uint8Array, authenticator: Uint8Array): boolean
  decodeMemoryCommit(bytes: Uint8Array): MemoryLeafCommit | null
  tagMemoryCommit(bytes: Uint8Array, authenticator: Uint8Array): Uint8Array
  memoryCheckpointFrame(body: Record<string, unknown>, secret: Uint8Array): Uint8Array
  createMemoryGroupMLS(params: {
    openEntries?: (blob: Uint8Array) => Uint8Array | Promise<Uint8Array>
    deliveredCopyError?: typeof DeliveredEntryCopyError
    groupID: string
    localDID?: string
    epoch: number
    recoverySecret: Uint8Array
    members?: Array<string>
    memberSlots?: Array<[number, string]>
    retainKeysForEpochs?: number
    ledgerEntries?: Array<string>
    entryDigest: typeof ledgerEntryDigest
    computeLedgerHead(ids: Array<string>): string
    validateLedgerEntries(tokens: Array<string>, previous: Array<string> | null): Promise<void>
  }): MemoryMLS
}
const { createMemoryGroupMLS, memoryCheckpointFrame } = memoryModule
const { verifyDeviceEntry } = (await import(
  new URL('../../../mls/src/device-proof.ts', import.meta.url).href
)) as {
  verifyDeviceEntry(
    entry: VerifiedLedgerEntry<DeviceValue>,
    context: {
      bindingOfDID(did: string): LeafBinding | undefined
      controllerOf(did: string): string | undefined
    },
  ): Promise<boolean>
}
const { assertSenderNotLapsed } = (await import(
  new URL('../../../mls/lib/lifecycle.js', import.meta.url).href
)) as {
  assertSenderNotLapsed(params: {
    group: GroupHandle
    tree: ClientState['ratchetTree']
    leafIndex: number
    extensions: ClientState['groupContext']['extensions']
  }): Promise<void>
}
const { buildCommitPolicyContext } = (await import(
  new URL('../../../mls/src/group-handle.ts', import.meta.url).href
)) as {
  buildCommitPolicyContext(
    handle: GroupHandle,
    args: {
      baseRoster: GroupHandle['roster']
      candidateRoster: GroupHandle['roster']
      entryIDs: Array<string>
      enactedDeviceEntries: Array<{ subject: string; op: DeviceValue['op'] }>
    },
  ): CommitPolicyContext
}
const { fakeEpochSecret } = (await import(
  new URL('../../../rpc/test/fixtures/fake-crypto.ts', import.meta.url).href
)) as {
  fakeEpochSecret(epoch: number, label: string, length: number, secret: Uint8Array): Uint8Array
}

// The port's epoch/digest/envelope helpers consume MLS framing. The crypto body remains independent.
export function frameMemoryCommit(commit: Uint8Array, groupID: string): Uint8Array {
  const body = memoryModule.decodeMemoryCommit(commit)
  if (body === null) throw new Error('Invalid memory commit body')
  return encode(mlsMessageEncoder, {
    version: protocolVersions.mls10,
    wireformat: wireformats.mls_private_message,
    privateMessage: {
      groupId: new TextEncoder().encode(groupID),
      epoch: BigInt(body.epoch),
      contentType: contentTypes.commit,
      authenticatedData: encodeControlEnvelope({ v: 1, entries: body.entryIDs }),
      encryptedSenderData: new Uint8Array(),
      ciphertext: commit.slice(),
    },
  })
}

function memoryCommitBody(commit: Uint8Array, groupID?: string): Uint8Array {
  if (memoryModule.decodeMemoryCommit(commit) !== null) return commit
  const message = decode(mlsMessageDecoder, commit)
  if (message?.wireformat !== wireformats.mls_private_message)
    throw new Error('Not a memory commit')
  const id = new TextDecoder().decode(message.privateMessage.groupId)
  if (groupID !== undefined && id !== groupID) throw new Error('Memory commit group mismatch')
  const body = message.privateMessage.ciphertext
  if (!sameBytes(commit, frameMemoryCommit(body, id)))
    throw new Error('Invalid memory commit frame')
  return body
}

function decodeMemoryCommit(commit: Uint8Array) {
  try {
    return memoryModule.decodeMemoryCommit(memoryCommitBody(commit))
  } catch {
    return null
  }
}
function verifyMemoryCommitTag(commit: Uint8Array, authenticator: Uint8Array): boolean {
  try {
    return memoryModule.verifyMemoryCommitTag(memoryCommitBody(commit), authenticator)
  } catch {
    return false
  }
}

const { prepareLifecycleGate, rejectionReason } = (await import(
  new URL('../../../mls/lib/lifecycle.js', import.meta.url).href
)) as {
  prepareLifecycleGate(params: {
    group: GroupHandle
    entries: Array<VerifiedLedgerEntry>
    candidateRegistry: GroupHandle['registry']
    context: CommitPolicyContext
    externalLeaf?: LeafNode
  }): Promise<{
    check(incoming: {
      kind: 'commit'
      senderLeafIndex?: number
      proposals: Array<ProposalWithSender>
    }): Promise<void>
    postApply(state: ClientState): Promise<void>
  }>
  rejectionReason(error: unknown): 'binding' | 'lapse' | 'floor' | 'policy' | 'invalid'
}
const { verifyLeafCredential } = (await import(
  new URL('../../../mls/lib/authentication.js', import.meta.url).href
)) as {
  verifyLeafCredential(
    credential: LeafNode['credential'],
    key: Uint8Array,
    deps: {
      crypto: GroupHandle['crypto']
      judging(): { registry: GroupHandle['registry']; stage: 'full'; mode: 'admit' }
      deviceDenySet(): ReadonlySet<string>
    },
  ): Promise<void>
}
function memoryRejection(
  error: unknown,
  proposals: Array<ProposalWithSender>,
  senderLeafIndex?: number,
) {
  const rejected = new CommitRejectedError({
    proposals,
    senderLeafIndex,
    reason: rejectionReason(error),
  })
  rejected.cause = error
  return rejected
}

const projectedLeaves = new WeakMap<MemoryMLS, Map<string, LeafNode>>()

const suspendedProjections = new WeakSet<MemoryMLS>()
const verifiedLedgers = new WeakMap<MemoryMLS, Map<string, VerifiedLedgerEntry>>()

function model(
  state: ClientState,
  credential: MemberCredential,
  restore = true,
  receiver = false,
  options: GroupOptions = {},
  ledgerEntries: Array<string> = [],
  entryLabel = ENTRY_SEAL_LABEL,
): MemoryMLS {
  const verified = new Map<string, VerifiedLedgerEntry>()
  const raw = createMemoryGroupMLS({
    openEntries: (blob) => {
      try {
        return openEntries({
          key: exportedSecret(state, mls, entryLabel, new Uint8Array(), 32),
          sealed: blob,
        })
      } catch (error) {
        if (error instanceof LedgerEntryRefusedError) return encodeLedgerEntries([])
        throw error
      }
    },
    deliveredCopyError: DeliveredEntryCopyError,
    groupID: credential.groupID,
    ...(receiver ? {} : { localDID: credential.id }),
    epoch: Number(state.groupContext.epoch),
    recoverySecret: state.keySchedule.exporterSecret,
    memberSlots: state.ratchetTree.flatMap((node, index) => {
      if (node?.nodeType !== 1 || !('identity' in node.leaf.credential)) return []
      return [[index / 2, parseMLSCredentialIdentity(node.leaf.credential.identity).id]]
    }),
    retainKeysForEpochs: options.keyRetention?.retainKeysForEpochs,
    ledgerEntries,
    entryDigest: ledgerEntryDigest,
    computeLedgerHead: (ids) => toB64U(computeHead({ groupID: credential.groupID, entryIDs: ids })),
    validateLedgerEntries: async (tokens, previous) => {
      const entries = await Promise.all(
        tokens.map(async (token) => {
          const entry = await verifyLedgerEntry({ token })
          if (entry === null || entry.entry.groupID !== credential.groupID)
            throw new InvalidCandidateError('Invalid memory ledger')
          return { token, entryID: ledgerEntryDigest(token), verified: entry }
        }),
      )
      if (previous !== null) {
        const base = restrictCommitAuthoring(
          await restoreGroup({
            state: envelope(state, mls),
            credential,
            ledgerEntries: previous,
            options,
          }),
        )
        const result = await foldEnvelope({
          entries,
          baseRoster: base.roster,
          baseRegistry: base.registry,
          groupID: credential.groupID,
          context:
            base.anchor.controller == null
              ? undefined
              : {
                  controllerID: base.anchor.controller,
                  memberController: (did) => base.bindingOfDID(did)?.controller,
                },
        })
        if (!result.ok) throw new Error(`Invalid memory enactment: ${result.reason}`)
        for (const { verified: entry } of entries) {
          if (entry.entry.type !== DEVICE_ENTRY_TYPE) continue
          if (base.anchor.controller != null && (entry.entry.value as DeviceValue).op !== 'beacon')
            continue
          if (
            !(await verifyDeviceEntry(entry as VerifiedLedgerEntry<DeviceValue>, {
              bindingOfDID: (did) => base.bindingOfDID(did),
              controllerOf: (did) => controllerOf({ registry: base.registry, deviceDID: did }),
            }))
          )
            throw new Error('Invalid memory device proof')
        }
      }
      for (const entry of entries) verified.set(entry.token, entry.verified)
    },
  })
  const mls: MemoryMLS = {
    ...raw,
    adopt: async (commit) => {
      const body = memoryCommitBody(commit, credential.groupID)
      const parsed = memoryModule.decodeMemoryCommit(body)
      if (parsed === null) throw new Error('Invalid model commit')
      const leaves = memoryLeafProjection(parsed)
      await raw.adopt(body)
      for (const [did, leaf] of leaves) projectedLeaves.get(mls)?.set(did, leaf)
    },
    readCommitHeader: (commit) => {
      try {
        return raw.readCommitHeader(memoryCommitBody(commit, credential.groupID))
      } catch {
        return Promise.resolve(null)
      }
    },
    processCommit: async ({ commit, ...params }) => {
      const body = memoryCommitBody(commit, credential.groupID)
      const parsed = memoryModule.decodeMemoryCommit(body)
      if (parsed === null) throw new Error('Invalid model commit')
      const leaves = memoryLeafProjection(parsed)
      const result = await raw.processCommit({ ...params, commit: body })
      if (result.applied) for (const [did, leaf] of leaves) projectedLeaves.get(mls)?.set(did, leaf)
      return result
    },
  }
  projectedLeaves.set(mls, new Map())
  verifiedLedgers.set(mls, verified)
  if (restore) {
    try {
      const snapshot = JSON.parse(new TextDecoder().decode(state.confirmationTag))
      const canonical = decodeClientState(encodeClientState(state))
      if (canonical === undefined) throw new Error('Invalid memory receive state')
      mls.restoreState(
        new TextEncoder().encode(
          JSON.stringify({
            ...snapshot,
            receiveState: toB64U(encodeStoredValue(receiverData(canonical))),
            receiveHistory: [...canonical.historicalReceiverData].map(([epoch, held]) => [
              Number(epoch),
              { identity: toB64U(held.resumptionPsk), state: toB64U(encodeStoredValue(held)) },
            ]),
          }),
        ),
      )
    } catch (cause) {
      throw new InvalidCandidateError(
        cause instanceof Error ? cause.message : 'Invalid memory state',
        {
          cause,
        },
      )
    }
  }
  return mls
}

function serializeModel(mls: MemoryMLS): Uint8Array {
  const snapshot = JSON.parse(new TextDecoder().decode(mls.serializeState()))
  // Receive secrets belong only to the envelope, outside the control projection.
  delete snapshot.receiveState
  delete snapshot.receiveHistory
  return new TextEncoder().encode(JSON.stringify(snapshot))
}

function freshSecretTree(mls: MemoryMLS): SecretTree {
  const slots = mls.memberSlots()
  const leafNodes: SecretTree['leafNodes'] = {}
  for (const [index] of slots) {
    const ratchet = (kind: string): GenerationSecret => ({
      secret: fakeEpochSecret(mls.epoch(), `${kind}:${index}`, 32, mls.authenticator()),
      generation: 0,
      unusedGenerations: {},
    })
    leafNodes[index * 2] = { handshake: ratchet('handshake'), application: ratchet('app') }
  }
  return {
    leafWidth: Math.max(1, ...slots.map(([index]) => index + 1)),
    intermediateNodes: {},
    leafNodes,
  }
}

function receiverData(state: ClientState): EpochReceiverData {
  return {
    resumptionPsk: state.keySchedule.resumptionPsk,
    secretTree: state.secretTree,
    ratchetTree: state.ratchetTree,
    senderDataSecret: state.keySchedule.senderDataSecret,
    groupContext: state.groupContext,
  }
}

function envelope(state: ClientState, mls: MemoryMLS): ClientState {
  const leaves = new Map(
    state.ratchetTree.flatMap((node) => {
      if (node?.nodeType !== 1 || !('identity' in node.leaf.credential)) return []
      return [[normalizeDID(parseMLSCredentialIdentity(node.leaf.credential.identity).id), node]]
    }),
  )
  const template = leaves.values().next().value
  const anchorData = state.groupContext.extensions.find(
    (extension) => extension.extensionType === GROUP_ANCHOR_EXTENSION_TYPE,
  )?.extensionData
  const anchor = anchorData instanceof Uint8Array ? decodeGroupAnchor(anchorData) : null
  const slots = mls.memberSlots()
  const changingEpoch = state.groupContext.epoch !== BigInt(mls.epoch())
  // Native validation needs authenticated parent nodes until the model changes epoch.
  const tree: ClientState['ratchetTree'] = Array.from(
    {
      length: Math.max(state.ratchetTree.length, ...slots.map(([index]) => index * 2 + 1)),
    },
    (_, index) =>
      !changingEpoch && index % 2 === 1 ? structuredClone(state.ratchetTree[index]) : undefined,
  )
  for (const [index, did] of slots) {
    const projected = projectedLeaves.get(mls)?.get(normalizeDID(did))
    const held =
      projected === undefined
        ? leaves.get(normalizeDID(did))
        : { nodeType: 1 as const, leaf: projected }
    if (held !== undefined) tree[index * 2] = structuredClone(held)
    else {
      // Only floating did:key leaves are synthesised in this independent wire model.
      if (anchor?.controller != null) throw new Error('Floating leaf refused in lifecycle group')
      if (template === undefined) throw new Error('Missing model leaf template')
      const [algorithm, publicKey] = getSignatureInfo(did)
      if (algorithm !== 'EdDSA') throw new Error('Unsupported model leaf key')
      tree[index * 2] = {
        nodeType: 1,
        leaf: {
          ...structuredClone(template.leaf),
          credential: {
            credentialType: 1,
            identity: new TextEncoder().encode(JSON.stringify({ v: 1, id: did })),
          },
          signaturePublicKey: publicKey,
        },
      }
    }
  }
  const next: ClientState = {
    ...state,
    ratchetTree: tree,
    groupContext: {
      ...state.groupContext,
      epoch: BigInt(mls.epoch()),
      confirmedTranscriptHash: changingEpoch
        ? sha256(
            new TextEncoder().encode(`kumiai/test-transcript/v1:${toB64U(mls.authenticator())}`),
          )
        : state.groupContext.confirmedTranscriptHash,
      extensions: [
        ...state.groupContext.extensions.filter(
          (extension) => extension.extensionType !== LEDGER_HEAD_EXTENSION_TYPE,
        ),
        buildLedgerHeadExtension(fromB64U(mls.authenticatedLedgerHead())),
      ],
    },
    keySchedule: {
      ...state.keySchedule,
      epochAuthenticator: mls.authenticator(),
      resumptionPsk: mls.authenticator(),
    },
    ...(changingEpoch
      ? {
          secretTree: freshSecretTree(mls),
        }
      : {}),
    historicalReceiverData: new Map(
      mls
        .receiveHistory()
        .map(([epoch, held]) => [
          BigInt(epoch),
          decodeStoredValue(held.state) as EpochReceiverData,
        ]),
    ),
    confirmationTag: serializeModel(mls),
  }
  captureReceiveState(next, mls)
  next.confirmationTag = serializeModel(mls)
  return next
}

export function seedMemoryControlState(
  state: ClientState,
  credential: MemberCredential,
  ledgerEntries: Array<string> = [],
) {
  const seeded = structuredClone(state)
  if (
    !seeded.groupContext.extensions.some(
      (extension) => extension.extensionType === GROUP_ANCHOR_EXTENSION_TYPE,
    )
  )
    seeded.groupContext.extensions.push(
      buildGroupAnchorExtension({ creatorDID: credential.id, version: 1 }),
    )
  const mls = model(seeded, credential, false, false, {}, ledgerEntries)
  seeded.secretTree = freshSecretTree(mls)
  captureReceiveState(seeded, mls)
  return envelope(seeded, mls)
}

const encryptBarriers = new WeakMap<GroupHandle, { entered(): void; released: Promise<void> }>()
export function blockMemoryEncrypt(handle: GroupHandle) {
  const entered = defer<void>()
  const released = defer<void>()
  encryptBarriers.set(handle, { entered: entered.resolve, released: released.promise })
  return { started: entered.promise, release: () => released.resolve() }
}

const models = new WeakMap<GroupHandle, MemoryMLS>()

export function memoryModel(handle: GroupHandle): MemoryMLS {
  const mls = models.get(handle)
  if (mls === undefined) throw new Error('Not an independent memory handle')
  return mls
}

function captureReceiveState(state: ClientState, mls: MemoryMLS): void {
  // Model snapshots must use the same wire-normalised shape as a restored handle.
  const canonical = decodeClientState(encodeClientState(state))
  if (canonical === undefined) throw new Error('Invalid memory receive state')
  mls.setReceiveHistory(
    [...canonical.historicalReceiverData].map(([at, held]) => [
      Number(at),
      {
        identity: toB64U(held.resumptionPsk),
        state: encodeStoredValue(held),
      },
    ]),
  )
  mls.setReceiveState(encodeStoredValue(receiverData(canonical)))
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

function appKey(epoch: bigint, authenticator: Uint8Array): Uint8Array {
  return fakeEpochSecret(Number(epoch), 'app', 32, authenticator)
}

function appTag(key: Uint8Array, frame: PrivateMessage, leaf: number, generation: number) {
  return hmac(
    sha256,
    key,
    new TextEncoder().encode(
      JSON.stringify([
        toB64U(frame.groupId),
        String(frame.epoch),
        frame.contentType,
        leaf,
        generation,
        toB64U(frame.authenticatedData),
        toB64U(frame.ciphertext),
      ]),
    ),
  )
}

function appCrypt(key: Uint8Array, leaf: number, generation: number, bytes: Uint8Array) {
  const result = bytes.slice()
  for (let offset = 0; offset < result.length; offset += 32) {
    const stream = hmac(
      sha256,
      key,
      new TextEncoder().encode(JSON.stringify(['stream', leaf, generation, offset / 32])),
    )
    for (let index = 0; index < Math.min(32, result.length - offset); index++)
      result[offset + index] = (result[offset + index] as number) ^ (stream[index] as number)
  }
  return result
}

function stepRatchet(ratchet: GenerationSecret): void {
  ratchet.secret = hmac(
    sha256,
    ratchet.secret,
    new TextEncoder().encode(`next:${ratchet.generation}`),
  )
  ratchet.generation += 1
}

function exportedSecret(
  state: ClientState,
  mls: MemoryMLS,
  label: string,
  context: Uint8Array,
  length: number,
): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 0 || length > 8160)
    throw new Error('Invalid exporter length')
  return fakeEpochSecret(
    mls.epoch(),
    JSON.stringify([label, toB64U(context), toB64U(mls.authenticator())]),
    length,
    state.keySchedule.exporterSecret,
  )
}

export class MemoryControlHandle extends GroupHandle {
  #mls: MemoryMLS
  #view: ClientState
  #projectionHandle: GroupHandle

  constructor(params: ConstructorParameters<typeof GroupHandle>[0] & { model?: MemoryMLS }) {
    super(params)
    if (params.model === undefined) throw new Error('Missing memory model')
    this.#mls = params.model
    this.#view = params.state
    models.set(this, params.model)
    this.#projectionHandle = super.clone()
    const adopt = this.#mls.adopt.bind(this.#mls)
    this.#mls.adopt = async (...args) => {
      await adopt(...args)
      if (!suspendedProjections.has(this.#mls)) await this.#refreshProjection()
    }
  }

  override get state(): ClientState {
    // The superclass reads the anchor before subclass private fields exist.
    if (!models.has(this)) return super.state
    if (this.#view.groupContext.epoch !== BigInt(this.#mls.epoch()))
      Object.assign(this.#view, envelope(this.#view, this.#mls))
    this.#view.groupContext.extensions = [
      ...this.#view.groupContext.extensions.filter(
        (extension) => extension.extensionType !== LEDGER_HEAD_EXTENSION_TYPE,
      ),
      buildLedgerHeadExtension(fromB64U(this.#mls.authenticatedLedgerHead())),
    ]
    // Keep the live progress buffers visible; only the durable model snapshot is copied.
    captureReceiveState(this.#view, this.#mls)
    this.#view.confirmationTag = serializeModel(this.#mls)
    return this.#view
  }

  override get epoch(): bigint {
    return models.has(this) ? BigInt(this.#mls.epoch()) : super.epoch
  }

  override get memberCount(): number {
    if (models.has(this)) this.state
    return super.memberCount
  }

  override listMembers(): Array<GroupMember> {
    this.state
    return super.listMembers()
  }

  override findMemberLeafIndex(did: string): number | undefined {
    this.state
    return super.findMemberLeafIndex(did)
  }

  override findMemberLongForm(did: string): string | undefined {
    this.state
    return super.findMemberLongForm(did)
  }

  override bindingOfDID(did: string): LeafBinding | undefined {
    this.state
    return super.bindingOfDID(did)
  }

  #projection(): GroupHandle {
    return this.#projectionHandle
  }

  async #refreshProjection(): Promise<void> {
    this.#projectionHandle = await GroupHandle.create({
      crypto: this.crypto,
      state: this.state,
      credential: this.credential,
      // Do not replace the live context's deny provider with a snapshot.
      context: { ...this.context },
      ledger: this.#mls.ledgerTokens().map((token) => {
        const verified = verifiedLedgers.get(this.#mls)?.get(token)
        if (verified === undefined) throw new Error('Unverified memory ledger projection')
        return { token, verified, entryID: ledgerEntryDigest(token) }
      }),
    })
  }

  override get ledger(): GroupHandle['ledger'] {
    if (!models.has(this)) return super.ledger
    const projected = this.#projection().ledger
    return this.#mls.ledgerTokens().map((token) => {
      const entry = projected.find((entry) => entry.token === token)
      if (entry === undefined) throw new Error('Missing verified memory projection')
      return entry
    })
  }
  override get ledgerTokens(): GroupHandle['ledgerTokens'] {
    return models.has(this) ? this.#mls.ledgerTokens() : super.ledgerTokens
  }
  override get roster(): GroupHandle['roster'] {
    return models.has(this) ? this.#projection().roster : super.roster
  }
  override get registry(): GroupHandle['registry'] {
    return models.has(this) ? this.#projection().registry : super.registry
  }
  override currentDenySet() {
    return models.has(this) ? this.#projection().currentDenySet() : super.currentDenySet()
  }
  override revokedDevices() {
    return this.#projection().revokedDevices()
  }
  override async getLedger() {
    return this.ledgerTokens
  }
  override async isLedgerComplete() {
    const available = this.#mls.ledgerTokens()
    const projected = this.#projection().ledgerTokens
    if (
      available.length !== projected.length ||
      available.some((token, index) => token !== projected[index])
    )
      return false
    return this.#projection().isLedgerComplete()
  }

  override async applyLedgerEntries(tokens: Array<string>): Promise<Array<VerifiedLedgerEntry>> {
    await this.#mls.applyLedgerEntries(tokens)
    await this.#refreshProjection()
    return tokens.map((token) => {
      const verified = verifiedLedgers.get(this.#mls)?.get(token)
      if (verified === undefined) throw new Error('Unverified memory ledger projection')
      return verified
    })
  }

  override async bootstrapLedger({
    tokens,
    ...opts
  }: Parameters<GroupHandle['bootstrapLedger']>[0]): Promise<void> {
    return serializeHandle(this, async (holding) => {
      await this.#mls.bootstrapLedger(tokens, async () => {
        await this.#refreshProjection()
        await opts.persist?.(this, { holding })
      })
      await this.#refreshProjection()
    })
  }

  override sendAdmission(): SendAdmission {
    return this.#projection().sendAdmission()
  }

  override async exportSecret({
    label,
    context,
    length = 32,
  }: Parameters<GroupHandle['exportSecret']>[0]): Promise<Uint8Array> {
    return exportedSecret(this.#view, this.#mls, label, context, length)
  }

  override async encryptApplication(
    plaintext: Uint8Array,
    opts?: { aad?: Uint8Array },
  ): Promise<{ ciphertext: Uint8Array; generation: number }> {
    return serializeHandle(this, async () => {
      const state = this.state
      if (Object.keys(state.unappliedProposals).length !== 0)
        throw new Error('Cannot send application message with unapplied proposals')
      if (state.groupActiveState.kind !== 'active') throw new Error('Inactive memory group')
      if (!this.sendAdmission().admissible) throw new LeafLapsedError('lapsed')
      assertApplicationSend(this)
      const barrier = encryptBarriers.get(this)
      if (barrier !== undefined) {
        encryptBarriers.delete(this)
        barrier.entered()
        await barrier.released
      }
      const leaf = state.privatePath.leafIndex
      const ratchet = state.secretTree.leafNodes[leaf * 2]?.application
      if (ratchet === undefined) throw new Error('Missing memory sender ratchet')
      const generation = ratchet.generation
      const senderData = new Uint8Array(8)
      const view = new DataView(senderData.buffer)
      view.setUint32(0, leaf)
      view.setUint32(4, generation)
      const key = appKey(state.groupContext.epoch, this.#mls.authenticator())
      const frame: PrivateMessage = {
        groupId: state.groupContext.groupId,
        epoch: state.groupContext.epoch,
        contentType: contentTypes.application,
        authenticatedData: opts?.aad ?? new Uint8Array(),
        encryptedSenderData: senderData,
        ciphertext: appCrypt(key, leaf, generation, plaintext),
      }
      frame.ciphertext = new Uint8Array([
        ...frame.ciphertext,
        ...appTag(key, frame, leaf, generation),
      ])
      const bytes = encode(mlsMessageEncoder, {
        version: protocolVersions.mls10,
        wireformat: wireformats.mls_private_message,
        privateMessage: frame,
      })
      stepRatchet(ratchet)
      captureReceiveState(this.#view, this.#mls)
      return { ciphertext: bytes, generation }
    })
  }

  override async [reserveApplicationKernel](target: number, holding?: HoldingToken): Promise<void> {
    return withReservationLock(this, holding, async () => {
      const state = this.state
      if (Object.keys(state.unappliedProposals).length !== 0)
        throw new Error('Cannot send application message with unapplied proposals')
      if (state.groupActiveState.kind !== 'active') throw new Error('Inactive memory group')
      if (!this.sendAdmission().admissible) throw new LeafLapsedError('lapsed')
      const ratchet = state.secretTree.leafNodes[state.privatePath.leafIndex * 2]?.application
      if (ratchet === undefined) throw new Error('Missing memory sender ratchet')
      while (ratchet.generation < target) stepRatchet(ratchet)
      captureReceiveState(this.#view, this.#mls)
    })
  }

  override async advanceSenderGeneration({
    target,
    ...opts
  }: Parameters<GroupHandle['advanceSenderGeneration']>[0]): Promise<void> {
    if (!Number.isInteger(target) || target < 0 || target >= 0xffffffff)
      throw new RangeError('Invalid sender generation')
    const maxSteps = opts?.maxSteps
    if (maxSteps != null && (!Number.isInteger(maxSteps) || maxSteps < 0))
      throw new RangeError('Invalid sender step bound')
    return serializeHandle(this, async () => {
      const state = this.state
      if (Object.keys(state.unappliedProposals).length !== 0)
        throw new Error('Cannot send application message with unapplied proposals')
      if (state.groupActiveState.kind !== 'active') throw new Error('Inactive memory group')
      if (!this.sendAdmission().admissible) throw new LeafLapsedError('lapsed')
      assertApplicationSend(this)
      const ratchet = state.secretTree.leafNodes[state.privatePath.leafIndex * 2]?.application
      if (ratchet === undefined) throw new Error('Missing memory sender ratchet')
      if (maxSteps != null && target - ratchet.generation > maxSteps)
        throw new RangeError('Sender advancement exceeds step bound')
      while (ratchet.generation < target) stepRatchet(ratchet)
      captureReceiveState(this.#view, this.#mls)
    })
  }

  override async readSenderData(message: Uint8Array) {
    try {
      const { frame, leaf, generation } = await this.#readSenderData(message, {})
      return { epoch: Number(frame.epoch), leaf, generation }
    } catch (error) {
      if (error instanceof CommitValidationUnavailableError) throw error
      return null
    }
  }

  async #readSenderData(message: Uint8Array, opts: { expectedAAD?: Uint8Array }) {
    const decoded = decode(mlsMessageDecoder, message)
    if (
      decoded?.wireformat !== wireformats.mls_private_message ||
      decoded.privateMessage.contentType !== contentTypes.application
    )
      throw new Error('Not a PrivateMessage application frame')
    const frame = decoded.privateMessage
    if (opts.expectedAAD !== undefined && !sameBytes(frame.authenticatedData, opts.expectedAAD))
      throw new Error('Frame authenticated data does not match expected AAD')
    if (!(this.#view.keySchedule.resumptionPsk instanceof Uint8Array))
      throw new CommitValidationUnavailableError('Memory sender data unavailable', {
        reason: 'missing-key',
      })
    const state = this.state
    const receiver =
      frame.epoch === state.groupContext.epoch
        ? receiverData(state)
        : state.historicalReceiverData.get(frame.epoch)
    if (receiver === undefined) throw new Error('Unavailable memory epoch')
    if (!sameBytes(frame.groupId, receiver.groupContext.groupId))
      throw new Error('Memory group mismatch')
    if (frame.encryptedSenderData.length !== 8) throw new Error('Invalid memory sender data')
    const view = new DataView(
      frame.encryptedSenderData.buffer,
      frame.encryptedSenderData.byteOffset,
      frame.encryptedSenderData.byteLength,
    )
    const leaf = view.getUint32(0)
    const generation = view.getUint32(4)
    const node = receiver.ratchetTree[leaf * 2]
    if (node?.nodeType !== 1 || !('identity' in node.leaf.credential))
      throw new Error('Unnamed memory sender')
    const senderDID = parseMLSCredentialIdentity(node.leaf.credential.identity).id
    await assertSenderNotLapsed({
      group: this,
      tree: receiver.ratchetTree,
      leafIndex: leaf,
      extensions: receiver.groupContext.extensions,
    })
    if (!(receiver.resumptionPsk instanceof Uint8Array))
      throw new CommitValidationUnavailableError('Memory sender data unavailable', {
        reason: 'missing-key',
      })
    const key = appKey(frame.epoch, receiver.resumptionPsk)
    const ciphertext = frame.ciphertext.slice(0, -32)
    if (
      frame.ciphertext.length < 32 ||
      !sameBytes(
        frame.ciphertext.slice(-32),
        appTag(key, { ...frame, ciphertext }, leaf, generation),
      )
    )
      throw new Error('Invalid memory application tag')
    return { frame, leaf, generation, senderDID, key, ciphertext }
  }

  async #open(message: Uint8Array, opts: { expectedAAD?: Uint8Array }) {
    const { frame, leaf, generation, senderDID, key, ciphertext } = await this.#readSenderData(
      message,
      opts,
    )
    const staged = structuredClone(this.state)
    const tree =
      frame.epoch === staged.groupContext.epoch
        ? staged.secretTree
        : staged.historicalReceiverData.get(frame.epoch)?.secretTree
    const ratchet = tree?.leafNodes[leaf * 2]?.application
    if (ratchet === undefined) throw new Error('Missing memory receiver ratchet')
    const config = this.context.clientConfig?.keyRetentionConfig ?? defaultKeyRetentionConfig
    if (generation < ratchet.generation) {
      if (ratchet.unusedGenerations[generation] === undefined)
        throw new Error('Desired gen in the past')
      delete ratchet.unusedGenerations[generation]
    } else {
      if (generation - ratchet.generation > config.maximumForwardRatchetSteps)
        throw new Error('Desired generation too far in the future')
      while (ratchet.generation < generation) {
        ratchet.unusedGenerations[ratchet.generation] = ratchet.secret
        stepRatchet(ratchet)
      }
      const unused = Object.keys(ratchet.unusedGenerations)
        .map(Number)
        .sort((a, b) => a - b)
      for (const old of unused.slice(
        0,
        Math.max(0, unused.length - config.retainKeysForGenerations),
      ))
        delete ratchet.unusedGenerations[old]
      stepRatchet(ratchet)
    }
    return {
      staged,
      opened: {
        payload: appCrypt(key, leaf, generation, ciphertext),
        senderDID,
        aad: frame.authenticatedData,
      },
    }
  }

  override async decrypt({ message, ...opts }: Parameters<GroupHandle['decrypt']>[0]) {
    return serializeHandle(this, async () => {
      const { staged, opened } = await this.#open(message, opts)
      Object.assign(this.#view, staged)
      // A later envelope rebuild reads retained trees from the model's snapshot.
      captureReceiveState(this.#view, this.#mls)
      return opened
    })
  }

  override async decryptStaged({
    message,
    opts,
    persist,
  }: Parameters<GroupHandle['decryptStaged']>[0]) {
    return serializeHandle(this, async () => {
      const { staged, opened } = await this.#open(message, opts)
      await persist(encodeClientState(staged), opened)
      Object.assign(this.#view, staged)
      captureReceiveState(this.#view, this.#mls)
      return opened
    })
  }

  override async readCommitHeader(commit: Uint8Array) {
    if (decodeMemoryCommit(commit) === null) return this.#projection().readCommitHeader(commit)
    const header = await this.#mls.readCommitHeader(commit)
    if (header === null) return null
    let authenticated = verifyMemoryCommitTag(commit, this.#mls.authenticator())
    const parsed = decodeMemoryCommit(commit)
    if (authenticated && parsed?.external === true && parsed.externalLeaf !== undefined) {
      try {
        await verifyMemoryLeafInputs(this, parsed, 'header')
      } catch {
        authenticated = false
      }
    }
    return {
      epoch: BigInt(header.epoch),
      ...(authenticated && header.committerDID !== undefined
        ? { committerDID: header.committerDID }
        : {}),
      ...(header.external === true ? { external: true } : {}),
    }
  }

  override async verifyCommitSignature(
    commit: Uint8Array,
    senderLeafIndex = this.state.privatePath.leafIndex,
  ): Promise<boolean> {
    const header = await this.#mls.readCommitHeader(commit)
    const sender = this.listMembers().find((member) => member.leafIndex === senderLeafIndex)
    return (
      this.state.ratchetTree[senderLeafIndex * 2]?.nodeType === 1 &&
      header?.external !== true &&
      header?.epoch === Number(this.epoch) &&
      sender !== undefined &&
      header?.committerDID === sender.id &&
      verifyMemoryCommitTag(commit, this.#mls.authenticator())
    )
  }

  override async processMessage({
    message,
    ...opts
  }: Parameters<GroupHandle['processMessage']>[0]): Promise<Uint8Array | null> {
    if (!(message instanceof Uint8Array) || opts?.commitPolicy || this.commitPolicy)
      throw new Error('Unsupported memory commit input or policy')
    return serializeHandle(this, async (holding) => {
      const header = await this.#mls.readCommitHeader(message)
      const commit = decodeMemoryCommit(message)
      if (header?.committerDID == null || header.epoch !== Number(this.epoch) || commit === null)
        throw new Error('Invalid memory commit')
      if (!verifyMemoryCommitTag(message, this.#mls.authenticator()))
        throw new Error('Invalid memory commit tag')
      if (commit.missingProposal === true)
        throw new CommitValidationUnavailableError(
          'Delivered commit references an unavailable proposal',
          {
            reason: 'missing-proposal',
          },
        )
      // A closed wire subset cannot silently discard unsupported proposal or path evidence.
      if (
        (commit.external === true && commit.externalLeaf === undefined) ||
        (Boolean(commit.adds?.length) && commit.keyPackages === undefined) ||
        (commit.entryIDs.length === 0 &&
          commit.head !== undefined &&
          commit.head !== this.#mls.authenticatedLedgerHead()) ||
        commit.invalidContent !== undefined ||
        commit.missingProposal !== undefined ||
        Object.keys(commit).some(
          (field) =>
            ![
              'epoch',
              'committerDID',
              'signerDID',
              'entryIDs',
              'external',
              'adds',
              'removes',
              'head',
              'branch',
              'tag',
              'invalidContent',
              'missingProposal',
              'keyPackages',
              'updatedLeaf',
              'externalLeaf',
              'externalSignature',
            ].includes(field),
        )
      )
        throw new Error('Unsupported memory commit effects')
      const sender = this.listMembers().find((member) => member.id === header.committerDID)
      const leaf = sender === undefined ? undefined : this.state.ratchetTree[sender.leafIndex * 2]
      if (
        sender === undefined ||
        (this.anchor.controller == null && !this.roster.roles.has(normalizeDID(sender.id))) ||
        leaf?.nodeType !== 1 ||
        !(await this.context.authService.validateCredential(
          leaf.leaf.credential,
          leaf.leaf.signaturePublicKey,
        ))
      )
        throw new Error('Unauthenticated memory committer')
      const resolved = new Map(this.ledgerTokens.map((token) => [ledgerEntryDigest(token), token]))
      const missing = commit.entryIDs.filter((id) => !resolved.has(id))
      const entries = missing.length === 0 ? [] : await this.resolveLedgerEntries?.(missing)
      if (entries === undefined) throw new MissingLedgerEntriesError(missing)
      for (const token of entries) {
        const id = ledgerEntryDigest(token)
        if (!missing.includes(id)) continue
        const verified = await verifyLedgerEntry({ token })
        if (verified === null || verified.entry.groupID !== this.groupID)
          throw new Error('Unsupported memory ledger effect')
        resolved.set(id, token)
      }
      if (commit.entryIDs.some((id) => !resolved.has(id)))
        throw new MissingLedgerEntriesError(commit.entryIDs)
      const incomingEntries = entries.map((token) => {
        const verified = verifiedLedgers.get(this.#mls)?.get(token)
        return { token, entryID: ledgerEntryDigest(token), verified }
      })
      const verifiedEntries = await Promise.all(
        incomingEntries.map(async ({ token, entryID }) => {
          const verified = await verifyLedgerEntry({ token })
          if (verified === null) throw new Error('Invalid memory ledger signature')
          return { token, entryID, verified }
        }),
      )
      const folded = await foldEnvelope({
        entries: verifiedEntries,
        baseRoster: this.roster,
        baseRegistry: this.registry,
        groupID: this.groupID,
        context:
          this.anchor.controller == null
            ? undefined
            : {
                controllerID: this.anchor.controller,
                memberController: (did) => this.bindingOfDID(did)?.controller,
              },
      })
      if (!folded.ok) throw memoryRejection(folded.error, [])
      const leafInputs = await verifyMemoryLeafInputs(this, commit)
      const removedLeaves = new Set<number>()
      const proposals: Array<ProposalWithSender> = (commit.removes ?? []).map((did) => {
        const removed = this.findMemberLeafIndex(did)
        if (removed === undefined) throw new Error('Unknown memory removal target')
        // ts-mls validates the complete proposal set before policy or tree mutations.
        if (removed === sender.leafIndex) throw new Error('Cannot remove memory committer')
        if (removedLeaves.has(removed)) throw new Error('Duplicate memory removal target')
        removedLeaves.add(removed)
        return {
          senderLeafIndex: sender.leafIndex,
          proposal: { proposalType: defaultProposalTypes.remove, remove: { removed } },
        }
      })
      for (const value of leafInputs.packages.values())
        proposals.push({
          senderLeafIndex: sender.leafIndex,
          proposal: { proposalType: defaultProposalTypes.add, add: { keyPackage: value } },
        })
      if (commit.external === true) {
        if (
          commit.entryIDs.length !== 0 ||
          commit.adds?.length ||
          commit.removes?.length ||
          leafInputs.updated !== undefined
        )
          throw new Error('Unsupported memory external effects')
        proposals.push({
          senderLeafIndex: undefined,
          proposal: {
            proposalType: defaultProposalTypes.external_init,
            externalInit: { kemOutput: fromB64U(requireValue(commit.externalSignature)) },
          },
        })
        proposals.push({
          senderLeafIndex: undefined,
          proposal: {
            proposalType: defaultProposalTypes.remove,
            remove: { removed: sender.leafIndex },
          },
        })
      }
      if (commit.entryIDs.length !== 0) {
        if (commit.head === undefined) throw new Error('Missing memory ledger head')
        proposals.push({
          senderLeafIndex: sender.leafIndex,
          proposal: {
            proposalType: defaultProposalTypes.group_context_extensions,
            groupContextExtensions: {
              extensions: this.state.groupContext.extensions.map((extension) =>
                extension.extensionType === LEDGER_HEAD_EXTENSION_TYPE
                  ? buildLedgerHeadExtension(fromB64U(requireValue(commit.head)))
                  : extension,
              ),
            },
          },
        })
      }
      const context = buildCommitPolicyContext(this, {
        baseRoster: this.roster,
        candidateRoster: folded.roster,
        entryIDs: commit.entryIDs,
        enactedDeviceEntries: verifiedEntries
          .filter(({ verified }) => verified.entry.type === DEVICE_ENTRY_TYPE)
          .map(({ verified }) => ({
            subject: normalizeDID(verified.entry.subject),
            op: (verified.entry.value as DeviceValue).op,
          })),
      })
      if (commit.external === true) context.externalCommitDID = commit.committerDID
      const incoming = {
        kind: 'commit' as const,
        senderLeafIndex: commit.external === true ? undefined : sender.leafIndex,
        proposals,
      }
      let lifecycle: Awaited<ReturnType<typeof prepareLifecycleGate>>
      try {
        for (const value of leafInputs.packages.values())
          await verifyLeafCredential(value.leafNode.credential, value.leafNode.signaturePublicKey, {
            crypto: this.crypto,
            judging: () => ({ registry: folded.registry, stage: 'full', mode: 'admit' }),
            deviceDenySet: () =>
              new Set(
                [...folded.registry.devices]
                  .filter(([, record]) => record.status === 'revoked')
                  .map(([did]) => did),
              ),
          })
        lifecycle = await prepareLifecycleGate({
          group: this,
          entries: verifiedEntries.map(({ verified }) => verified),
          candidateRegistry: folded.registry,
          context,
          externalLeaf: leafInputs.external,
        })
        await lifecycle.check(incoming)
      } catch (error) {
        throw memoryRejection(error, proposals, incoming.senderLeafIndex)
      }
      if (this.anchor.controller == null && defaultCommitPolicy({ incoming, context }) !== 'accept')
        throw new CommitRejectedError({
          proposals,
          senderLeafIndex: incoming.senderLeafIndex,
          reason: 'policy',
        })
      const previous = this.#mls.serializeState()
      const view = structuredClone(this.state)
      const priorLeaves = new Map(projectedLeaves.get(this.#mls))
      try {
        const result = await this.#mls.processCommit({
          commit: message,
          context: {
            senderDID: header.committerDID,
            sealedEntries: sealEntries({
              key: exportedSecret(this.#view, this.#mls, ENTRY_SEAL_LABEL, new Uint8Array(), 32),
              entries: encodeLedgerEntries([...resolved.values()]),
            }),
          },
        })
        if (!result.applied) throw new Error('Memory commit refused')
        Object.assign(this.#view, envelope(this.#view, this.#mls))
        if (removedLeaves.has(this.#view.privatePath.leafIndex))
          this.#view.groupActiveState = { kind: 'removedFromGroup' }
        try {
          await lifecycle.postApply(this.#view)
        } catch (error) {
          throw memoryRejection(error, proposals, incoming.senderLeafIndex)
        }
        await this.#refreshProjection()
        await opts?.persist?.(this, { holding })
      } catch (error) {
        this.#mls.restoreState(previous)
        projectedLeaves.set(this.#mls, priorLeaves)
        Object.assign(this.#view, view)
        await this.#refreshProjection()
        throw error
      }
      const surfaced = this.ledger.slice(-commit.entryIDs.length).map((entry) => entry.verified)
      const notify = () => {
        if (commit.entryIDs.length > 0) this.onLedgerEntries?.(surfaced)
      }
      if (opts?.deferNotifications !== undefined) opts.deferNotifications(notify)
      else notify()
      return null
    })
  }

  override async carryReceiveProgress(candidate: GroupHandle): Promise<void> {
    if (!(candidate instanceof MemoryControlHandle))
      throw new Error('Not an independent memory candidate')
    captureReceiveState(this.#view, this.#mls)
    captureReceiveState(candidate.#view, candidate.#mls)
    this.#mls.carryReceiveProgress(candidate.#mls)
    candidate.#view.historicalReceiverData = envelope(
      candidate.#view,
      candidate.#mls,
    ).historicalReceiverData
    candidate.#view.confirmationTag = serializeModel(candidate.#mls)
  }
}

export async function restoreMemoryControlHandle(params: {
  state: ClientState
  credential: MemberCredential
  ledgerEntries?: Array<string>
  options?: GroupOptions
}): Promise<GroupHandle> {
  const { credential, ledgerEntries, options = {} } = params
  let state: ClientState
  let mls: MemoryMLS
  let tokens: Array<string>
  try {
    state = structuredClone(params.state)
    const ownLeaf = state.ratchetTree[state.privatePath.leafIndex * 2]
    if (
      new TextDecoder().decode(state.groupContext.groupId) !== credential.groupID ||
      (state.groupActiveState.kind !== 'removedFromGroup' &&
        (ownLeaf?.nodeType !== 1 ||
          !('identity' in ownLeaf.leaf.credential) ||
          parseMLSCredentialIdentity(ownLeaf.leaf.credential.identity).id !== credential.id))
    )
      throw new InvalidCandidateError('Memory handle owner or group mismatch')
    mls = model(state, credential, true, false, options)
    if (
      BigInt(mls.epoch()) !== state.groupContext.epoch ||
      toB64U(mls.authenticator()) !== toB64U(state.keySchedule.epochAuthenticator)
    )
      throw new InvalidCandidateError('Memory state identity mismatch')
    tokens = mls.ledgerTokens()
    if (
      ledgerEntries !== undefined &&
      (tokens.length !== ledgerEntries.length ||
        tokens.some((token, index) => token !== ledgerEntries[index]))
    )
      throw new InvalidCandidateError('Memory ledger projection mismatch')
  } catch (cause) {
    if (cause instanceof InvalidCandidateError) throw cause
    throw new InvalidCandidateError(
      cause instanceof Error ? cause.message : 'Invalid memory candidate',
      { cause },
    )
  }
  // Reuse only context construction and signed ledger folding, never MLS transitions.
  const restored = restrictCommitAuthoring(
    await restoreGroup({
      state,
      credential: { ...credential },
      ledgerEntries: tokens,
      options,
    }),
  )
  if (restored.ledgerTokens.length !== tokens.length)
    throw new InvalidCandidateError('Invalid memory ledger')
  if (toB64U(readLedgerHead(restored)?.head ?? new Uint8Array()) !== mls.authenticatedLedgerHead())
    throw new InvalidCandidateError('Memory authenticated ledger head mismatch')
  const verified = verifiedLedgers.get(mls)
  if (verified === undefined) throw new Error('Missing memory verification cache')
  for (const entry of restored.ledger) verified.set(entry.token, entry.verified)
  return bindSourceControlPrimitives(
    restrictCommitAuthoring(
      await MemoryControlHandle.create(
        Object.assign(
          {
            state,
            credential: restored.credential,
            context: restored.context,
            ledger: restored.ledger,
            commitPolicy: options.commitPolicy,
            resolveLedgerEntries: options.resolveLedgerEntries,
            onLedgerEntries: options.onLedgerEntries,
          },
          { model: mls },
        ),
      ),
    ),
    {
      restoreSource: restoreMemoryControlSource,
      restoreValidationSource: restoreMemoryControlHandle,
      build: (op, input, handle) => buildSealedMemoryOperation(op, handle, false, input, options),
      validation: sealedMemoryValidation,
    },
  )
}

// Raw-key clone for permit restores and isolated model tests; ordinary restores stay restricted.
export async function restoreMemoryControlSource(
  params: Parameters<typeof restoreMemoryControlHandle>[0],
): Promise<GroupHandle> {
  const restored = await restoreMemoryControlHandle(params)
  const source = await restoreGroup({
    state: restored.state,
    credential: restored.credential,
    ledgerEntries: restored.ledgerTokens,
    options: params.options,
  })
  models.set(source, memoryModel(restored))
  return source
}

export async function buildSealedMemoryOperation(
  op: Operation,
  handle: GroupHandle,
  namedEntries = false,
  managed?: ManagedBuildInput,
  options: GroupOptions = {},
): Promise<HostBuilt> {
  if (managed?.kind === 'revoke') {
    const before = new Set(handle.listMembers().map((member) => member.id))
    const priorTokens = new Set(handle.ledgerTokens)
    const state = decodeClientState(encodeClientState(handle.state))
    if (state === undefined) throw new Error('Missing validated memory proof state')
    const proofSource = await restoreMemoryControlSource({
      state,
      credential: handle.credential,
      ledgerEntries: handle.ledgerTokens,
      options: {
        ...options,
        crypto: handle.crypto,
        cryptoProvider: {
          ...options.cryptoProvider,
          getCiphersuiteImpl: async () => handle.context.cipherSuite,
        },
      },
    })
    const { value: proven } = await withCommitPermit(
      async () => proofSource,
      (permitted) => revokeWithProof({ group: permitted, ...managed.input }),
    )
    if (proven.status !== 'built') throw new OperationRejectedError(JSON.stringify(proven))
    const input = managed.input
    if (
      'reset' in input ||
      input.remove?.length ||
      input.survivors?.length ||
      input.evidence?.length ||
      !input.deny?.length
    )
      throw new OperationRejectedError(
        'Memory adapter only models denial ledger effects without membership changes',
      )
    const after = proven.result.newGroup.listMembers()
    if (after.length !== before.size || after.some((member) => !before.has(member.id)))
      throw new OperationRejectedError('Memory adapter cannot encode revocation membership changes')
    return await buildSealedMemoryOperation(
      op,
      handle,
      namedEntries,
      {
        kind: 'ledger',
        tokens: proven.result.newGroup.ledgerTokens.filter((token) => !priorTokens.has(token)),
      },
      options,
    )
  }
  const rotationIdentity = isAutoRotation(op) ? assertAutoRotation(op, handle) : null
  if (
    managed?.kind === 'remove' &&
    !handle.listMembers().some((member) => member.leafIndex === managed.leafIndex)
  )
    throw new OperationRejectedError('Removal target does not exist')
  return authorPrivateCommit(handle, async () => {
    const sourceState = handle.state
    const mls = memoryModel(handle)
    const own = sourceState.secretTree.leafNodes[2 * sourceState.privatePath.leafIndex]
    if (own === undefined) throw new Error('Missing memory author ratchet')
    stepRatchet(own.handshake)
    captureReceiveState(sourceState, mls)
    const before = mls.serializeState()
    const epoch = mls.epoch()
    const authenticatorBefore = mls.authenticator()
    const rotation =
      managed?.kind === 'rotation' || (managed === undefined && op.kind === 'rotation')
    const target =
      rotation || managed?.kind === 'ledger'
        ? null
        : managed?.kind === 'invite'
          ? managed.invite.recipientDID
          : managed?.kind === 'remove'
            ? (handle.listMembers().find((member) => member.leafIndex === managed.leafIndex)?.id ??
              null)
            : (decodeStoredValue(op.body) as { target: string }).target
    const bodies =
      managed?.kind === 'ledger'
        ? managed.tokens
        : managed?.kind === 'invite'
          ? managed.invite.ledgerEntries
          : managed?.kind === 'remove'
            ? (managed.ledgerEntries ?? [])
            : target === null || !namedEntries
              ? []
              : [
                  await signLedgerEntry({
                    identity: await createFullIdentity({
                      privateKey: sourceState.signaturePrivateKey,
                    }),
                    entry: {
                      type: 'note',
                      groupID: handle.groupID,
                      subject: handle.credential.id,
                      value: target,
                    },
                  }),
                ]
    const commit = mls.buildCommit(
      bodies,
      target === null
        ? {}
        : managed?.kind === 'remove'
          ? { removes: [target] }
          : { adds: [target] },
    )
    let candidate: Uint8Array
    let candidateAuthenticator: Uint8Array
    let candidateLedger: Array<string>
    suspendedProjections.add(mls)
    try {
      await mls.adopt(commit)
      candidate = encodeClientState(envelope(sourceState, mls))
      candidateAuthenticator = mls.authenticator().slice()
      candidateLedger = mls.ledgerTokens()
    } finally {
      mls.restoreState(before)
      suspendedProjections.delete(mls)
    }
    const welcome =
      target === null || managed?.kind === 'remove' ? null : new TextEncoder().encode(target)
    return {
      receipt: {
        commit,
        welcome: welcome?.slice() ?? null,
        referencedProposals: [],
        epoch,
        authenticatorBefore,
        candidateAuthenticator,
      },
      value: {
        commit,
        bodies,
        journal:
          rotationIdentity === null && managed === undefined
            ? candidate
            : encodeStoredValue({
                state: candidate,
                credential: handle.credential,
                ledger: candidateLedger,
              }),
        welcome:
          welcome === null || target === null ? null : { bytes: welcome, recipients: [target] },
        incarnation: rotationIdentity?.incarnation ?? 1,
        epoch,
        authenticatorBefore,
        digest: toB64U(sha256(commit)),
      },
    }
  })
}

export function sealedMemoryValidation(entryLabel = ENTRY_SEAL_LABEL): ControlValidationPort {
  return {
    async restoreValidation(built) {
      const journal = decodeControlJournal(built.journal)
      const state = decodeClientState(journal.sourceState)
      const identity = journal.source.identity
      if (
        state === undefined ||
        identity === null ||
        journal.checkpoint !== built.head ||
        built.epoch !== identity.epoch ||
        built.incarnation !== identity.incarnation ||
        toB64U(built.authenticatorBefore) !== toB64U(identity.authenticator) ||
        toB64U(sha256(built.payload)) !== built.payloadDigest
      )
        return null
      const source = () => model(state, journal.sourceCredential, true, true, {}, [], entryLabel)
      const check = async (payload: Uint8Array) => {
        const { commit, sealedEntries } = decodeCommitFrame(decodeHandshakeFrame(payload).payload)
        if (!verifyMemoryCommitTag(commit, identity.authenticator)) return null
        const working = source()
        const result = await working.processCommit({
          commit,
          context: {
            sealedEntries,
          },
        })
        return { working, result, header: await source().readCommitHeader(commit) }
      }
      return {
        source: journal.source,
        readCommitHeader: (commit) => source().readCommitHeader(commit),
        verifyOwn: async (value) => {
          if (toB64U(value.payload) !== toB64U(built.payload)) return false
          let candidateBytes = journal.candidate
          try {
            candidateBytes = decodeAutoRotationCandidate(candidateBytes).state
          } catch {
            // Standalone hosts may retain the raw client-state encoding.
          }
          const candidate = decodeClientState(candidateBytes)
          if (candidate === undefined) return false
          const checked = await check(value.payload)
          if (checked === null) return false
          return (
            checked.result.applied &&
            checked.header?.external !== true &&
            checked.header?.committerDID === journal.sourceCredential.id &&
            checked.working.epoch() === Number(candidate.groupContext.epoch) &&
            toB64U(checked.working.authenticator()) ===
              toB64U(candidate.keySchedule.epochAuthenticator)
          )
        },
        validateFrame: async (frame) => {
          try {
            const checked = await check(frame.payload)
            if (checked === null) return { kind: 'invalid', reason: 'policy' }
            const { result, header } = checked
            if (result.validation === 'unavailable')
              return { kind: 'unavailable', reason: 'missing-proposal' }
            if (!result.applied || header === null) return { kind: 'invalid', reason: 'policy' }
            return {
              kind: 'valid',
              header,
              advanced: result.advanced,
              removed: false,
              own: header.external !== true && header.committerDID === journal.sourceCredential.id,
            }
          } catch (error) {
            if (error instanceof DeliveredEntryCopyError) {
              const cause = error.cause
              if (
                cause !== null &&
                typeof cause === 'object' &&
                'reason' in cause &&
                cause.reason === 'missing-proposal'
              )
                return { kind: 'unavailable', reason: 'missing-proposal' }
              throw error
            }
            if (error instanceof Error && error.name === 'MissingLedgerEntriesError')
              return { kind: 'unavailable', reason: 'unexplained-own' }
            throw error
          }
        },
      }
    },
  }
}

export const independentCheckpointFrame = memoryCheckpointFrame

export async function buildMemoryCommit(
  source: GroupHandle,
  params: {
    entries?: Array<string>
    adds?: Array<KeyPackage>
    removes?: Array<string>
    updatedLeaf?: LeafNode
    external?: { leaf: LeafNode; identity: OwnIdentity }
    adopt?: boolean
  } = {},
) {
  const state = decodeClientState(encodeClientState(source.state))
  if (state === undefined) throw new Error('Missing model source state')
  const next = await restoreMemoryControlHandle({
    state,
    credential: source.credential,
    ledgerEntries: source.ledgerTokens,
    options: {
      resolveLedgerEntries: source.resolveLedgerEntries,
      keyRetention: source.context.clientConfig?.keyRetentionConfig,
    },
  })
  const model = memoryModel(next)
  const adds = params.adds?.map((value) => {
    if (!('identity' in value.leafNode.credential)) throw new Error('Missing Add credential')
    return parseMLSCredentialIdentity(value.leafNode.credential.identity).id
  })
  const raw = model.buildCommit(params.entries, { adds, removes: params.removes })
  const body = JSON.parse(new TextDecoder().decode(raw)) as MemoryLeafCommit
  if (params.adds !== undefined)
    body.keyPackages = Object.fromEntries(
      params.adds.map((value, index) => [
        requireValue(adds?.[index]),
        encodeMemoryKeyPackage(value),
      ]),
    )
  if (params.updatedLeaf !== undefined) body.updatedLeaf = encodeMemoryLeaf(params.updatedLeaf)
  if (params.external !== undefined) {
    body.external = true
    body.committerDID = params.external.identity.id
    body.signerDID = params.external.identity.id
    body.externalLeaf = encodeMemoryLeaf(params.external.leaf)
    body.externalSignature = toB64U(
      await source.context.cipherSuite.signature.sign(
        params.external.identity.privateKey,
        memoryExternalSignatureInput(source, body),
      ),
    )
  }
  const commit = frameMemoryCommit(
    memoryModule.tagMemoryCommit(
      new TextEncoder().encode(JSON.stringify(body)),
      model.authenticator(),
    ),
    source.groupID,
  )
  if (params.adopt) await model.adopt(commit)
  return { commit, next }
}
