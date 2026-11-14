import { type CryptoOptions, normalizeDID, type OwnIdentity } from '@kokuin/token'
import {
  assertRecoveryBinding,
  assertRetainsKnownEffects,
  authenticateRecoveryReply as authenticateTrustedReply,
  type CapturedRecoveryGroupInfo,
  type ClientState,
  type ControllerBinding,
  confirmationKey,
  confirmationTag,
  createNobleCryptoProvider,
  createRecoveryRequestFromTrust as createTrustedRequest,
  type DeviceRegistry,
  decodeGroupAnchor,
  denyApplicationSend,
  type GroupHandle,
  type GroupOptions,
  GroupRestoreError,
  inspectRecoveryGroupInfo,
  joinGroupExternal,
  LeafBindingError,
  LeafLapsedError,
  LedgerIncompleteError,
  openRecoveryVerdictFromTrust as openTrustedVerdict,
  parseMLSCredentialIdentity,
  RevokeProofError,
  recoverySignerEligible,
  restoreGroup,
  restrictCommitAuthoring,
  SealedGroupInfoError,
  verifyRosterAbsence as verifyTrustedRosterAbsence,
} from '@kumiai/mls'
import {
  type AuthenticatedRosterAbsence,
  type CapturedAppliedRecovery,
  type CapturedPendingRecovery,
  type CapturedRecapture,
  type CapturedRejoinRecord,
  copyRecoverySource,
  copyRecoveryTargetCapture,
  type ForkRecoveryAuthorisation,
  type OpenedRecoveryVerdict,
  type PendingRecovery,
  type RecoveryReconciliation,
  validateCaptureHead,
} from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import {
  type CiphersuiteName,
  decode,
  getCiphersuiteImpl,
  mlsMessageDecoder,
  wireformats,
} from 'ts-mls'

import { copyBytes } from './bytes.js'
import type { RecoveryAdoptionDependencies, RecoveryRouting } from './mls.js'
import type { GroupRecoveryTrust } from './persistence-types.js'
import {
  type CapturedRecoverySnapshot,
  decodeCapturedRecoveryCandidate,
  encodeCapturedRecoveryCandidate,
  RecoveryCandidateError,
  validateRecoverySource,
} from './recovery-codec.js'
import {
  leafBytes,
  offeredTree,
  publicTreeBytes,
  verifyOfferedGroupInfo,
} from './recovery-public-state.js'
import { capturedRecoveryAssociation } from './recovery-record.js'
import { setAdmission } from './registry/admission-configuration.js'
import type { SourceBinding, SourceExecutor } from './registry/source-executor-types.js'
import { recoveryTrustInputs } from './registry/trust.js'
import type { RegistryRecoverySource } from './registry/types.js'
import type { RecoveryEnvironment } from './registry/validation.js'

export { RecoveryCandidateError } from './recovery-codec.js'

export const RECOVERY_LABEL = 'kumiai/recovery/v1'

export async function deriveRecoverySecretFromTrust(
  trust: GroupRecoveryTrust,
  options: GroupOptions = {},
): Promise<Uint8Array> {
  const suite = await getCiphersuiteImpl(
    trust.ciphersuiteName as CiphersuiteName,
    options.cryptoProvider ?? createNobleCryptoProvider({ crypto: options.crypto }),
  )
  const utf8 = new TextEncoder()
  return await suite.kdf.expand(
    await suite.kdf.extract(utf8.encode(trust.groupID), trust.genesisAnchor),
    utf8.encode(RECOVERY_LABEL),
    32,
  )
}

export async function createRecoveryRequestFromTrust(params: {
  trust: GroupRecoveryTrust
  identity: OwnIdentity
  requestID: string
  deadlineMs?: number
  comparisonEpoch?: number
  options?: GroupOptions
}): Promise<{ request: Uint8Array; requestKey: Uint8Array }> {
  const result = await createTrustedRequest({ ...params, trust: recoveryTrustInputs(params.trust) })
  return { ...result, request: new TextEncoder().encode(result.request) }
}

export type AuthenticateRecoveryReplyParams = {
  trust: GroupRecoveryTrust
  sealed: Uint8Array
  requestID: string
  requestKey: Uint8Array
  options: GroupOptions
}

export async function authenticateRecoveryReply(
  params: AuthenticateRecoveryReplyParams,
): Promise<CapturedRecoveryGroupInfo | null> {
  return await authenticateTrustedReply({ ...params, trust: recoveryTrustInputs(params.trust) })
}

export async function inspectRecoveryCapture(params: {
  source: RegistryRecoverySource
  reply: CapturedRecapture
  environment: RecoveryEnvironment & { assertNotTerminal?: () => void }
}): Promise<{ groupID: string; epoch: number; authenticator: Uint8Array } | null> {
  const source = copyRecoverySource(validateRecoverySource(params.source))
  const { reply, environment } = params
  environment.assertNotTerminal?.()
  const verified = await authenticateRecoveryReply({
    trust: source.trust,
    sealed: reply.sealed,
    requestID: reply.requestID,
    requestKey: reply.requestKey,
    options: environment.options,
  })
  if (verified === null) return null
  let controller = source.trust.binding ?? undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      environment.assertNotTerminal?.()
      const facts = await inspectRecoveryGroupInfo({
        groupInfo: verified.groupInfo,
        identity: environment.identity,
        credential: source.trust.credential,
        controller,
        ...(decodeGroupAnchor(source.trust.genesisAnchor)?.controller == null
          ? {}
          : { ledgerEntries: verified.ledger }),
        options: { ...environment.options, ciphersuiteName: source.trust.ciphersuiteName },
      })
      if (
        (reply.epochFloor !== null && facts.epoch < reply.epochFloor) ||
        (source.identity !== null &&
          facts.epoch === source.identity.epoch &&
          !sameBytes(verified.groupInfoAuthenticator, source.identity.authenticator))
      )
        return null
      return { ...facts, authenticator: Uint8Array.from(verified.groupInfoAuthenticator) }
    } catch (cause) {
      if (
        attempt === 0 &&
        source.trust.binding !== null &&
        (cause instanceof LeafBindingError ||
          cause instanceof LeafLapsedError ||
          cause instanceof RevokeProofError)
      ) {
        // Renew against the authenticated public tree before any candidate can be constructed.
        controller =
          (await environment.recoveryBinding?.(
            recoveryBindingRequest(
              source.key.groupID,
              source.trust.binding.id,
              source.trust.binding,
            ),
          )) ?? undefined
        if (controller === undefined) return null
        continue
      }
      if (candidateRefused(cause) || cause instanceof LedgerIncompleteError) return null
      throw cause
    }
  }
  return null
}

export async function verifyRosterAbsence(
  params: Omit<AuthenticateRecoveryReplyParams, 'sealed'> & { evidence: Uint8Array },
): Promise<AuthenticatedRosterAbsence | null> {
  return await verifyTrustedRosterAbsence({ ...params, trust: recoveryTrustInputs(params.trust) })
}

export async function openRecoveryVerdictFromTrust(
  params: AuthenticateRecoveryReplyParams,
): Promise<OpenedRecoveryVerdict | null> {
  try {
    return await openTrustedVerdict({ ...params, trust: recoveryTrustInputs(params.trust) })
  } catch (error) {
    if (error instanceof SealedGroupInfoError || error instanceof LeafBindingError) return null
    throw error
  }
}

export type RecoveryBindingRequest = {
  groupID: string
  controllerID: string
  current: ControllerBinding
}

export function recoveryBindingRequest(
  groupID: string,
  controllerID: string,
  current: ControllerBinding,
): RecoveryBindingRequest {
  return { groupID, controllerID, current }
}

export type RecoveryBinding = (request: RecoveryBindingRequest) => Promise<ControllerBinding | null>

export type RecoveryReply = { groupInfo: Uint8Array; ledger: Array<string>; signer: string }

export type VerdictJudgeParams = {
  assertNotTerminal?: () => void
  group: GroupHandle
  sourceTree: ClientState['ratchetTree']
  known: DeviceRegistry
  requestID: string
  boundCommit?: BoundRecoveryCommit
}

export type BoundRecoveryCommit = { position: string; commitDigest: string; tag?: string }

/** Retained with the speculative handle for subsequent signer judgement. */
export type RecoveryCandidate = PendingRecovery & {
  group: GroupHandle
  sourceTree: ClientState['ratchetTree']
  groupInfo: Uint8Array
  knownRegistry: DeviceRegistry
  replyLedger: Array<string>
  signer: string
}

export async function knownRecoveryRegistry(
  known: DeviceRegistry,
  reply: DeviceRegistry,
  options?: CryptoOptions,
): Promise<DeviceRegistry> {
  const devices = new Map(reply.devices)
  for (const [did, record] of known.devices) {
    if (record.status === 'revoked' || !devices.has(did)) devices.set(did, record)
  }
  const controllers = new Map(reply.controllers)
  for (const [id, projection] of known.controllers) {
    const offered = controllers.get(id)
    // Unlogged offer metadata cannot displace retained controller evidence.
    if (offered?.recordedLog == null) controllers.set(id, projection)
    else await assertRetainsKnownEffects({ ...options, controller: id, known, candidate: reply })
  }
  return { devices, controllers }
}

export type RecoveryBindingMemory = {
  binding: ControllerBinding | undefined
  asked: boolean
  prepared: boolean
  unusable: Set<string>
}
export function createRecoveryBindingMemory(): RecoveryBindingMemory {
  return { binding: undefined, asked: false, prepared: false, unusable: new Set() }
}
const bindingMemories = new WeakMap<object, RecoveryBindingMemory>()
export function recoveryBindingMemory(owner: object): RecoveryBindingMemory {
  let memory = bindingMemories.get(owner)
  if (memory === undefined) {
    memory = createRecoveryBindingMemory()
    bindingMemories.set(owner, memory)
  }
  return memory
}

export function createRecoveryBindingState(
  identity: OwnIdentity,
  host?: RecoveryBinding,
  denySend = false,
  options: GroupOptions = {},
  memory: RecoveryBindingMemory = createRecoveryBindingMemory(),
) {
  const ownerDID = identity.id
  const unusable = memory.unusable
  const bindingID = (value: ControllerBinding): string =>
    JSON.stringify([
      value.id,
      value.prefix,
      value.capability,
      value.holderGrant,
      value.member,
      value.iat,
    ])
  function markBindingUnusable(id?: string): void {
    if (id == null) return
    unusable.delete(id)
    unusable.add(id)
    while (unusable.size > 16) {
      const oldest = unusable.values().next().value
      if (oldest != null) unusable.delete(oldest)
    }
  }

  async function usable(group: GroupHandle, candidate: ControllerBinding): Promise<boolean> {
    if (unusable.has(bindingID(candidate))) return false
    try {
      await assertRecoveryBinding({ group, identity, controller: candidate })
      return true
    } catch {
      return false
    }
  }
  function current(group: GroupHandle): ControllerBinding | undefined {
    const leaf = group.bindingOfDID(ownerDID)
    return leaf?.controller == null || leaf.prefix == null
      ? undefined
      : {
          id: leaf.controller,
          prefix: leaf.prefix,
          ...(leaf.member == null
            ? { capability: leaf.capability }
            : { member: leaf.member, iat: leaf.iat }),
          ...(leaf.holderGrant == null ? {} : { holderGrant: leaf.holderGrant }),
        }
  }
  async function request(group: GroupHandle): Promise<ControllerBinding | undefined> {
    if (memory.asked) return undefined
    memory.asked = true
    const held = current(group)
    if (host == null || held == null || group.anchor.controller == null) return undefined
    return (
      (await host(recoveryBindingRequest(group.groupID, group.anchor.controller, held))) ??
      undefined
    )
  }
  return {
    isBindingUnusable: (candidate: ControllerBinding): boolean =>
      unusable.has(bindingID(candidate)),
    candidateBindingMarker(group: GroupHandle): () => void {
      const carried = current(group)
      const id = carried == null ? undefined : bindingID(carried)
      return () => markBindingUnusable(id)
    },
    markCandidateBindingUnusable(group: GroupHandle): void {
      const carried = current(group)
      markBindingUnusable(carried == null ? undefined : bindingID(carried))
    },
    async prepare(group: GroupHandle): Promise<'ready' | 'renewal-required'> {
      memory.asked = false
      memory.prepared = true
      memory.binding = current(group)
      if (group.anchor.controller == null) return 'ready'
      if (memory.binding != null && (await usable(group, memory.binding))) return 'ready'
      memory.binding = await request(group)
      return memory.binding != null && (await usable(group, memory.binding))
        ? 'ready'
        : 'renewal-required'
    },
    async join(group: GroupHandle, reply: RecoveryReply) {
      if (!memory.prepared) {
        memory.prepared = true
        memory.binding = current(group)
      }
      let signerEligible = group.anchor.controller == null
      let candidateSource: GroupHandle | undefined
      const build = (controller?: ControllerBinding) => {
        signerEligible = group.anchor.controller == null
        return joinGroupExternal({
          identity,
          groupInfo: reply.groupInfo,
          credential: group.credential,
          resync: true,
          controller,
          beforeBinding: async ({ pending, source }) => {
            if (group.anchor.controller == null) return
            await assertRetainsKnownEffects({
              controller: group.anchor.controller,
              known: group.registry,
              candidate: source.registry,
              crypto: group.crypto,
            })
            if (
              !(await recoverySignerEligible({
                group: pending,
                registry: source.registry,
                signer: reply.signer,
              }))
            )
              throw new Error('Ineligible recovery attestation signer')
            signerEligible = true
            candidateSource = source
            if (controller == null || !(await usable(source, controller)))
              throw new LeafBindingError('floating-refused')
          },
          options: {
            ...options,
            keyRetention: group.context.clientConfig?.keyRetentionConfig,
            commitPolicy: group.commitPolicy,
            resolveLedgerEntries: group.resolveLedgerEntries,
            onLedgerEntries: group.onLedgerEntries,
          },
          ...(group.anchor.controller == null ? {} : { ledgerEntries: reply.ledger }),
        }).then((result) => {
          if (denySend) denyApplicationSend(result.group)
          return { ...result, group: restrictCommitAuthoring(result.group) }
        })
      }
      const candidate = async (controller?: ControllerBinding) => {
        const result = await build(controller)
        const carried = current(result.group)
        const id = carried == null ? undefined : bindingID(carried)
        return { ...result, markBindingUnusable: () => markBindingUnusable(id) }
      }
      try {
        return await candidate(memory.binding)
      } catch (error) {
        if (
          !signerEligible ||
          group.anchor.controller == null ||
          !(
            error instanceof LeafBindingError ||
            error instanceof LeafLapsedError ||
            error instanceof RevokeProofError
          )
        )
          return null
        memory.binding = await request(group)
        if (
          memory.binding == null ||
          candidateSource == null ||
          !(await usable(candidateSource, memory.binding))
        )
          return { renewalRequired: true } as const
        try {
          return await candidate(memory.binding)
        } catch (replacementError) {
          if (!signerEligible) return null
          return replacementError instanceof LeafBindingError ||
            replacementError instanceof LeafLapsedError ||
            replacementError instanceof RevokeProofError
            ? ({ renewalRequired: true } as const)
            : null
        }
      }
    },
  }
}

export function createVerdictJudge(params: VerdictJudgeParams) {
  const { group, sourceTree, known, requestID } = params
  let tuple: BoundRecoveryCommit | undefined =
    params.boundCommit == null ? undefined : { ...params.boundCommit }
  async function verdictRefusal(
    opened: OpenedRecoveryVerdict,
  ): Promise<'tuple' | 'ineligible' | null> {
    const { signer, verdict } = opened
    if (
      normalizeDID(signer) === normalizeDID(group.credential.id) ||
      tuple == null ||
      verdict.groupID !== group.groupID ||
      verdict.requestID !== requestID ||
      verdict.position !== tuple.position ||
      verdict.commitDigest !== tuple.commitDigest
    )
      return 'tuple'
    if (
      verdict.verdict === 'confirmed' &&
      (verdict.epoch !== Number(group.epoch) || verdict.tag !== tuple.tag)
    )
      return 'tuple'
    if (group.anchor.controller != null)
      return (await recoverySignerEligible({ group, registry: known, signer }))
        ? null
        : 'ineligible'
    if (verdict.verdict === 'confirmed') return null
    for (const node of sourceTree) {
      if (node == null || !('leaf' in node)) continue
      const credential = node.leaf.credential
      if (!('identity' in credential)) continue
      try {
        if (
          normalizeDID(parseMLSCredentialIdentity(credential.identity).id) === normalizeDID(signer)
        )
          return null
      } catch {}
    }
    return 'ineligible'
  }
  return {
    boundCommit: () => (tuple == null ? undefined : { ...tuple }),
    async confirmationKey({ position, commitDigest }: { position: string; commitDigest: string }) {
      if (tuple != null && (tuple.position !== position || tuple.commitDigest !== commitDigest))
        throw new RecoveryCandidateError('Pending recovery already bound to another commit')
      tuple ??= { position, commitDigest }
      params.assertNotTerminal?.()
      const key = await confirmationKey({ group, position, commitDigest })
      try {
        params.assertNotTerminal?.()
        tuple.tag = confirmationTag({ key, requestID })
        return key
      } catch (error) {
        key.fill(0)
        throw error
      }
    },
    verdictRefusal,
    async judgeVerdict(opened: OpenedRecoveryVerdict): Promise<'authoritative' | 'advisory'> {
      const { verdict } = opened
      if (
        verdict.verdict === 'superseded' ||
        (verdict.verdict === 'refused' && verdict.refusalAuthority !== 'authenticated-commit')
      )
        return 'advisory'
      return (await verdictRefusal(opened)) === null ? 'authoritative' : 'advisory'
    },
  }
}

export type CapturedRecoveryEnvironment = RecoveryEnvironment & {
  bindingOwner?: object
  assertNotTerminal?: () => void
  denySend?: boolean
  accept: RecoveryAdoptionDependencies['accept']
}

const capturedBindings = new WeakMap<object, RecoveryBindingMemory>()

function capturedBindingState(environment: CapturedRecoveryEnvironment) {
  const owner = environment.bindingOwner ?? environment
  let memory = capturedBindings.get(owner)
  if (memory === undefined) {
    memory = createRecoveryBindingMemory()
    capturedBindings.set(owner, memory)
  }
  return createRecoveryBindingState(
    environment.identity,
    environment.recoveryBinding,
    environment.denySend,
    environment.options,
    memory,
  )
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

function sameOrigin(left: RegistryRecoverySource, right: RegistryRecoverySource): boolean {
  return (
    left.key.groupID === right.key.groupID &&
    left.key.incarnation === right.key.incarnation &&
    left.trustDigest === right.trustDigest &&
    ((left.identity === null && right.identity === null) ||
      (left.identity !== null &&
        right.identity !== null &&
        left.identity.epoch === right.identity.epoch &&
        sameBytes(left.identity.authenticator, right.identity.authenticator)))
  )
}

function assertOwner(
  source: RegistryRecoverySource,
  environment: CapturedRecoveryEnvironment,
): void {
  if (
    normalizeDID(source.trust.credential.id) !== normalizeDID(environment.identity.id) ||
    typeof environment.accept !== 'function'
  )
    throw new RecoveryCandidateError('Invalid captured recovery environment')
}

function candidateRefused(cause: unknown): boolean {
  return (
    cause instanceof SealedGroupInfoError ||
    cause instanceof LeafBindingError ||
    cause instanceof LeafLapsedError ||
    cause instanceof RevokeProofError
  )
}

async function authenticateSnapshot(
  snapshot: CapturedRecoverySnapshot,
  requestKey: Uint8Array,
  environment: CapturedRecoveryEnvironment,
): Promise<void> {
  let reply: CapturedRecoveryGroupInfo | null
  try {
    reply = await authenticateRecoveryReply({
      trust: snapshot.source.trust,
      sealed: snapshot.attestedReply,
      requestID: snapshot.requestID,
      requestKey,
      options: environment.options,
    })
  } catch (cause) {
    if (candidateRefused(cause))
      throw new RecoveryCandidateError('Saved recovery attestation refused', { cause })
    throw cause
  }
  try {
    if (
      reply === null ||
      !sameBytes(reply.groupInfo, snapshot.groupInfo) ||
      reply.signer !== snapshot.signer ||
      JSON.stringify(reply.ledger) !== JSON.stringify(snapshot.replyLedger) ||
      reply.captureHead !== snapshot.captureHead ||
      !sameBytes(reply.groupInfoAuthenticator, snapshot.target.groupInfoAuthenticator) ||
      !sameBytes(
        publicTreeBytes({
          ...snapshot.state,
          ratchetTree: offeredTree(snapshot.state, reply.groupInfo),
        }).tree,
        publicTreeBytes({ ...snapshot.state, ratchetTree: snapshot.sourceTree }).tree,
      )
    )
      throw new RecoveryCandidateError('Captured recovery attestation mismatch')
  } catch (cause) {
    if (cause instanceof RecoveryCandidateError) throw cause
    throw new RecoveryCandidateError('Invalid saved recovery attestation', { cause })
  }
}

async function capturedPending(
  snapshot: CapturedRecoverySnapshot,
  requestKey: Uint8Array,
  environment: CapturedRecoveryEnvironment,
): Promise<CapturedPendingRecovery> {
  const source = copyRecoverySource(snapshot.source)
  const target = copyRecoveryTargetCapture(snapshot.target)
  const key = copyBytes(requestKey)
  let group: GroupHandle
  try {
    environment.assertNotTerminal?.()
    group = restrictCommitAuthoring(
      await restoreGroup({
        state: snapshot.state,
        credential: source.trust.credential,
        ledgerEntries: snapshot.replyLedger,
        options: { ...environment.options, ciphersuiteName: source.trust.ciphersuiteName },
      }),
    )
  } catch (cause) {
    if (cause instanceof GroupRestoreError)
      throw new RecoveryCandidateError('Saved recovery state refused', { cause })
    throw cause
  }
  if (environment.denySend) denyApplicationSend(group)
  const binding = capturedBindingState(environment)
  let judge: ReturnType<typeof createVerdictJudge>
  try {
    judge = createVerdictJudge({
      assertNotTerminal: environment.assertNotTerminal,
      group,
      sourceTree: snapshot.sourceTree,
      known: snapshot.knownRegistry,
      requestID: snapshot.requestID,
      boundCommit: snapshot.boundCommit,
    })
  } catch (cause) {
    throw new RecoveryCandidateError('Saved recovery verdict binding refused', { cause })
  }
  if (snapshot.boundCommit?.tag !== undefined) {
    try {
      await judge.confirmationKey({
        position: snapshot.boundCommit.position,
        commitDigest: snapshot.boundCommit.commitDigest,
      })
    } catch (cause) {
      if (candidateRefused(cause))
        throw new RecoveryCandidateError('Saved recovery confirmation refused', { cause })
      throw cause
    }
    if (judge.boundCommit()?.tag !== snapshot.boundCommit.tag)
      throw new RecoveryCandidateError('Captured recovery confirmation tag mismatch')
  }
  const markBindingUnusable = binding.candidateBindingMarker(group)
  const pending: CapturedPendingRecovery = {
    get candidateIdentity() {
      return {
        ...source.key,
        incarnation: source.key.incarnation + 1,
        epoch: snapshot.epoch,
        authenticator: copyBytes(snapshot.state.keySchedule.epochAuthenticator),
      }
    },
    get source() {
      return copyRecoverySource(source)
    },
    get target() {
      return copyRecoveryTargetCapture(target)
    },
    get commit() {
      return copyBytes(snapshot.commit)
    },
    epoch: snapshot.epoch,
    markBindingUnusable,
    confirmationKey: judge.confirmationKey,
    judgeVerdict: judge.judgeVerdict,
    serialize: () => {
      environment.assertNotTerminal?.()
      return encodeCapturedRecoveryCandidate(
        { ...snapshot, source, target, state: group.state, boundCommit: judge.boundCommit() },
        key,
      )
    },
    async onAccepted(expected, proof, write, admission) {
      const narrowed = validateRecoverySource(expected as RegistryRecoverySource)
      if (!sameOrigin(source, narrowed) || typeof write !== 'function')
        throw new TypeError('Captured recovery source mismatch')
      const input = { source: copyRecoverySource(narrowed), proof, write }
      if (admission !== undefined) setAdmission(input, admission)
      return await environment.accept({ id: snapshot.requestID }, input)
    },
  }
  candidateGroups.set(pending, group)
  return pending
}

export async function buildRecoveryCandidate(params: {
  source: RegistryRecoverySource
  sealed: Uint8Array
  requestID: string
  requestKey: Uint8Array
  target: RecoveryRouting
  environment: CapturedRecoveryEnvironment
}): Promise<CapturedAppliedRecovery> {
  const source = copyRecoverySource(validateRecoverySource(params.source))
  const { environment } = params
  assertOwner(source, environment)
  if (!params.target.targetID || !params.target.topicID)
    throw new TypeError('Invalid recovery target')
  const sealed = copyBytes(params.sealed)
  const requestKey = copyBytes(params.requestKey)
  environment.assertNotTerminal?.()
  const reply = await authenticateRecoveryReply({
    trust: source.trust,
    sealed,
    requestID: params.requestID,
    requestKey,
    options: environment.options,
  })
  if (reply === null) return null
  const info = decode(mlsMessageDecoder, reply.groupInfo)
  if (info?.wireformat !== wireformats.mls_group_info) return null
  let controller = source.trust.binding ?? undefined
  const build = () => {
    environment.assertNotTerminal?.()
    return joinGroupExternal({
      identity: environment.identity,
      credential: source.trust.credential,
      groupInfo: reply.groupInfo,
      resync: true,
      controller,
      ...(decodeGroupAnchor(source.trust.genesisAnchor)?.controller == null
        ? {}
        : { ledgerEntries: reply.ledger }),
      options: { ...environment.options, ciphersuiteName: source.trust.ciphersuiteName },
      beforeBinding: async ({ source: before }) => {
        const controllerID = before.anchor.controller
        if (controllerID != null)
          await assertRetainsKnownEffects({
            controller: controllerID,
            known: source.trust.registry,
            candidate: before.registry,
            crypto: before.crypto,
          })
        if (controller !== undefined) {
          if (capturedBindingState(environment).isBindingUnusable(controller))
            throw new LeafBindingError('floating-refused')
          environment.assertNotTerminal?.()
          await assertRecoveryBinding({ group: before, identity: environment.identity, controller })
        }
      },
    }).then((result) => {
      if (environment.denySend) denyApplicationSend(result.group)
      return { ...result, group: restrictCommitAuthoring(result.group) }
    })
  }
  let result: Awaited<ReturnType<typeof build>>
  try {
    result = await build()
  } catch (error) {
    if (
      !(
        error instanceof LeafBindingError ||
        error instanceof LeafLapsedError ||
        error instanceof RevokeProofError
      )
    )
      throw error
    if (source.trust.binding === null) return null
    controller =
      (await environment.recoveryBinding?.({
        groupID: source.key.groupID,
        controllerID: source.trust.binding.id,
        current: source.trust.binding,
      })) ?? undefined
    if (controller === undefined) return { renewalRequired: true }
    try {
      result = await build()
    } catch (replacementError) {
      if (
        replacementError instanceof LeafBindingError ||
        replacementError instanceof LeafLapsedError ||
        replacementError instanceof RevokeProofError
      )
        return { renewalRequired: true }
      throw replacementError
    }
  }
  const target = {
    ...params.target,
    groupInfoEpoch: Number(info.groupInfo.groupContext.epoch),
    groupInfoAuthenticator: copyBytes(reply.groupInfoAuthenticator),
    captureHead: validateCaptureHead(reply.captureHead),
  }
  return await capturedPending(
    {
      source,
      target,
      captureHead: target.captureHead,
      searchFrom: target.captureHead,
      state: result.group.state,
      sourceTree: offeredTree(result.group.state, reply.groupInfo),
      knownRegistry: result.sourceRegistry,
      attestedReply: sealed,
      groupInfo: reply.groupInfo,
      replyLedger: reply.ledger,
      signer: reply.signer,
      commit: result.commitMessage,
      epoch: Number(result.group.epoch),
      requestID: params.requestID,
    },
    requestKey,
    environment,
  )
}

const candidateGroups = new WeakMap<CapturedPendingRecovery, GroupHandle>()
export async function restoreRecoveryCandidateGroupInScope(
  params: Parameters<typeof restoreRecoveryCandidate>[0],
): Promise<GroupHandle> {
  const pending = await restoreRecoveryCandidate(params)
  const group = candidateGroups.get(pending)
  if (group === undefined) throw new RecoveryCandidateError('Missing restored candidate')
  return group
}

export async function restoreRecoveryCandidate(params: {
  source: RegistryRecoverySource
  candidate: Uint8Array
  requestKey: Uint8Array
  environment: CapturedRecoveryEnvironment
}): Promise<CapturedPendingRecovery> {
  let source: RegistryRecoverySource
  try {
    source = validateRecoverySource(params.source)
  } catch (cause) {
    throw new RecoveryCandidateError('Invalid saved recovery source', { cause })
  }
  assertOwner(source, params.environment)
  params.environment.assertNotTerminal?.()
  const snapshot = decodeCapturedRecoveryCandidate(params.candidate, params.requestKey)
  if (!sameOrigin(source, snapshot.source))
    throw new RecoveryCandidateError('Captured recovery origin mismatch')
  await authenticateSnapshot(snapshot, params.requestKey, params.environment)
  return await capturedPending(snapshot, params.requestKey, params.environment)
}

export async function validateRecoveryCandidateInScope(params: {
  record: CapturedRejoinRecord
  requestKey?: Uint8Array
  source: RegistryRecoverySource
  environment: CapturedRecoveryEnvironment
}) {
  assertOwner(params.source, params.environment)
  params.environment.assertNotTerminal?.()
  const snapshot = capturedRecoveryAssociation(params.record, params.requestKey)
  if (!sameOrigin(params.source, snapshot.source))
    throw new RecoveryCandidateError('Captured recovery origin mismatch')
  await authenticateSnapshot(
    snapshot,
    params.requestKey ?? params.record.requestKey,
    params.environment,
  )
  params.environment.assertNotTerminal?.()
  return {
    ...params.record.candidateIdentity,
    authenticator: copyBytes(snapshot.state.keySchedule.epochAuthenticator),
  }
}

type RecoveryCaptureInput = {
  source: RegistryRecoverySource
  target: RecoveryRouting
  record: CapturedRejoinRecord
  requestKey?: Uint8Array
  forkAuthorisation?: ForkRecoveryAuthorisation
  reply: CapturedRecapture
  environment: CapturedRecoveryEnvironment
}
type RecoveryCaptureCommand = {
  executor: SourceExecutor
  request: {
    binding: SourceBinding
    command: 'recovery.reconcile'
    input: [CapturedRejoinRecord, CapturedRecapture]
  }
}
// The orchestration seam settles only after the source command has released its owner.
export async function reconcileRecoveryCapture(
  params: RecoveryCaptureInput | RecoveryCaptureCommand,
): Promise<RecoveryReconciliation> {
  if ('executor' in params) return (await params.executor.execute(params.request)).value
  return await reconcileRecoveryCaptureInScope(params)
}

// Managed callers already hold G here; never call the outer orchestration seam from a scope.
export async function reconcileRecoveryCaptureInScope(
  params: RecoveryCaptureInput,
): Promise<RecoveryReconciliation> {
  const { record, reply, environment } = params
  const source = validateRecoverySource(params.source)
  assertOwner(source, environment)
  environment.assertNotTerminal?.()
  const snapshot = capturedRecoveryAssociation(record, params.requestKey)
  if (
    record.target.targetID !== params.target.targetID ||
    record.target.topicID !== params.target.topicID
  )
    throw new TypeError('Captured recovery origin or target mismatch')
  await authenticateSnapshot(snapshot, params.requestKey ?? record.requestKey, environment)
  environment.assertNotTerminal?.()
  const recaptured = await authenticateRecoveryReply({
    trust: snapshot.source.trust,
    sealed: reply.sealed,
    requestID: reply.requestID,
    requestKey: reply.requestKey,
    options: environment.options,
  })
  if (recaptured === null) return { kind: 'retry' }
  const info = decode(mlsMessageDecoder, recaptured.groupInfo)
  if (info?.wireformat !== wireformats.mls_group_info) return { kind: 'retry' }
  const suite = await getCiphersuiteImpl(
    source.trust.ciphersuiteName as CiphersuiteName,
    environment.options.cryptoProvider ??
      createNobleCryptoProvider({ crypto: environment.options.crypto }),
  )
  environment.assertNotTerminal?.()
  if (!(await verifyOfferedGroupInfo(snapshot.state, info, suite))) return { kind: 'retry' }
  const epoch = Number(info.groupInfo.groupContext.epoch)
  if (!Number.isSafeInteger(epoch)) return { kind: 'retry' }
  const targetBehind =
    epoch < record.target.groupInfoEpoch || (reply.epochFloor !== null && epoch < reply.epochFloor)
  // A stale origin cannot settle X. An authenticated lower head still explains why it must wait.
  if (
    !sameOrigin(source, snapshot.source) &&
    (params.forkAuthorisation !== undefined || !targetBehind)
  )
    throw new TypeError('Captured recovery origin or target mismatch')
  if (params.forkAuthorisation !== undefined) {
    const authorisation = params.forkAuthorisation
    if (
      authorisation.attemptID === record.id ||
      authorisation.source.groupID !== source.key.groupID ||
      authorisation.source.incarnation !== source.key.incarnation ||
      epoch < authorisation.splitEpoch
    )
      return { kind: 'retry', reason: 'target-behind' }
    return { kind: 'superseded-branch', epoch: authorisation.splitEpoch, authorisation }
  }
  if (targetBehind) return { kind: 'retry', reason: 'target-behind' }
  if (epoch === record.target.groupInfoEpoch)
    return sameBytes(recaptured.groupInfoAuthenticator, record.target.groupInfoAuthenticator)
      ? { kind: 'head-only', head: validateCaptureHead(recaptured.captureHead) }
      : { kind: 'retry', reason: 'capture-authenticator-disagreement' }
  const fresh = leafBytes(
    snapshot.state,
    snapshot.state.ratchetTree[snapshot.state.privatePath.leafIndex * 2],
  )
  const present = offeredTree(snapshot.state, recaptured.groupInfo).some(
    (node) => node?.nodeType === 1 && sameBytes(leafBytes(snapshot.state, node), fresh),
  )
  return present
    ? { kind: 'accepted', epoch, leafDigest: toB64U(sha256(fresh)) }
    : { kind: 'unapplied-later', epoch, leafDigest: toB64U(sha256(fresh)) }
}
