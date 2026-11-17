import { isVerifiedToken, normalizeDID, verifyToken } from '@kokuin/token'
import {
  decodeClientState,
  decodeGroupAnchor,
  denyApplicationSend,
  ownCommitDigest,
  publicMembershipFacts,
  restoreGroup,
  restrictCommitAuthoring,
  sealRosterAbsenceReply,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import type { AdmissionContext } from '@kumiai/rpc'
import {
  type AdoptionWriteFactory,
  bindDurableClock,
  type ControlStore,
  controlSafetyHeld,
  type GroupMLS,
  isHardControlHold,
  type LogPosition,
  PeerRemovedError,
  RETAINED_EPOCHS_DEFAULT,
  RecoveryTargetBehindError,
  type ResyncProof,
  type SendAdmission,
} from '@kumiai/rpc'

import type { HandleAccess, UnmanagedControlHandleAccess } from './access.js'
import { provenCheckpointFacts } from './checkpoint-store.js'
import { registerRegistryControlEntryLabel, registryControlEntryLabels } from './crypto.js'
import { groupDurableVersion } from './durable-clock.js'
import type { AccountedGroupObservation, EntryReads } from './entry-capability.js'
import { manualRecoveryAttempt, readManualRecoveryControlInReads } from './manual-recovery.js'
import { copyStoredValue, sameStoredValue } from './memory-incarnation-stores.js'
import {
  bindMLSControlBatch,
  createOwnedRecoveryMLS,
  type GroupMLSParams,
  groupHandleAccess,
  type RecoveryRouting,
  registryRosterSealers,
} from './mls.js'
import { DisplacedGroupHandleError, GroupUnavailableError } from './persistence-errors.js'
import type { GroupKey, GroupTransaction } from './persistence-types.js'
import {
  reconcileRecoveryCapture,
  reconcileRecoveryCaptureInScope,
  recoveryBindingMemory,
  restoreRecoveryCandidate,
} from './recovery.js'
import {
  recoveryRecordKey,
  recoveryRequestKey,
  releaseRecoveryRequest,
} from './recovery-request-keys.js'
import { setAdmission, transferAdmission } from './registry/admission-configuration.js'
import { bindRegistryControlBatch, registryControlBatch } from './registry/control-batch.js'
import { committedNext } from './registry/live-send.js'
import {
  checkForkRecoveryCaptureInReads,
  executeBoundRecoveryEntry,
  registryRecoveryCoordinator,
} from './registry/recovery-coordinator.js'
import { accountedRuntime } from './registry/runtime-facts.js'
import { registrySafety } from './registry/safety.js'
import { readRecoverySource, recoverySourceIdentity } from './registry/source.js'
import { SourceProjectionUnavailableError } from './registry/source-command-runtime.js'
import {
  bindControlCommands,
  type ControlAdapter,
  controlCommands,
  copyControlInput,
} from './registry/source-control-commands.js'
import type { SourceCryptoScope } from './registry/source-crypto-commands.js'
import {
  admitOwnedSource,
  assertCryptoBinding,
  registrySourceExecutor,
} from './registry/source-executor.js'
import type { SourceBinding } from './registry/source-executor-types.js'
import {
  configureRecoveryRequest,
  ownedRecoveryScope,
  RecoveryBindingRenewal,
  type RecoveryCommands,
  type RecoveryRenewal,
  registerRecoveryCommands,
  scopedRecoveryEnvironment,
} from './registry/source-recovery-commands.js'
import { recoveryCandidateStaged } from './registry/switch.js'
import { toRegistrySwitchWrite } from './registry/switch-write.js'
import type {
  GroupHandleRegistry,
  ManagedRecoveryCandidate,
  RegistryHandleAccess,
  RegistryRecoverySource,
} from './registry/types.js'
import type { RecoveryEnvironment } from './registry/validation.js'
import { registryOptions, validateRegistryHandle } from './registry/validation.js'
import { clearGroupCondition } from './safety-conditions.js'

export type RegistryGroupMLSParams = Omit<
  GroupMLSParams,
  | 'recoverySecret'
  | 'recoverySecretFromTrust'
  | 'access'
  | 'control'
  | 'readRecoverySource'
  | 'recoveryAdoption'
  | 'onSafetyHold'
  | 'onSafetyChanged'
  | 'authoriseForkRecovery'
  | 'readInstalledRecoveryLineage'
  | 'checkForkRecoveryCapture'
  | 'settleForkRecoveryCapture'
> & {
  registry: GroupHandleRegistry
  key: GroupKey
  recovery: RecoveryEnvironment
  target: RecoveryRouting
  manualRecovery?: { authorisationID: string; source: GroupKey }
}

export async function createRegistryGroupMLS(params: RegistryGroupMLSParams): Promise<GroupMLS> {
  if ('recoverySecret' in params || 'recoverySecretFromTrust' in params)
    throw new TypeError('Managed recovery uses the library trust derivation')
  const capability = registrySafety<GroupTransaction>(params.registry)
  if (capability === null) throw new TypeError('Registry GroupMLS requires a registered registry')
  const manualRecovery =
    params.manualRecovery === undefined
      ? undefined
      : {
          authorisationID: params.manualRecovery.authorisationID,
          source: { ...params.manualRecovery.source },
        }
  const key = { ...params.key }
  if (
    !key.groupID ||
    !Number.isSafeInteger(key.incarnation) ||
    key.incarnation < 1 ||
    !params.target.targetID ||
    !params.target.topicID ||
    normalizeDID(params.identity.id) !== normalizeDID(params.recovery.identity.id)
  )
    throw new TypeError('Invalid registry GroupMLS parameters')
  const publicCrypto = params.recovery.options.crypto
  const { registry } = params
  const sourceExecutor = registrySourceExecutor(registry)
  registerRegistryControlEntryLabel(sourceExecutor.executor, params.entryLabel)
  await registry.start()
  await capability.settleAppPublications(key.groupID)
  const target = { ...params.target }
  function assertKey(source: { key: GroupKey }): void {
    if (source.key.groupID !== key.groupID || source.key.incarnation !== key.incarnation)
      throw new DisplacedGroupHandleError('Registry GroupMLS belongs to another incarnation')
  }
  async function checkManual(reads: EntryReads): Promise<void> {
    if (manualRecovery === undefined) return
    const { authorisationID, source } = manualRecovery
    const manual = manualRecoveryAttempt(await reads.checkpoints(), key, authorisationID)
    if (
      !sameStoredValue(source, key) ||
      manual.stage !== 'authorised' ||
      manual.pauseReason !== null ||
      manual.choice.mode !== 'resync' ||
      manual.choice.targetID !== target.targetID ||
      manual.choice.commitTopicID !== target.topicID ||
      (await reads.lifetime())?.activeIncarnation !== key.incarnation
    )
      throw new DisplacedGroupHandleError('Manual recovery authority moved')
  }
  async function readSource(reads: EntryReads): Promise<RegistryRecoverySource> {
    await checkManual(reads)
    const source = await readRecoverySource(reads, key.groupID)
    assertKey(source)
    if (normalizeDID(source.trust.credential.id) !== normalizeDID(params.identity.id))
      throw new GroupUnavailableError({ reason: 'invalid' })
    return source
  }
  const sourceEntry = capability.entry
  let recoveryBinding: SourceBinding | undefined
  let sourceBinding: SourceBinding | undefined
  let admission: SendAdmission
  let baseAdmission: SendAdmission
  let storedNext = 0
  let readableSource = false
  let initialised = false
  let pendingObservation: AccountedGroupObservation | undefined
  function recompute(): SendAdmission {
    const next = baseAdmission
    const effective: SendAdmission =
      next.admissible && (registry.effectiveNext(key) ?? storedNext) >= 500
        ? { epoch: next.epoch, admissible: false, reason: 'rotation-required' }
        : next
    const reason = capability?.held(key)
    admission = reason == null ? { ...effective } : { epoch: next.epoch, admissible: false, reason }
    return { ...admission }
  }
  function cache(next: SendAdmission): void {
    if (!baseAdmission.admissible && baseAdmission.reason === 'terminal') return
    baseAdmission = { ...next }
    recompute()
  }
  const projections = new WeakMap<
    AccountedGroupObservation,
    {
      observation: AccountedGroupObservation
      projected: Awaited<ReturnType<typeof accountedRuntime>>
    }
  >()
  async function prepareObservation(observation: AccountedGroupObservation): Promise<void> {
    if (observation.stateStatus === 'unobserved') return
    const owned = copyStoredValue(observation)
    projections.set(observation, {
      observation: owned,
      projected: await accountedRuntime({
        observation: owned,
        groupID: key.groupID,
        ownerDID: params.identity.id,
        previous: null,
        crypto: publicCrypto,
      }),
    })
  }
  function observe(observation: AccountedGroupObservation): void {
    if (observation.stateStatus === 'unobserved') return
    if (!initialised) {
      pendingObservation = observation
      return
    }
    const prepared = projections.get(observation)
    const projected =
      prepared !== undefined && sameStoredValue(prepared.observation, observation)
        ? prepared.projected
        : null
    projections.delete(observation)
    if (projected?.snapshot.incarnation === key.incarnation) cache(projected.baseAdmission)
    else {
      const terminal =
        (!admission.admissible && admission.reason === 'terminal') ||
        (observation.activeKey?.incarnation === key.incarnation && observation.terminal === true)
      cache({
        epoch: admission.epoch,
        admissible: false,
        reason: terminal ? 'terminal' : 'stranded',
      })
    }
  }
  // Subscribe before the read so a committed change cannot fall between snapshot and subscription.
  const unsubscribeAdmission = capability.onAdmissionChanged(key, (committed) => {
    storedNext = committed
    if (initialised) recompute()
  })
  const unsubscribeEntry = capability.entry.observe(
    key.groupID,
    observe,
    undefined,
    prepareObservation,
  )
  try {
    baseAdmission = await capability.entry.read(key.groupID, async (reads) => {
      const source = await readSource(reads)
      if ((await reads.metadata(key.incarnation))?.terminal)
        return {
          epoch: source.trust.installed.epoch,
          admissible: false,
          reason: 'terminal',
        } as const
      recoveryBinding = await admitOwnedSource(sourceExecutor.executor, key, reads)
      const control = await reads.control(key.incarnation)
      const epoch = source.trust.installed.epoch
      capability.observeHold(key, control)
      const anchor = decodeGroupAnchor(source.trust.genesisAnchor)
      if (anchor === null) throw new GroupUnavailableError({ reason: 'invalid' })
      const facts = await publicMembershipFacts({
        tree: source.trust.signerTree,
        anchor,
        registry: source.trust.registry,
        ownerDID: params.identity.id,
        crypto: publicCrypto,
      })
      if (!facts.ownPresent) return { epoch, admissible: false, reason: 'terminal' } as const
      const status = await reads.diagnoseState(key.incarnation)
      const state =
        status === 'readable' || status === 'null' ? await reads.state(key.incarnation) : null
      if (state !== null && !state.deleted && state.state !== null)
        storedNext = committedNext({ ...state, state: state.state })
      if (state !== null && !state.deleted && state.terminal)
        return { epoch, admissible: false, reason: 'terminal' } as const
      // Private state loss strands ordinary sends, while retained trust still permits recovery.
      if (status !== 'readable') return { epoch, admissible: false, reason: 'stranded' } as const
      sourceBinding = await admitOwnedSource(sourceExecutor.executor, key, reads)
      readableSource = true
      if (control.strand !== null) return { epoch, admissible: false, reason: 'stranded' } as const
      if (facts.lapsed) return { epoch, admissible: false, reason: 'lapsed' } as const
      return { epoch, admissible: true } as const
    })
  } catch (error) {
    unsubscribeEntry()
    unsubscribeAdmission()
    throw error
  }
  recompute()
  initialised = true
  if (pendingObservation !== undefined) observe(pendingObservation)
  let opening: Promise<RegistryHandleAccess> | undefined
  const unsubscribeSafety = capability.onSafetyChanged(key, () => {
    recompute()
  })
  let unsubscribeRuntime: (() => void) | undefined
  capability.onRetire(key, async () => {
    unsubscribeSafety()
    unsubscribeEntry()
    unsubscribeRuntime?.()
    unsubscribeAdmission()
    cache({ epoch: admission.epoch, admissible: false, reason: 'stranded' })
  })
  async function assertSource(): Promise<void> {
    sourceEntry.assertRoot()
    if (sourceBinding === undefined) throw new GroupUnavailableError({ reason: 'state-unreadable' })
    try {
      assertCryptoBinding(sourceExecutor.executor, sourceBinding)
    } catch (error) {
      if (!(error instanceof SourceProjectionUnavailableError)) throw error
      const current = await sourceExecutor.control.admit(key, 'source')
      if (!sameStoredValue(current, sourceBinding))
        throw new DisplacedGroupHandleError('Registry GroupMLS source is superseded', {
          cause: error,
        })
    }
  }
  async function access(): Promise<RegistryHandleAccess> {
    await assertSource()
    if (opening === undefined) {
      opening = (async () => {
        const value = await registry.access(key.groupID)
        assertKey(value)
        await assertSource()
        recompute()
        unsubscribeRuntime = value.runtime.onEpochChanged((snapshot) => {
          if (snapshot === null)
            cache({ epoch: admission.epoch, admissible: false, reason: 'stranded' })
          else recompute()
        })
        return value
      })().catch((error: unknown) => {
        opening = undefined
        cache({
          epoch: admission.epoch,
          admissible: false,
          reason: baseAdmission.admissible ? 'stranded' : baseAdmission.reason,
        })
        throw error
      })
    }
    return await opening
  }
  function refreshAdmission(value: HandleAccess): void {
    try {
      value.admission()
      recompute()
    } catch (error) {
      if (!(error instanceof DisplacedGroupHandleError)) throw error
      // Invalidation already removed the runtime snapshot. Preserve the operation's storage error.
      cache({ epoch: admission.epoch, admissible: false, reason: 'stranded' })
    }
  }
  const lazy: HandleAccess = {
    keyRetention:
      registryOptions(params.recovery.options).keyRetention?.retainKeysForEpochs ??
      RETAINED_EPOCHS_DEFAULT,
    epoch: () => admission.epoch,
    admission: recompute,
    async read() {
      const value = await access()
      try {
        return await value.read()
      } finally {
        refreshAdmission(value)
      }
    },
    async readControl() {
      const value = await access()
      try {
        return await value.readControl()
      } finally {
        refreshAdmission(value)
      }
    },
  }
  let openedCommands: ControlAdapter | undefined
  bindControlCommands(lazy, {
    releaseBuild: (id) => openedCommands?.releaseBuild(id),
    async execute(command, input, configuration) {
      capability.entry.assertRoot()
      const admittedInput = copyControlInput(command, input)
      const selectedAccess = await access()
      const commands = controlCommands(selectedAccess)
      if (commands === undefined) throw new TypeError('Missing registry control commands')
      openedCommands = commands
      return commands.execute(
        command,
        admittedInput,
        command === 'control.processCommit'
          ? {
              ...configuration,
              now: configuration?.now ?? Date.now(),
              entryLabel: registryControlEntryLabels.get(sourceExecutor.executor),
            }
          : configuration,
      )
    },
  })
  const ordinaryControl: ControlStore = {
    key: { ...key },
    load: () =>
      capability.entry.read(key.groupID, async (reads) => {
        await readSource(reads)
        return await reads.control(key.incarnation)
      }),
    lastMutation: () =>
      capability.entry.read(key.groupID, async (reads) => {
        await readSource(reads)
        return await reads.controlMutation(key.incarnation)
      }),
    apply: (changes, mutationID) =>
      capability.entry.run(
        { groupID: key.groupID, mutationID },
        async (reads) => {
          await readSource(reads)
          return { expected: await reads.lifetime(), value: null }
        },
        async (stores) => {
          await stores.incarnation(key.incarnation).control.apply(changes, mutationID)
        },
      ),
  }
  if (readableSource && manualRecovery === undefined) {
    const batch: NonNullable<ReturnType<typeof registryControlBatch>> = {
      key: { ...key },
      entryLabelKey: sourceExecutor.executor,
      registry,
      async run(input) {
        const selected = registryControlBatch(await access())
        if (selected === undefined) throw new TypeError('Missing registry control batch')
        const request = { ...input, binding: sourceBinding }
        transferAdmission(input, request)
        return await selected.run(request)
      },
    }
    bindRegistryControlBatch(lazy, batch)
  }
  const control =
    manualRecovery === undefined
      ? ordinaryControl
      : registryRecoveryCoordinator(registry)
          .manualStore(key)
          .manualRecoveryControl(manualRecovery.authorisationID)
  async function sealRosterInReads(
    reads: EntryReads,
    request: Uint8Array,
    captureHead: string | null,
    environment: RecoveryEnvironment,
  ) {
    if (sourceBinding === undefined) return null
    assertCryptoBinding(sourceExecutor.executor, sourceBinding)
    const source = await readSource(reads)
    const control = await reads.control(key.incarnation)
    if (
      controlSafetyHeld(control) !== null ||
      isHardControlHold(control.controlHold) ||
      capability?.held(key) !== null
    )
      return null
    if (
      source.identity === null ||
      (control.cursor?.position ?? null) !== captureHead ||
      (control.cursor !== null && control.cursor.epoch !== source.identity.epoch) ||
      control.cursor?.stranded === true ||
      control.cursor?.incomplete === true ||
      control.strand !== null
    )
      return null
    const record = await reads.state(key.incarnation)
    if (record === null || record.deleted || record.state === null) return null
    const state = decodeClientState(record.state)
    if (state == null) return null
    const records = await reads.checkpoints()
    const facts = provenCheckpointFacts(records, key.groupID).sort((a, b) => a.epoch - b.epoch)
    const lineage = facts
      .filter((fact) => fact.key.incarnation === key.incarnation)
      .flatMap((fact) =>
        records.flatMap((row) =>
          row.kind === 'publication' && row.factID === fact.id && row.frame !== null
            ? [row.frame.slice()]
            : [],
        ),
      )
    const group = denyApplicationSend(
      restrictCommitAuthoring(
        await restoreGroup({
          state,
          credential: record.credential,
          ledgerEntries: record.ledger,
          options: environment.options,
        }),
      ),
    )
    return await sealRosterAbsenceReply({
      group,
      identity: environment.identity,
      request: new TextDecoder().decode(request),
      captureHead,
      retainedRosterFacts: facts.flatMap((row) => (row.kind === 'fact' ? [row.canonical] : [])),
      lineage,
    })
  }
  registryRosterSealers.set(lazy, (request, head) =>
    capability.entry.read(key.groupID, (reads) =>
      sealRosterInReads(reads, request, head, {
        ...params.recovery,
        options: registryOptions(params.recovery.options),
      }),
    ),
  )
  const baseParams: Omit<GroupMLSParams, 'access'> = {
    identity: params.identity,
    entrySlot: params.entrySlot,
    entryLabel: params.entryLabel,
    recoveryBinding: params.recoveryBinding,
    denySend: true,
    control,
    settleForkRecoveryCapture: (input) =>
      registryRecoveryCoordinator(registry).settleForkRecoveryCapture(input, params.recovery),
    authoriseForkRecovery: (reply, noticeID) =>
      registryRecoveryCoordinator(registry).authoriseForkRecovery(
        key,
        reply,
        noticeID,
        params.recovery,
      ),
    checkForkRecoveryCapture: (input) =>
      registryRecoveryCoordinator(registry).checkForkRecoveryCapture(input, params.recovery),
    readRecoverySource: () =>
      capability.entry.read(key.groupID, async (reads) =>
        recoverySourceIdentity(await readSource(reads)),
      ),
    recoveryAdoption: {
      ...(manualRecovery === undefined
        ? {}
        : {
            manualRecovery: {
              ...manualRecovery,
              check: () => capability.entry.read(key.groupID, checkManual),
            },
          }),
      target,
      environment: params.recovery,
      readRecoverySource: () => capability.entry.read(key.groupID, readSource),
      async accept(candidate, input) {
        const { source, proof, write } = input
        assertKey(source)
        const record = (await control.load()).rejoin
        if (record == null || !('format' in record) || record.format !== 2)
          throw new TypeError('Captured recovery record required')
        const staged = recoveryCandidateStaged(sourceExecutor.executor, candidate)
        const request = {
          source,
          proof,
          rejoinID: record.id,
          write: toRegistrySwitchWrite({ record, staged, write: write(copyStoredValue(staged)) }),
        }
        transferAdmission(input, request)
        await registry.switchIncarnation(candidate, request)
      },
    },
    onSafetyHold: (latch) => capability.onSafetyHold(key, latch),
    onSafetyChanged: (sink) => capability.onSafetyChanged(key, sink),
  }
  const commands = controlCommands(lazy)
  if (commands === undefined) throw new TypeError('Missing managed control commands')
  const recover = <T extends keyof RecoveryCommands>(
    command: T,
    input: RecoveryCommands[T]['input'],
  ) => registration.execute(command, input)
  const groupMLS: GroupMLS = {
    async quiesceSource(transition) {
      await access()
      return sourceExecutor.executor.quiesce(key, transition, { owner: {} })
    },
    getRecoveryLedger: () =>
      capability.entry.read(key.groupID, async (reads) => [
        ...(await readSource(reads)).trust.ledger,
      ]),
    ownCommitDigest,
    verifyRecoveryConfirmation: async (binding, signature, requesterDID) => {
      try {
        const token = await verifyToken<
          Parameters<GroupMLS['verifyRecoveryConfirmation']>[0] & { type: string }
        >({ token: new TextDecoder().decode(signature), crypto: publicCrypto })
        if (!isVerifiedToken(token)) return false
        const value = token.payload
        return (
          value.type === 'kumiai/recovery-confirmation/v1' &&
          normalizeDID(value.iss) === normalizeDID(requesterDID) &&
          value.groupID === key.groupID &&
          value.groupID === binding.groupID &&
          value.requestID === binding.requestID &&
          value.position === binding.position &&
          value.commitDigest === binding.commitDigest
        )
      } catch {
        return false
      }
    },
    verifyRecoveryRequest: async (request) => {
      try {
        const verified = await verifyRecoveryRequest({
          token: new TextDecoder().decode(request),
          crypto: publicCrypto,
        })
        return verified.groupID === key.groupID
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
    sendAdmission: lazy.admission,
    readEpoch: async () => (await lazy.read()).epoch,
    readRecoverySource: baseParams.readRecoverySource,
    rosterEntries: async () => (await lazy.read()).roster,
    getLedger: async () => (await lazy.read()).ledger,
    isLedgerComplete: async () => (await lazy.read()).ledgerComplete,
    readCommitHeader: (...args) => commands.execute('control.header', args),
    validateRecoveryCommit: (...args) => commands.execute('control.validateRecoveryCommit', args),
    processCommit: ({ commit, context, admission, lease }) =>
      commands.execute(
        'control.processCommit',
        { commit, context },
        {
          admission,
          lease,
          now: Date.now(),
          entrySlot: params.entrySlot,
          entryLabel: registryControlEntryLabels.get(sourceExecutor.executor),
        },
      ),
    sealLedger: (...args) => commands.execute('ledger.seal', args),
    openSealedLedger: (...args) => commands.execute('ledger.open', args),
    bootstrapLedger: (...args) => commands.execute('ledger.bootstrap', args),
    applyRecovery: (...args) => recover('recovery.legacyBuild', args),
    restoreRecovery: (...args) => recover('recovery.legacyRestore', args),
    createRecoveryRequest: (...args) => recover('recovery.request', args),
    signRecoveryConfirmation: (...args) => recover('recovery.sign', args),
    exportRecoverySecret: (...args) => recover('recovery.export', args),
    openRecoveryVerdict: (...args) => recover('recovery.openVerdict', args),
    sealGroupInfo: (request, head?: LogPosition | null) =>
      head === undefined
        ? recover('recovery.sealLegacyInfo', [request])
        : recover('recovery.sealInfo', [request, head]),
    sealRecoveryVerdict: (...args) => recover('recovery.sealVerdict', args),
    confirmationKey: (...args) => recover('recovery.confirmation', args),
    prepareRecovery: (...args) => recover('recovery.prepare', args),
    releaseRecoveryRequest: (reference) =>
      releaseRecoveryRequest(sourceExecutor.executor, recoveryBinding ?? key, reference),
    onSafetyHold: baseParams.onSafetyHold,
    onSafetyChanged: baseParams.onSafetyChanged,
    capturedRecovery: {
      inspectCapture: (...args) => recover('recovery.inspect', args),
      checkRosterAbsence: (...args) => recover('recovery.absence', args),
      applyRecovery: (...args) => recover('recovery.build', args),
      restoreRecovery: (...args) => recover('recovery.restore', args),
      reconcileCapture: (...args) => recover('recovery.reconcile', args),
      sealRosterAbsence: (...args) => recover('recovery.sealAbsence', args),
      sealGroupInfo: (...args) => recover('recovery.sealInfo', args),
      authoriseForkRecovery: (...args) =>
        recover('recovery.authoriseFork', [key, ...args, params.recovery]),
    },
  }
  groupHandleAccess.set(groupMLS, lazy)
  bindMLSControlBatch(groupMLS, baseParams, lazy)
  const releaseBinding = recoveryBinding ?? key
  groupMLS.releaseRecoveryRequest = (reference) =>
    releaseRecoveryRequest(sourceExecutor.executor, releaseBinding, reference)
  if (recoveryBinding === undefined) {
    const refuse = async () => {
      sourceEntry.assertRoot()
      throw new PeerRemovedError()
    }
    Object.assign(groupMLS, {
      createRecoveryRequest: refuse,
      signRecoveryConfirmation: refuse,
      exportRecoverySecret: refuse,
      openRecoveryVerdict: refuse,
      sealGroupInfo: refuse,
      sealRecoveryVerdict: refuse,
      confirmationKey: refuse,
      prepareRecovery: refuse,
      applyRecovery: refuse,
      restoreRecovery: refuse,
    })
    if (groupMLS.capturedRecovery !== undefined)
      Object.assign(groupMLS.capturedRecovery, {
        inspectCapture: refuse,
        checkRosterAbsence: refuse,
        applyRecovery: refuse,
        restoreRecovery: refuse,
        reconcileCapture: refuse,
        sealRosterAbsence: refuse,
        sealGroupInfo: refuse,
        authoriseForkRecovery: refuse,
      })
    return bindDurableClock(groupDurableVersion(capability.entry, key.groupID), groupMLS)
  }
  const origin = recoveryBinding
  const adoption = baseParams.recoveryAdoption
  if (adoption === undefined) throw new TypeError('Missing recovery adoption dependencies')
  const registration = {
    candidateSlot:
      manualRecovery === undefined ? 'control' : `manual:${manualRecovery.authorisationID}`,
    binding: origin,
    acceptLegacy: async () => {
      throw new TypeError('Managed recovery requires a captured candidate')
    },
    async acceptManaged(
      candidate: ManagedRecoveryCandidate,
      expected: RegistryRecoverySource,
      proof: ResyncProof,
      write: AdoptionWriteFactory,
      admission?: AdmissionContext,
    ) {
      const input = { source: expected, proof, write }
      if (admission !== undefined) setAdmission(input, admission)
      return await adoption.accept(candidate, input)
    },
    assertCurrent: () => assertCryptoBinding(sourceExecutor.executor, origin),
    async port(
      reads: EntryReads,
      source: RegistryRecoverySource,
      scope: SourceCryptoScope,
      renewal?: RecoveryRenewal,
    ) {
      await checkManual(reads)
      assertKey(source)
      if (normalizeDID(source.trust.credential.id) !== normalizeDID(params.identity.id))
        throw new GroupUnavailableError({ reason: 'invalid' })
      // Re-arm request generation so the retry can validate its own request before installing an answer.
      if (renewal !== undefined) recoveryBindingMemory(lazy).asked = false
      const environment: RecoveryEnvironment = {
        ...scopedRecoveryEnvironment({ ...params.recovery, identity: params.identity }, scope),
        recoveryBinding: async (request) => {
          scope.assertLive()
          if (renewal !== undefined) {
            if (!sameStoredValue(renewal.request, request))
              throw new DisplacedGroupHandleError(
                'Recovery binding renewal answered another request',
              )
            // Inspection calls this callback directly, bypassing the binding state's assignment.
            const memory = recoveryBindingMemory(lazy)
            memory.binding = copyStoredValue(renewal.binding) ?? undefined
            memory.prepared = true
            return copyStoredValue(renewal.binding)
          }
          throw new RecoveryBindingRenewal(copyStoredValue(request), source)
        },
      }
      let handle: Awaited<ReturnType<typeof restoreGroup>> | undefined
      const readHandle = async () => {
        scope.assertLive()
        if (handle !== undefined) return handle
        if ((await reads.diagnoseState(key.incarnation)) !== 'readable')
          throw new GroupUnavailableError({ reason: 'state-unreadable' })
        scope.assertLive()
        const record = await reads.state(key.incarnation)
        scope.assertLive()
        if (record === null || record.deleted || record.state === null)
          throw new GroupUnavailableError({ reason: 'state-unreadable' })
        const state = decodeClientState(record.state)
        if (state == null) throw new GroupUnavailableError({ reason: 'state-unreadable' })
        handle = scope.protect(
          await scope.call(() =>
            restoreGroup({
              state,
              credential: record.credential,
              ledgerEntries: record.ledger,
              options: environment.options,
            }),
          ),
        )
        scope.assertLive()
        const restored = handle
        await scope.call(
          async () =>
            await validateRegistryHandle({
              handle: restored,
              key,
              record,
              trust: source.trust,
              environment,
              ownerDID: params.identity.id,
            }),
        )
        return handle
      }
      const ownedAccess: UnmanagedControlHandleAccess = {
        keyRetention: lazy.keyRetention,
        epoch: () => source.trust.installed.epoch,
        admission: () => ({ epoch: source.trust.installed.epoch, admissible: true }),
        read: async (fn) => {
          const value = await scope.call(() => readHandle())
          return await scope.call(() => fn(value))
        },
        readControl: async (fn) => {
          const current = async () => ({
            handle: await readHandle(),
            source: recoverySourceIdentity(source),
          })
          return await scope.call(async () =>
            fn({
              ...(await current()),
              refresh: current,
              loadControl: () => reads.control(key.incarnation),
              loadCheckpoints: () => reads.checkpoints(),
            }),
          )
        },
        mutate: async () => {
          throw new TypeError('Recovery read cannot mutate source')
        },
        replace: async () => {
          throw new TypeError('Recovery read cannot replace source')
        },
      }
      const snapshot =
        manualRecovery === undefined
          ? await reads.control(key.incarnation)
          : await readManualRecoveryControlInReads(reads, key, manualRecovery.authorisationID)
      const ownedControl: ControlStore = {
        key,
        load: async () => copyStoredValue(snapshot),
        lastMutation: () => reads.controlMutation(key.incarnation),
        apply: async () => {
          throw new TypeError('Recovery read cannot write control')
        },
      }
      registryRosterSealers.set(ownedAccess, (request, head) =>
        sealRosterInReads(reads, request, head, environment),
      )
      const port = createOwnedRecoveryMLS(
        {
          ...baseParams,
          access: ownedAccess,
          identity: environment.identity,
          control: ownedControl,
          recoveryBinding: environment.recoveryBinding,
          readRecoverySource: async () => recoverySourceIdentity(source),
          recoveryAdoption: {
            ...adoption,
            bindingOwner: lazy,
            environment,
            readRecoverySource: async () => copyStoredValue(source),
            ...(manualRecovery === undefined
              ? {}
              : { manualRecovery: { ...manualRecovery, check: () => checkManual(reads) } }),
          },
          checkForkRecoveryCapture: (input) =>
            checkForkRecoveryCaptureInReads(
              reads,
              input.attempt,
              input.reply,
              environment,
              input.reply.requestKey,
            ),
          settleForkRecoveryCapture: undefined,
          authoriseForkRecovery: undefined,
          readInstalledRecoveryLineage: async ({ comparisonEpoch, throughEpoch }) => {
            const records = await reads.checkpoints()
            const facts = provenCheckpointFacts(records, key.groupID)
              .filter(
                (fact) =>
                  fact.key.incarnation === key.incarnation &&
                  fact.epoch >= comparisonEpoch &&
                  fact.epoch <= throughEpoch,
              )
              .sort((a, b) => a.epoch - b.epoch)
            return facts.flatMap((fact) =>
              records.flatMap((row) =>
                row.kind === 'publication' && row.factID === fact.id && row.frame !== null
                  ? [copyStoredValue(row.frame)]
                  : [],
              ),
            )
          },
        },
        scope,
      )
      return {
        port,
        restoreCandidate: (bytes: Uint8Array, requestKey: Uint8Array) =>
          restoreRecoveryCandidate({
            source,
            candidate: bytes,
            requestKey,
            environment: {
              ...environment,
              bindingOwner: lazy,
              assertNotTerminal: scope.assertLive,
              denySend: true,
              accept: adoption.accept,
            },
          }),
      }
    },
    async execute<T extends keyof RecoveryCommands>(
      command: T,
      input: RecoveryCommands[T]['input'],
    ): Promise<RecoveryCommands[T]['output']> {
      capability.entry.assertRoot()
      const admitted = copyStoredValue(input)
      async function submit(
        renewal?: RecoveryRenewal,
        expectedSource?: RecoveryBindingRenewal['expectedSource'],
      ) {
        const request = { binding: origin, command, input: admitted }
        configureRecoveryRequest(request, registration, renewal, expectedSource)
        return (await sourceExecutor.executor.execute(request)).value
      }
      try {
        return await submit()
      } catch (error) {
        if (!(error instanceof RecoveryBindingRenewal)) throw error
        // Resolve only public binding data outside G, then re-admit the original exact generation.
        const request = copyStoredValue(error.request)
        const replacement =
          (await (params.recovery.recoveryBinding ?? params.recoveryBinding)?.(
            copyStoredValue(request),
          )) ?? null
        registration.assertCurrent()
        return await submit({ request, binding: replacement }, error.expectedSource)
      }
    },
  }
  registerRecoveryCommands(sourceExecutor.executor, registration)
  groupMLS.applyRecovery = (...args) => registration.execute('recovery.legacyBuild', args)
  groupMLS.restoreRecovery = (...args) => registration.execute('recovery.legacyRestore', args)
  groupMLS.createRecoveryRequest = (...args) => registration.execute('recovery.request', args)
  groupMLS.signRecoveryConfirmation = (...args) => registration.execute('recovery.sign', args)
  groupMLS.exportRecoverySecret = (...args) => registration.execute('recovery.export', args)
  groupMLS.openRecoveryVerdict = (...args) => registration.execute('recovery.openVerdict', args)
  groupMLS.sealGroupInfo = (request: Uint8Array, head?: LogPosition | null) =>
    head === undefined
      ? registration.execute('recovery.sealLegacyInfo', [request])
      : registration.execute('recovery.sealInfo', [request, head])
  groupMLS.sealRecoveryVerdict = (...args) => registration.execute('recovery.sealVerdict', args)
  groupMLS.confirmationKey = (...args) => registration.execute('recovery.confirmation', args)
  groupMLS.prepareRecovery = (...args) => registration.execute('recovery.prepare', args)
  const routed = groupMLS.capturedRecovery
  if (routed !== undefined) {
    routed.inspectCapture = (...args) => registration.execute('recovery.inspect', args)
    routed.checkRosterAbsence = (...args) => registration.execute('recovery.absence', args)
    routed.applyRecovery = (...args) => registration.execute('recovery.build', args)
    routed.restoreRecovery = (...args) => registration.execute('recovery.restore', args)
    routed.sealRosterAbsence = (...args) => registration.execute('recovery.sealAbsence', args)
    routed.reconcileCapture = async (record, reply) => {
      if (record.forkRecovery !== undefined)
        return await executeBoundRecoveryEntry(registry, origin, 'recovery.settleFork', [
          { record, reply },
          params.recovery,
        ])
      sourceEntry.assertRoot()
      const request = {
        binding: origin,
        command: 'recovery.reconcile' as const,
        input: copyStoredValue([record, reply]) as RecoveryCommands['recovery.reconcile']['input'],
      }
      configureRecoveryRequest(request, registration)
      return await reconcileRecoveryCapture({ executor: sourceExecutor.executor, request })
    }
    routed.authoriseForkRecovery = (reply, noticeID) =>
      executeBoundRecoveryEntry(registry, origin, 'recovery.authoriseFork', [
        key,
        reply,
        noticeID,
        params.recovery,
      ])
  }
  const captured = groupMLS.capturedRecovery
  if (captured !== undefined) {
    const reconcile = captured.reconcileCapture
    captured.reconcileCapture = async (record, reply) => {
      const result = await reconcile(record, reply)
      if (result.kind !== 'head-only' || manualRecovery !== undefined) return result
      // Re-authenticate under the owner before clearing a diagnostic from an earlier capture.
      const mutationID = crypto.randomUUID()
      await capability.entry.run(
        { groupID: key.groupID, mutationID },
        async (reads) => {
          const scope = await ownedRecoveryScope(sourceExecutor.executor, origin, reads)
          const environment = scopedRecoveryEnvironment(params.recovery, scope)
          const source = await readSource(reads)
          if (record.forkRecovery !== undefined) {
            const attempt = (await reads.control(key.incarnation)).forkRecoveryAttempt
            if (
              attempt == null ||
              attempt.id !== record.id ||
              !(await checkForkRecoveryCaptureInReads(reads, attempt, reply, environment))
            )
              throw new RecoveryTargetBehindError('Fork recovery capture is target-behind')
          }
          const verified = await reconcileRecoveryCaptureInScope({
            source,
            target,
            record,
            requestKey: await recoveryRecordKey(reads, record),
            reply: {
              ...reply,
              requestKey: await recoveryRequestKey(reads, origin, reply.requestKey, {
                requestID: reply.requestID,
              }),
            },
            environment: {
              ...environment,
              assertNotTerminal: scope.assertLive,
              denySend: true,
              accept: async () => {
                throw new Error('Head reconciliation cannot install')
              },
            },
          })
          if (verified.kind !== 'head-only' || verified.head !== result.head)
            throw new DisplacedGroupHandleError('Recovery capture changed before reconciliation')
          const control = await reads.control(key.incarnation)
          const stateStatus = await reads.diagnoseState(key.incarnation)
          const installed = source.trust.installed
          // A signed head anchors only the identical installed state, never another branch's snapshot.
          const cursor =
            result.head !== null &&
            stateStatus === 'readable' &&
            installed.epoch === record.target.groupInfoEpoch &&
            sameStoredValue(installed.authenticator, record.target.groupInfoAuthenticator) &&
            (control.cursor?.position == null || control.cursor.position < result.head)
              ? { ...control.cursor, position: result.head, epoch: installed.epoch }
              : undefined
          return { expected: await reads.lifetime(), value: cursor }
        },
        async (stores, cursor) => {
          if (cursor !== undefined)
            await stores.incarnation(key.incarnation).control.apply({ cursor }, mutationID)
          await clearGroupCondition(stores.checkpoints, key)
        },
      )
      return result
    }
  }
  return bindDurableClock(groupDurableVersion(capability.entry, key.groupID), groupMLS)
}
