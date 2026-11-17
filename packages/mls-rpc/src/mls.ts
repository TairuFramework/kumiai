import {
  type CryptoOptions,
  isVerifiedToken,
  normalizeDID,
  type OwnIdentity,
  stringifyToken,
  verifyToken,
} from '@kokuin/token'
import {
  confirmationKey,
  createRecoveryRequest,
  decodeClientState,
  denyApplicationSend,
  encodeClientState,
  encodeGroupAnchor,
  type GroupHandle,
  MissingLedgerEntriesError,
  openRecoveryGroupInfo,
  openRecoveryVerdict,
  openSealedLedger,
  ownCommitDigest,
  type RecoveryGroupInfo,
  recoverySignerEligible,
  restoreGroup,
  restrictCommitAuthoring,
  sealCapturedGroupInfo,
  sealGroupInfo,
  sealLedger,
  sealRecoveryVerdict,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import type {
  AdmissionContext,
  AdoptionExpected,
  AdoptionWriteFactory,
  AnchorSlot,
  AnchorStore,
  AppliedRecovery,
  AuthenticatedRosterAbsence,
  CapturedRecapture,
  CapturedRecoveryPort,
  CapturedRejoinRecord,
  CommitHeader,
  ControlAdoptionPort,
  ControlSnapshot,
  ControlStore,
  ControlValidation,
  ControlValidationPort,
  EvictionInstallResult,
  ForkRecoveryAttempt,
  ForkRecoveryAuthorisation,
  GroupKey,
  GroupMLS,
  GroupMLSApplyRecoveryParams,
  GroupMLSCreateRecoveryRequestParams,
  GroupMLSOpenRecoveryVerdictParams,
  GroupMLSOpenSealedLedgerParams,
  LogPosition,
  OpenedRecoveryVerdict,
  ReadyControlScope,
  RecoveryConfirmationBinding,
  RecoveryReconciliation,
  ResyncProof,
  RosterEntry,
  SafetyHold,
} from '@kumiai/rpc'
import {
  applyChanges,
  bindControlBatch,
  ControlWriteNotCommittedError,
  consumeOwnOccurrence,
  controlSafetyHeld,
  GroupSafetyHeldError,
  isHardControlHold,
  publicControlSnapshot,
  RecoveryTargetBehindError,
  StorageOutcomeUnknownError,
} from '@kumiai/rpc'
import { ciphersuites, decode, mlsMessageDecoder, wireformats } from 'ts-mls'

import { guardedReplace, type HandleAccess, type UnmanagedControlHandleAccess } from './access.js'
import { processOwnedCommit } from './apply-commit.js'
import { copyBytes } from './bytes.js'
import { createControlAdoptionPort } from './control-adoption.js'
import { createControlValidationPort, validateRecoveryCommit } from './control-validation.js'
import { createGroupCryptoBase, registryControlEntryLabels } from './crypto.js'
import { propagateDurableClock } from './durable-clock.js'
import { copyStoredValue } from './memory-incarnation-stores.js'
import { GroupUnavailableError } from './persistence-errors.js'
import type { GroupRecoveryTrust } from './persistence-types.js'
import {
  authenticateRecoveryReply,
  type BoundRecoveryCommit,
  buildRecoveryCandidate,
  createRecoveryBindingState,
  createRecoveryRequestFromTrust,
  createVerdictJudge,
  deriveRecoverySecretFromTrust,
  inspectRecoveryCapture,
  openRecoveryVerdictFromTrust,
  RECOVERY_LABEL,
  type RecoveryBinding,
  type RecoveryCandidate,
  reconcileRecoveryCapture,
  reconcileRecoveryCaptureInScope,
  recoveryBindingMemory,
  restoreRecoveryCandidate,
  verifyRosterAbsence,
} from './recovery.js'
import {
  decodeCapturedRecoveryCandidate,
  decodeRecoveryCandidate,
  encodeRecoveryCandidate,
} from './recovery-codec.js'
import {
  admissionOf,
  setAdmission,
  setAdmissionExecution,
} from './registry/admission-configuration.js'
import {
  controlCandidateRestore,
  controlSourceRestore,
  registryControlBatch,
} from './registry/control-batch.js'
import { controlCommands } from './registry/source-control-commands.js'
import type { SourceCryptoScope } from './registry/source-crypto-commands.js'
import type { ManagedRecoveryCandidate, RegistryRecoverySource } from './registry/types.js'
import type { RecoveryEnvironment } from './registry/validation.js'
import { runRemovalBatch } from './removal.js'
import { assertNotTerminal } from './terminal-admission.js'

// Bound only by the registry adapter, never by host-supplied dependency data.
export const registryRosterSealers = new WeakMap<
  UnmanagedControlHandleAccess | HandleAccess,
  NonNullable<CapturedRecoveryPort['sealRosterAbsence']>
>()

export const groupHandleAccess = new WeakMap<
  GroupMLS,
  UnmanagedControlHandleAccess | HandleAccess
>()

const recoveryAcceptances = new WeakMap<
  UnmanagedControlHandleAccess,
  Map<string, Promise<EvictionInstallResult>>
>()

type ControlPrepareState = {
  admission?: AdmissionContext
  sourceScope: SourceCryptoScope
  source: AdoptionExpected
  snapshot: ControlSnapshot
  anchor: AnchorSlot | null
  control: ControlStore
  anchorStore: AnchorStore
  isolated: GroupMLS
  crypto: ReturnType<typeof createGroupCryptoBase>
  adoption: ControlAdoptionPort
  validation: ControlValidationPort
  validations: Map<number, ControlValidation>
  writes: Array<Promise<void>>
}

// Every handed-out closure reaches private batch state through this one revocable reference.
function scopedControlPrepare(state: ControlPrepareState) {
  let retained: ControlPrepareState | undefined = state
  let unbind: (() => void) | undefined
  const release = () => {
    const unsubscribe = unbind
    unbind = undefined
    retained = undefined
    unsubscribe?.()
  }
  unbind = state.sourceScope.onRevoke(release)
  const current = () => {
    if (retained === undefined) throw new Error('Control prepare scope has ended')
    retained.sourceScope.assertLive()
    return retained
  }
  const call =
    <TArgs extends Array<unknown>, TResult>(
      select: (state: ControlPrepareState) => (...args: TArgs) => TResult | Promise<TResult>,
    ) =>
    async (...args: TArgs): Promise<TResult> => {
      const result = await select(current())(...args)
      const snapshot = await current().control.load()
      current().snapshot = snapshot
      const anchor = await current().anchorStore.load()
      current().anchor = anchor
      return result
    }
  const currentValidation = (id: number) => {
    const validation = current().validations.get(id)
    if (validation === undefined) throw new Error('Unknown control validation')
    return validation
  }
  const validationFacade = (id: number, source: AdoptionExpected): ControlValidation => {
    return {
      source: copyStoredValue(source),
      readCommitHeader: call(() => currentValidation(id).readCommitHeader),
      validateFrame: call(() => currentValidation(id).validateFrame),
      verifyOwn: call(() => currentValidation(id).verifyOwn),
    }
  }
  const scope: ReadyControlScope = {
    source: copyStoredValue(state.source),
    control: () => publicControlSnapshot(current().snapshot),
    anchor: () => copyStoredValue(current().anchor),
    readEpoch: call((state) => state.isolated.readEpoch),
    readCommitHeader: call((state) => state.isolated.readCommitHeader),
    rosterEntries: call((state) => state.isolated.rosterEntries),
    isLedgerComplete: call((state) => state.isolated.isLedgerComplete),
    exportSecret: call((state) => state.crypto.exportSecret),
    validation: {
      restoreValidation: async (built) => {
        const restored = await current().validation.restoreValidation(built)
        const state = current()
        if (restored === null) return null
        const id = state.validations.size
        state.validations.set(id, restored)
        return validationFacade(id, restored.source)
      },
    },
    consumeOwnOccurrence: call((state) => (frame, at, mutationID, outcomeID) => {
      const ids = [outcomeID, mutationID]
      return consumeOwnOccurrence(
        {
          control: state.control,
          validation: scope.validation,
          adoption: { adopt: scope.prepareOwn },
          admission: state.admission,
          now: () => at,
          newID: () => {
            const id = ids.shift()
            if (id === undefined) throw new Error('Unexpected own occurrence ID')
            return id
          },
          emit: () => {},
        },
        frame,
      )
    }),
    prepareCommit: call(
      (state) => (input) =>
        state.isolated.processCommit({
          ...input,
          // The batch owner controls admission for every inner preparation.
          admission: state.admission ?? input.admission ?? admissionOf(input),
        }),
    ),
    prepareOwn: call(
      (state) => (journal, expected, write, admission) =>
        state.adoption.adopt(journal, expected, write, state.admission ?? admission),
    ),
    stageControl: (inputChanges, mutationID, skipBuild) => {
      const state = current()
      const built = state.snapshot.commitOnce
      const changes: Parameters<ControlStore['apply']>[0] =
        skipBuild !== undefined && built !== null
          ? {
              ...inputChanges,
              commitOnce: {
                ...built,
                skipped: true,
                retryForbidden:
                  skipBuild.retryForbidden || (built.retryForbidden ?? built.skipped === true),
              },
            }
          : inputChanges
      state.snapshot = applyChanges(
        state.snapshot,
        changes,
        state.source.identity === null ? null : { kind: 'cursor', source: state.source.identity },
        state.source.key,
      )
      state.writes.push(
        state.control.apply(changes, mutationID).then(async () => {
          const snapshot = await current().control.load()
          current().snapshot = snapshot
        }),
      )
    },
    stageAnchor: (slot) => {
      const state = current()
      state.anchor = copyStoredValue(slot)
      state.writes.push(state.anchorStore.save(slot))
    },
  }
  return {
    scope,
    drain: () => Promise.all(current().writes),
    release,
  }
}

const utf8 = new TextEncoder()

/**
 * The label the non-rotating recovery secret is derived under. This secret is the root of
 * BOTH the commit topic and the rendezvous topic — everything downstream of it depends on
 * this one label.
 *
 * **This secret is NOT epoch-bound and must never be used for anything that a removed
 * member has to be cut off from.** The port asks for exactly that — a value stable for the
 * group's whole life, so a peer stranded at any epoch can still name the topic it heals on —
 * and a removed member keeps it for life by design.
 */
export { RECOVERY_LABEL } from './recovery.js'

/**
 * A per-commit ledger-entry resolver, installed at handle-construction time and swapped
 * per commit.
 *
 * WHY THIS EXISTS, and it is a seam rather than a nicety: {@link GroupMLS.processCommit}
 * is handed sealed entries scoped to ONE commit's frame — the bodies ride that
 * frame and nowhere else — but `@kumiai/mls`'s `GroupHandle` takes its resolver once, in
 * `GroupOptions`, and offers no way to change it afterwards. So a host cannot honour the
 * per-commit contract with a plain handle: it must install this indirection when it BUILDS
 * the group (createGroup / processWelcome / restoreGroup) and hand the same slot to the
 * ports. Passing anything else means a commit resolves entries against whatever resolver
 * the handle happened to be born with.
 */
export type LedgerEntrySlot = {
  /** Pass as `GroupOptions.resolveLedgerEntries` wherever the handle is built. */
  resolve: (ids: Array<string>) => Promise<Array<string>>
  /** Install the resolver riding one commit's frame, for that commit's duration. */
  install: (resolver: ((ids: Array<string>) => Promise<Array<string>>) | undefined) => void
}

export function createLedgerEntrySlot(): LedgerEntrySlot {
  let current: ((ids: Array<string>) => Promise<Array<string>>) | undefined
  return {
    resolve: async (ids) => {
      if (current == null) {
        // No frame is being applied, or the frame carried no resolver. The handle's
        // pre-pass reads this as "the bodies are not reachable", which is the truth.
        throw new MissingLedgerEntriesError(ids)
      }
      return await current(ids)
    },
    install: (resolver) => {
      current = resolver
    },
  }
}

export type RecoveryRouting = { targetID: string; topicID: string }

export type RecoveryAdoptionDependencies = {
  bindingOwner?: object
  manualRecovery?: { authorisationID: string; source: GroupKey; check(): Promise<void> }

  target: RecoveryRouting
  environment: RecoveryEnvironment
  readRecoverySource(): Promise<RegistryRecoverySource>
  accept(
    candidate: ManagedRecoveryCandidate,
    params: {
      source: RegistryRecoverySource
      proof: ResyncProof
      write: AdoptionWriteFactory
    },
  ): Promise<EvictionInstallResult>
}

export type GroupMLSDependencies = {
  settleForkRecoveryCapture?: (params: {
    record: CapturedRejoinRecord
    reply: CapturedRecapture
  }) => Promise<RecoveryReconciliation>
  authoriseForkRecovery?: (
    reply: CapturedRecapture,
    noticeID: string,
  ) => Promise<ForkRecoveryAuthorisation | null>
  readInstalledRecoveryLineage?: (params: {
    comparisonEpoch: number
    throughEpoch: number
  }) => Promise<Array<Uint8Array>>
  checkForkRecoveryCapture?: (params: {
    attempt: ForkRecoveryAttempt
    reply: CapturedRecapture
  }) => Promise<boolean>
  control: ControlStore
  readRecoverySource(): Promise<AdoptionExpected>
  recoveryAdoption?: RecoveryAdoptionDependencies
  onSafetyChanged?: (sink: (reason: SafetyHold) => void) => () => void
  onSafetyHold?: (latch: (reason: NonNullable<SafetyHold>) => void) => () => void
  recoverySecretFromTrust?: (trust: GroupRecoveryTrust) => Promise<Uint8Array>
}

export type GroupMLSParams = GroupMLSDependencies &
  CryptoOptions & {
    access: UnmanagedControlHandleAccess
    denySend?: boolean
    /** This member's signing identity: recovery requests and attestations are signed with it. */
    identity: OwnIdentity
    /** The slot the handle was built with. See {@link LedgerEntrySlot}. */
    entrySlot: LedgerEntrySlot
    /** Must match the paired GroupCrypto entry label. */
    entryLabel?: string
    /**
     * The group's recovery secret, read under `access.read`. Defaults to
     * {@link deriveRecoverySecret}. A host whose groups already use another derivation passes it
     * here for every restore of that group: the commit and rendezvous topics follow the choice.
     */
    recoverySecret?: (handle: GroupHandle) => Promise<Uint8Array>
    /**
     * Fresh own-leaf binding, at most once per `prepareRecovery()` round and its following reply
     * validation combined. Expiry then a floor refusal can cause two calls in the same attempt;
     * each binding/lapse/floor refusal starts another round under the original deadline.
     * No fixed call bound per attempt. Return null without waiting on the user.
     */
    recoveryBinding?: RecoveryBinding
  }

/** Below this a topic secret is guessable; the default derives 32 bytes. */
const MIN_RECOVERY_SECRET_BYTES = 16

export async function deriveRecoverySecret(handle: GroupHandle): Promise<Uint8Array> {
  const { cipherSuite } = handle.context
  return await cipherSuite.kdf.expand(
    await cipherSuite.kdf.extract(utf8.encode(handle.groupID), encodeGroupAnchor(handle.anchor)),
    utf8.encode(RECOVERY_LABEL),
    32,
  )
}

/**
 * {@link GroupMLS} over a live {@link GroupHandle} — the real lifecycle port.
 *
 * ## Where this diverges from the memory double in `@kumiai/rpc`'s fixtures
 *
 * 1. **`processCommit` advances the handle IN PLACE for a received commit.** ts-mls's
 *    `processMessage` replaces the handle's own state, so there is nothing to adopt: the
 *    double models a commit as a value that is adopted separately, which is only true for a
 *    commit this member AUTHORED (those really do produce a fresh handle, and the peer
 *    adopts it in `onAccepted`). A host that treated every commit as adopt-later would
 *    double-apply received ones.
 *
 * 2. **`rosterEntries` reads the ratchet tree, so a leaf with an unparsable credential is
 *    simply absent** rather than present-with-a-placeholder. The double's roster is a set of
 *    strings it was handed.
 *
 * 3. **`exportRecoverySecret` is derived from the group's GENESIS ANCHOR, which is public.**
 *    MLS has no lifelong group secret — every key schedule secret rotates with the epoch, and
 *    a member who joined at epoch 5 never held epoch 0's — so there is nothing secret and
 *    epoch-independent to derive it from. The double returns an opaque secret handed to it,
 *    which reads as though the value were confidential. It is not: anyone who has seen a
 *    GroupInfo for this group can compute the rendezvous topic. That is tolerable for what the
 *    topic is for (a stranded peer must be able to name it, and so must a removed one) but a
 *    host must not put anything on it that confidentiality depends on.
 */
export function createGroupMLS(params: GroupMLSParams): GroupMLS {
  return createGroupMLSBase(params, undefined, params.entryLabel)
}

export function createOwnedRecoveryMLS(params: GroupMLSParams, scope: SourceCryptoScope): GroupMLS {
  return createGroupMLSBase(params, undefined, params.entryLabel, scope)
}

function createGroupMLSBase(
  params: GroupMLSParams,
  deferNotifications?: (notify: () => void) => void,
  entryLabel?: string,
  sourceScope?: SourceCryptoScope,
): GroupMLS {
  const { access, identity, entrySlot } = params
  propagateDurableClock({}, [access, params.control])
  const publicGroupID = params.control.key.groupID
  const publicCrypto = params.crypto ?? params.recoveryAdoption?.environment.options.crypto
  const recoveryHandle = (handle: GroupHandle) =>
    params.denySend ? denyApplicationSend(handle) : handle
  const recovery = createRecoveryBindingState(
    identity,
    params.recoveryBinding,
    params.denySend,
    params.recoveryAdoption?.environment.options,
    params.recoveryAdoption?.bindingOwner === undefined
      ? undefined
      : recoveryBindingMemory(params.recoveryAdoption.bindingOwner),
  )

  let acceptances = recoveryAcceptances.get(access)
  if (acceptances == null) {
    acceptances = new Map()
    recoveryAcceptances.set(access, acceptances)
  }
  const accepting = acceptances
  function makeCandidate(
    data: Omit<
      RecoveryCandidate,
      | 'candidateIdentity'
      | 'markBindingUnusable'
      | 'confirmationKey'
      | 'judgeVerdict'
      | 'onAccepted'
      | 'serialize'
    >,
    requestID: string,
    requestKey: Uint8Array,
    boundCommit?: BoundRecoveryCommit,
  ): RecoveryCandidate {
    const judge = createVerdictJudge({
      assertNotTerminal: () => assertNotTerminal(access),
      group: data.group,
      sourceTree: data.sourceTree,
      known: data.knownRegistry,
      requestID,
      boundCommit,
    })
    const markBindingUnusable = recovery.candidateBindingMarker(data.group)
    const authenticator = data.group.state.keySchedule.epochAuthenticator
    const id = Array.from(authenticator).join(',')
    let accepted: Promise<EvictionInstallResult> | undefined
    return {
      ...data,
      get candidateIdentity() {
        return {
          ...params.control.key,
          incarnation: params.control.key.incarnation + 1,
          epoch: data.epoch,
          authenticator: copyBytes(authenticator),
        }
      },
      markBindingUnusable,
      confirmationKey: judge.confirmationKey,
      judgeVerdict: judge.judgeVerdict,
      serialize: () => {
        assertNotTerminal(access)
        return encodeRecoveryCandidate(
          { ...data, state: data.group.state, requestID, boundCommit: judge.boundCommit() },
          requestKey,
        )
      },
      onAccepted: (write: AdoptionWriteFactory, admission?: AdmissionContext) => {
        if (typeof write !== 'function') {
          return Promise.reject(
            new ControlWriteNotCommittedError('Recovery requires an adoption write factory'),
          )
        }
        if (accepted == null) {
          let adoption = accepting.get(id)
          if (adoption == null) {
            adoption = (async () => {
              // Restored adoption co-commits this authenticator and its control write before publication.
              if (
                await access.read((current) =>
                  sameBytes(current.state.keySchedule.epochAuthenticator, authenticator),
                )
              )
                return
              return await guardedReplace({ access, next: data.group, adoption: write, admission })
            })()
            accepting.set(id, adoption)
            void adoption.then(
              () => accepting.delete(id),
              () => accepting.delete(id),
            )
          }
          accepted = adoption
            .then((result) => {
              if (result?.prerequisite !== undefined) accepted = undefined
              return result
            })
            .catch((error: unknown) => {
              accepted = undefined
              throw error
            })
        }
        return accepted
      },
    }
  }

  const captured = params.recoveryAdoption
  const capturedEnvironment =
    captured === undefined
      ? undefined
      : {
          ...captured.environment,
          bindingOwner: captured.bindingOwner,
          assertNotTerminal: () => assertNotTerminal(access),
          denySend: params.denySend,
          accept: captured.accept,
          recoveryBinding: captured.environment.recoveryBinding ?? params.recoveryBinding,
        }
  const port: GroupMLS = {
    getRecoveryLedger:
      captured === undefined
        ? undefined
        : async () => [...(await captured.readRecoverySource()).trust.ledger],
    capturedRecovery:
      captured === undefined || capturedEnvironment === undefined
        ? undefined
        : {
            async inspectCapture(reply) {
              return await inspectRecoveryCapture({
                source: await captured.readRecoverySource(),
                reply,
                environment: capturedEnvironment,
              })
            },
            authoriseForkRecovery: async (reply, noticeID) =>
              (await params.authoriseForkRecovery?.(reply, noticeID)) ?? null,
            async checkRosterAbsence(
              evidence,
              requestID,
              requestKey,
            ): Promise<AuthenticatedRosterAbsence | null> {
              const { trust } = await captured.readRecoverySource()
              assertNotTerminal(access)
              return await verifyRosterAbsence({
                trust,
                evidence,
                requestID,
                requestKey,
                options: capturedEnvironment.options,
              })
            },
            async sealRosterAbsence(request, captureHead) {
              return (await registryRosterSealers.get(access)?.(request, captureHead)) ?? null
            },
            async applyRecovery(sealed, requestID, requestKey) {
              const snapshot = await params.control.load()
              if (captured.manualRecovery === undefined && controlSafetyHeld(snapshot) !== null)
                return null
              await captured.manualRecovery?.check()
              const source = await captured.readRecoverySource()
              if (captured.manualRecovery === undefined && snapshot.forkRecoveryAttempt == null) {
                assertNotTerminal(access)
                const verified = await authenticateRecoveryReply({
                  trust: source.trust,
                  sealed,
                  requestID,
                  requestKey,
                  options: capturedEnvironment.options,
                })
                if (verified === null) return null
                const info = decode(mlsMessageDecoder, verified.groupInfo)
                if (info?.wireformat !== wireformats.mls_group_info) return null
                const epoch = Number(info.groupInfo.groupContext.epoch)
                const floor = Math.max(
                  snapshot.recoveryEpochFloor ?? 0,
                  source.identity?.epoch ?? 0,
                )
                if (
                  epoch < floor ||
                  (source.identity !== null &&
                    epoch === source.identity.epoch &&
                    !verified.groupInfoAuthenticator.every(
                      (byte, index) => byte === source.identity?.authenticator[index],
                    ))
                )
                  throw new RecoveryTargetBehindError('Recovery capture is target-behind')
              }
              if (
                snapshot.forkRecoveryAttempt != null &&
                !(await params.checkForkRecoveryCapture?.({
                  attempt: snapshot.forkRecoveryAttempt,
                  reply: { sealed, requestID, requestKey, epochFloor: snapshot.recoveryEpochFloor },
                }))
              )
                return null
              const candidate = await buildRecoveryCandidate({
                source,
                sealed,
                requestID,
                requestKey,
                target: captured.target,
                environment: capturedEnvironment,
              })
              await captured.manualRecovery?.check()
              if (
                captured.manualRecovery !== undefined &&
                candidate !== null &&
                !('renewalRequired' in candidate) &&
                candidate.target.groupInfoEpoch < (snapshot.recoveryEpochFloor ?? 0)
              )
                throw new RecoveryTargetBehindError('Manual recovery capture is target-behind')
              return candidate
            },
            async restoreRecovery(candidate, requestKey) {
              const control = await params.control.load()
              const saved = control.rejoin
              if (captured.manualRecovery !== undefined) {
                await captured.manualRecovery.check()
                assertNotTerminal(access)
                const snapshot = decodeCapturedRecoveryCandidate(candidate, requestKey)
                if (snapshot.target.groupInfoEpoch < (control.recoveryEpochFloor ?? 0))
                  throw new RecoveryTargetBehindError('Manual recovery capture is target-behind')
              }
              const attempt = control.forkRecoveryAttempt
              if (
                attempt != null ||
                (saved !== null && 'format' in saved && saved.forkRecovery !== undefined)
              ) {
                assertNotTerminal(access)
                const snapshot = decodeCapturedRecoveryCandidate(candidate, requestKey)
                if (
                  attempt == null ||
                  !(await params.checkForkRecoveryCapture?.({
                    attempt,
                    reply: {
                      sealed: snapshot.attestedReply,
                      requestID: snapshot.requestID,
                      requestKey,
                      epochFloor: control.recoveryEpochFloor,
                    },
                  }))
                )
                  throw new RecoveryTargetBehindError('Fork recovery capture is target-behind')
              }
              return await restoreRecoveryCandidate({
                source: await captured.readRecoverySource(),
                candidate,
                requestKey,
                environment: capturedEnvironment,
              })
            },
            async reconcileCapture(record, reply) {
              try {
                const control = await params.control.load()
                if (captured.manualRecovery === undefined && controlSafetyHeld(control) !== null)
                  return { kind: 'held' }
                await captured.manualRecovery?.check()
                const intent = control.forkRecoveryAttempt
                const superseded =
                  record.forkRecovery === undefined &&
                  intent != null &&
                  control.settledRejoins.some(
                    (row) => row.id === record.id && row.kind === 'superseded-branch',
                  ) &&
                  (await params.checkForkRecoveryCapture?.({ attempt: intent, reply }))

                if (
                  record.forkRecovery !== undefined &&
                  !(await params.checkForkRecoveryCapture?.({
                    attempt: {
                      id: record.id,
                      source: record.source.key,
                      forkRecovery: record.forkRecovery,
                    },
                    reply,
                  }))
                )
                  return { kind: 'retry', reason: 'target-behind' }
                if (
                  record.forkRecovery !== undefined &&
                  params.settleForkRecoveryCapture !== undefined
                )
                  return await params.settleForkRecoveryCapture({ record, reply })
                const reconcile =
                  sourceScope === undefined
                    ? reconcileRecoveryCapture
                    : reconcileRecoveryCaptureInScope
                return await reconcile({
                  source: await captured.readRecoverySource(),
                  target: captured.target,
                  record,
                  ...(superseded && intent != null
                    ? { forkAuthorisation: intent.forkRecovery }
                    : {}),
                  reply,
                  environment: capturedEnvironment,
                })
              } catch (error) {
                if (
                  error instanceof GroupUnavailableError &&
                  error.reason === 'recovery-unavailable'
                )
                  return { kind: 'held' }
                if (
                  error instanceof StorageOutcomeUnknownError ||
                  (error instanceof GroupUnavailableError && error.reason === 'restore-pending')
                )
                  return { kind: 'retry' }
                throw error
              }
            },
            sealGroupInfo: (request, captureHead) => port.sealGroupInfo(request, captureHead),
          },
    async signRecoveryConfirmation(binding: RecoveryConfirmationBinding) {
      const groupID = (await params.readRecoverySource()).key.groupID
      if (binding.groupID !== groupID) throw new Error('Confirmation group mismatch')
      assertNotTerminal(access)
      return new TextEncoder().encode(
        stringifyToken(
          await identity.signToken({
            payload: { ...binding, type: 'kumiai/recovery-confirmation/v1' },
            embedLongForm: true,
          }),
        ),
      )
    },
    async verifyRecoveryConfirmation(binding, signature, requesterDID) {
      try {
        const token = await verifyToken<RecoveryConfirmationBinding & { type: string }>({
          token: new TextDecoder().decode(signature),
          crypto: publicCrypto,
        })
        if (!isVerifiedToken(token)) return false
        const value = token.payload
        return (
          value.type === 'kumiai/recovery-confirmation/v1' &&
          normalizeDID(value.iss) === normalizeDID(requesterDID) &&
          value.groupID === binding.groupID &&
          value.requestID === binding.requestID &&
          value.position === binding.position &&
          value.commitDigest === binding.commitDigest &&
          value.groupID === publicGroupID
        )
      } catch {
        return false
      }
    },
    async verifyRecoveryRequest(request: Uint8Array) {
      try {
        const verified = await verifyRecoveryRequest({
          token: new TextDecoder().decode(request),
          crypto: publicCrypto,
        })
        const groupID = publicGroupID
        return verified.groupID === groupID
          ? {
              groupID: verified.groupID,
              requestID: verified.requestID,
              requesterDID: verified.requesterDID,
            }
          : null
      } catch {
        return null
      }
    },
    async confirmationKey({ position, commitDigest }) {
      return await access.read(async (group) => ({
        epoch: Number(group.epoch),
        key: await confirmationKey({ group, position, commitDigest }),
      }))
    },
    async sealRecoveryVerdict({ request, verdict }) {
      return await access.read((group) =>
        sealRecoveryVerdict({
          group,
          identity,
          request: new TextDecoder().decode(request),
          verdict,
        }),
      )
    },
    async openRecoveryVerdict({
      sealed,
      requestID,
      requestKey,
    }: GroupMLSOpenRecoveryVerdictParams): Promise<OpenedRecoveryVerdict | null> {
      if (params.recoveryAdoption !== undefined) {
        const { trust } = await params.recoveryAdoption.readRecoverySource()
        assertNotTerminal(access)
        return await openRecoveryVerdictFromTrust({
          trust,
          sealed,
          requestID,
          requestKey,
          options: params.recoveryAdoption.environment.options,
        })
      }
      try {
        return await access.read((group) =>
          openRecoveryVerdict({ group, sealed, requestID, ephemeralPrivateKey: requestKey }),
        )
      } catch {
        return null
      }
    },
    async prepareRecovery(): Promise<'ready' | 'renewal-required'> {
      return await access.read((group) => recovery.prepare(group))
    },
    readRecoverySource: () => params.readRecoverySource(),
    async readEpoch(): Promise<number> {
      return await access.read((group) => Number(group.epoch))
    },
    sendAdmission: () => access.admission(),
    ownCommitDigest,
    ...(params.onSafetyChanged === undefined ? {} : { onSafetyChanged: params.onSafetyChanged }),
    ...(params.onSafetyHold === undefined ? {} : { onSafetyHold: params.onSafetyHold }),
    async rosterEntries(): Promise<Array<RosterEntry>> {
      return await access.read((group) =>
        group.listMembers().map((member) => ({
          did: member.id,
          leafIndex: member.leafIndex,
          longForm: member.longForm,
          ...(member.admission != null && { admission: member.admission }),
        })),
      )
    },

    async readCommitHeader(commit: Uint8Array): Promise<CommitHeader | null> {
      const header = await access.read(async (group) => {
        const header = await group.readCommitHeader(commit)
        if (header?.external !== true && header?.committerDID !== undefined) {
          const leafIndex = group.findMemberLeafIndex(header.committerDID)
          // Sender data authenticates only a ciphertext sample, not the commit content.
          if (leafIndex === undefined || !(await group.verifyCommitSignature(commit, leafIndex)))
            return { epoch: header.epoch }
        }
        return header
      })
      if (header == null) return null
      return {
        epoch: Number(header.epoch),
        ...(header.committerDID != null && { committerDID: header.committerDID }),
        ...(header.external === true && { external: true }),
      }
    },

    validateRecoveryCommit(commit) {
      return access.read((group) => validateRecoveryCommit(group, commit, identity.id))
    },

    processCommit(input) {
      const { commit, context, admission } = input
      return processOwnedCommit({
        access,
        admission: admission ?? admissionOf(input),
        identity,
        entrySlot,
        control: params.control,
        commit,
        context,
        deferNotifications,
        entryLabel,
        sourceScope,
      })
    },

    releaseRecoveryRequest: (requestKey) => {
      requestKey.fill(0)
    },
    async createRecoveryRequest({
      requestID,
      deadlineMs,
      comparisonEpoch,
    }: GroupMLSCreateRecoveryRequestParams) {
      if (params.recoveryAdoption !== undefined) {
        const { trust } = await params.recoveryAdoption.readRecoverySource()
        assertNotTerminal(access)
        return await createRecoveryRequestFromTrust({
          trust,
          identity,
          options: params.recoveryAdoption.environment.options,
          requestID,
          deadlineMs,
          comparisonEpoch,
        })
      }
      const { request, ephemeralPrivateKey } = await access.read((group) =>
        createRecoveryRequest({
          group,
          identity,
          requestID,
          comparisonEpoch,
        }),
      )
      return { request: utf8.encode(request), requestKey: ephemeralPrivateKey }
    },

    async sealGroupInfo(
      request: Uint8Array,
      captureHead?: LogPosition | null,
    ): Promise<Uint8Array> {
      if (captureHead !== undefined) {
        const verifiedRequest = await access.read((group) =>
          verifyRecoveryRequest({
            token: new TextDecoder().decode(request),
            crypto: group.crypto,
          }),
        )
        const snapshot = await access.readControl(async (scope) => {
          const control = await scope.loadControl(params.control)
          const safety = controlSafetyHeld(control)
          if (safety !== null) throw new GroupSafetyHeldError(safety)
          if (isHardControlHold(control.controlHold)) throw new Error('Recovery responder is held')
          const { handle, source } = scope
          if (
            source.identity === null ||
            (control.cursor?.position ?? null) !== captureHead ||
            (control.cursor !== null && control.cursor.epoch !== source.identity.epoch) ||
            control.cursor?.stranded === true ||
            control.cursor?.incomplete === true ||
            control.strand !== null
          )
            throw new Error('Capture head does not match a complete committed cursor')
          return {
            lineage:
              verifiedRequest.comparisonEpoch === undefined ||
              params.readInstalledRecoveryLineage === undefined
                ? undefined
                : await params.readInstalledRecoveryLineage({
                    comparisonEpoch: verifiedRequest.comparisonEpoch,
                    throughEpoch: Number(handle.epoch),
                  }),
            state: encodeClientState(handle.state),
            credential: { ...handle.credential },
            ledgerEntries: handle.ledgerTokens,
            cipherSuite: handle.context.cipherSuite,
          }
        })
        const state = decodeClientState(snapshot.state)
        if (state == null) throw new Error('Invalid captured state')
        assertNotTerminal(access)
        const group = recoveryHandle(
          restrictCommitAuthoring(
            await restoreGroup({
              state,
              credential: snapshot.credential,
              ledgerEntries: snapshot.ledgerEntries,
              options: {
                ciphersuiteName: Object.keys(ciphersuites).find(
                  (name) =>
                    ciphersuites[name as keyof typeof ciphersuites] === snapshot.cipherSuite.id,
                ),
                cryptoProvider: { getCiphersuiteImpl: async () => snapshot.cipherSuite },
              },
            }),
          ),
        )
        assertNotTerminal(access)
        return await sealCapturedGroupInfo({
          group,
          identity,
          request: new TextDecoder().decode(request),
          captureHead,
          lineage: snapshot.lineage,
        })
      }
      // Throws for a request this member refuses — a removed requester holds no leaf in
      // this member's tree — and the peer stays silent. Roster-intrinsic, not a check here.
      return await access.read((group) =>
        sealGroupInfo({
          group,
          identity,
          request: new TextDecoder().decode(request),
        }),
      )
    },

    async applyRecovery({
      sealed,
      requestID,
      requestKey,
    }: GroupMLSApplyRecoveryParams): Promise<AppliedRecovery> {
      let reply: RecoveryGroupInfo
      try {
        reply = await access.read((group) =>
          openRecoveryGroupInfo({
            group,
            sealed,
            requestID,
            ephemeralPrivateKey: requestKey,
          }),
        )
      } catch {
        // Bytes this peer cannot open OR cannot trust: a forged reply that merely decrypts
        // fails the membership attestation, and both are `null`.
        return null
      }
      const candidate = await access.read(async (group) => {
        const rejoined = await recovery.join(group, reply)
        if (rejoined == null || 'renewalRequired' in rejoined) return rejoined
        return {
          ...rejoined,
          knownRegistry: rejoined.group.registry,
        }
      })
      if (candidate == null || 'renewalRequired' in candidate) return candidate
      const rejoined = candidate
      if (
        rejoined.group.anchor.controller != null &&
        !(await recoverySignerEligible({
          group: rejoined.group,
          registry: rejoined.knownRegistry,
          signer: reply.signer,
        }))
      )
        return null
      return makeCandidate(
        {
          group: rejoined.group,
          sourceTree: rejoined.sourceTree,
          groupInfo: reply.groupInfo,
          knownRegistry: rejoined.knownRegistry,
          replyLedger: reply.ledger,
          signer: reply.signer,
          commit: rejoined.commitMessage,
          epoch: Number(rejoined.group.epoch),
        },
        requestID,
        requestKey,
      )
    },

    async restoreRecovery(bytes, requestKey) {
      assertNotTerminal(access)
      const snapshot = decodeRecoveryCandidate(bytes, requestKey)
      const group = await access.read(async (current) => {
        const restored = recoveryHandle(
          restrictCommitAuthoring(
            await restoreGroup({
              state: snapshot.state,
              credential: current.credential,
              ledgerEntries: current.anchor.controller == null ? [] : snapshot.replyLedger,
              options: {
                ciphersuiteName: Object.keys(ciphersuites).find(
                  (name) =>
                    ciphersuites[name as keyof typeof ciphersuites] ===
                    current.context.cipherSuite.id,
                ),
                cryptoProvider: params.recoveryAdoption?.environment.options.cryptoProvider,
                keyRetention: current.context.clientConfig?.keyRetentionConfig,
                commitPolicy: current.commitPolicy,
                resolveLedgerEntries: current.resolveLedgerEntries,
                onLedgerEntries: current.onLedgerEntries,
              },
            }),
          ),
        )
        if (
          restored.groupID !== current.groupID ||
          !sameBytes(encodeGroupAnchor(restored.anchor), encodeGroupAnchor(current.anchor)) ||
          normalizeDID(
            restored
              .listMembers()
              .find((member) => member.leafIndex === restored.state.privatePath.leafIndex)?.id ??
              '',
          ) !== normalizeDID(identity.id)
        )
          throw new Error('Recovery candidate does not belong to this member and group')
        return restored
      })
      const candidate = makeCandidate(
        { ...snapshot, group },
        snapshot.requestID,
        requestKey,
        snapshot.boundCommit,
      )
      if (snapshot.boundCommit?.tag != null) {
        await candidate.confirmationKey({
          position: snapshot.boundCommit.position,
          commitDigest: snapshot.boundCommit.commitDigest,
        })
      }
      return candidate
    },

    async isLedgerComplete(): Promise<boolean> {
      return await access.read((group) => group.isLedgerComplete())
    },

    async getLedger(): Promise<Array<string>> {
      return await access.read((group) => group.getLedger())
    },

    async sealLedger(request: Uint8Array): Promise<Uint8Array> {
      return await access.read((group) =>
        sealLedger({ group, request: new TextDecoder().decode(request) }),
      )
    },

    async openSealedLedger({
      sealed,
      requestID,
      requestKey,
    }: GroupMLSOpenSealedLedgerParams): Promise<Array<string> | null> {
      try {
        // The key is NOT consumed: every responder answers, and the requester must open the
        // next reply after dropping one.
        return await access.read((group) =>
          openSealedLedger({
            group,
            sealed,
            requestID,
            ephemeralPrivateKey: requestKey,
          }),
        )
      } catch {
        return null
      }
    },

    async bootstrapLedger(tokens: Array<string>): Promise<void> {
      // Throws for a list whose recomputed head does not match the authenticated one — a
      // lying responder can withhold, never rewrite.
      await access.mutate(async (group, persist) => {
        let persisted = false
        try {
          await group.bootstrapLedger({
            tokens,
            persist: async (current, ctx) => {
              await persist(current, ctx)
              persisted = true
            },
          })
        } catch (error) {
          // A host callback after the write: the stored ledger is complete, so the adapter must
          // still publish this handle.
          if (!persisted) throw error
        }
      })
    },

    async exportRecoverySecret(): Promise<Uint8Array> {
      // Epoch-INDEPENDENT by construction: the genesis anchor never changes, so a peer
      // stranded at any epoch derives the same rendezvous. See the class doc — this is not
      // a confidential value.
      const secret =
        params.recoveryAdoption === undefined
          ? await access.read(params.recoverySecret ?? deriveRecoverySecret)
          : await (
              params.recoverySecretFromTrust ??
              ((trust) =>
                deriveRecoverySecretFromTrust(trust, params.recoveryAdoption?.environment.options))
            )((await params.recoveryAdoption.readRecoverySource()).trust)
      if (!(secret instanceof Uint8Array) || secret.length < MIN_RECOVERY_SECRET_BYTES) {
        throw new Error(
          `recoverySecret: expected at least ${MIN_RECOVERY_SECRET_BYTES} bytes from the host`,
        )
      }
      return secret
    },
  }
  const commands = controlCommands(access)
  if (commands !== undefined) {
    port.processCommit = ({ commit, context, admission }) =>
      commands.execute(
        'control.processCommit',
        {
          commit: copyBytes(commit),
          context: {
            ...context,
            sealedEntries:
              context.sealedEntries === undefined ? undefined : copyBytes(context.sealedEntries),
          },
        },
        {
          admission,
          now: Date.now(),
          entrySlot,
          entryLabel: registryControlEntryLabels.get(
            registryControlBatch(access)?.entryLabelKey ?? access,
          ),
        },
      )
    port.readCommitHeader = (...args) => commands.execute('control.header', args)
    port.validateRecoveryCommit = (...args) =>
      commands.execute('control.validateRecoveryCommit', args)
    port.sealLedger = (...args) => commands.execute('ledger.seal', args)
    port.openSealedLedger = (...args) => commands.execute('ledger.open', args)
    port.bootstrapLedger = (...args) => commands.execute('ledger.bootstrap', args)
  }
  groupHandleAccess.set(port, access)
  bindMLSControlBatch(port, params, access)
  return propagateDurableClock(port, [access, params.control])
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

export function bindMLSControlBatch(
  port: GroupMLS,
  params: Omit<GroupMLSParams, 'access'>,
  access: HandleAccess | UnmanagedControlHandleAccess,
): void {
  const { identity } = params
  const batch = registryControlBatch(access)
  if (batch !== undefined)
    bindControlBatch(port, {
      key: batch.key,
      run: (input) => {
        const { admission, ...data } = input
        const configuredAdmission = admission ?? admissionOf(input)
        let notifications: Array<() => void> = []
        const request = {
          ...data,
          prepare: async (local: Parameters<Parameters<typeof batch.run>[0]['prepare']>[0]) => {
            const preparedNotifications: Array<() => void> = []
            notifications = preparedNotifications
            const source = await local.access.readControl(async (scope) => scope.source)
            const snapshot = await local.control.load()
            const anchor = await local.anchor.load()
            const entryLabel = registryControlEntryLabels.get(batch.entryLabelKey)
            const isolated = createGroupMLSBase(
              {
                ...params,
                access: local.access,
                control: local.control,
                readRecoverySource: async () => source,
                recoveryAdoption: undefined,
              },
              (notify) => preparedNotifications.push(notify),
              entryLabel,
              local.sourceScope,
            )
            const crypto = createGroupCryptoBase({ access: local.access, entryLabel })
            const restoreCandidate = controlCandidateRestore(local.access)
            const adoption = createControlAdoptionPort({
              access: local.access,
              control: local.control,
              restoreCandidate,
            })
            const validation = createControlValidationPort({
              assertNotTerminal: () => assertNotTerminal(access),
              identity,
              options: params.recoveryAdoption?.environment.options ?? {},
              entryLabel,
              restoreCandidate,
              restoreSource: controlSourceRestore(local.access),
            })
            const scoped = scopedControlPrepare({
              admission: local.execution.admission,
              sourceScope: local.sourceScope,
              source,
              snapshot,
              anchor,
              control: local.control,
              anchorStore: local.anchor,
              isolated,
              crypto,
              adoption,
              validation,
              validations: new Map(),
              writes: [],
            })
            try {
              const result = await input.prepare(scoped.scope)
              await scoped.drain()
              return result
            } finally {
              scoped.release()
            }
          },
        }
        if (configuredAdmission !== undefined) setAdmission(request, configuredAdmission)
        const attempt = runRemovalBatch({
          batch,
          admission: configuredAdmission,
          run(execution) {
            setAdmissionExecution(request, execution)
            return batch.run(request)
          },
        })
        return attempt.then((proven) => {
          for (const notify of notifications) {
            try {
              notify()
            } catch {
              // Host failure cannot undo a proven adoption or invite replay.
            }
          }
          return proven
        })
      },
    })
}
