import { type GroupHandle, relinquishSend } from '@kumiai/mls'
import { judgeWelcomeAdmission } from '@kumiai/mls-hub'
import type { SafetyHold } from '@kumiai/rpc'

import { currentCheckpointFact, prepareCheckpointInstallation } from '../checkpoint-capture.js'
import { retirementDomain } from '../closing-preparation.js'
import type { EntryCapability, EntryReads, StateMetadata } from '../entry-capability.js'
import { sameStoredValue } from '../memory-incarnation-stores.js'
import { assertSurvivingSpentSet, isStoredOpenFailure } from '../persistence-codec.js'
import {
  GroupStateConflictError,
  SeedAdmissionRefusedError,
  SpentSetCorruptError,
  StorageOutcomeUnknownError,
} from '../persistence-errors.js'
import { assertTrustTransition } from '../persistence-guards.js'
import type {
  GroupKey,
  GroupLifetime,
  GroupRecoveryTrust,
  GroupTransaction,
  PackageUse,
} from '../persistence-types.js'
import { clearGroupCondition } from '../safety-conditions.js'
import { openSuccessorTombstone } from '../successor.js'
import type { ColdEnvironment } from './cold.js'
import {
  capturedRecord,
  type Reservation,
  reservationEnvelope,
  reserveFromBytes,
  restoreCaptured,
} from './reserve.js'
import { prepareIncarnationRetirement, retireIncarnation } from './retired.js'
import {
  assertRetirementDrained,
  type RegistryRetirement,
  RetirementWorkChangedError,
} from './retirement.js'
import { recoveryTrustFor } from './trust.js'
import type { RetirementAttempt } from './types.js'
import { validateRegistryHandle } from './validation.js'

type AdmissionInputs = {
  lifetime: GroupLifetime | null
  metadata: StateMetadata | null
  trust: GroupRecoveryTrust | null
  forkHalted?: boolean
  successorTombstoned?: boolean
}
type SeedDecision = 'join' | 'alreadyJoined' | 'readmit' | 'next-incarnation'

export function seedAdmission(
  params: AdmissionInputs & {
    welcome: { epoch: number; epochAuthenticator: Uint8Array }
    replace?: boolean
    forkHalted: boolean
  },
): SeedDecision {
  const { lifetime, metadata, trust, welcome, replace, forkHalted, successorTombstoned } = params
  if (lifetime === null) {
    if (metadata !== null || trust !== null)
      throw new SeedAdmissionRefusedError({ reason: 'unavailable' })
  } else {
    if (lifetime.restorePending || trust === null)
      throw new SeedAdmissionRefusedError({ reason: 'unavailable' })
    try {
      assertSurvivingSpentSet(trust)
    } catch (cause) {
      // biome-ignore lint/style/useErrorCause: The constructor forwards cause.
      throw new SpentSetCorruptError({
        key: { groupID: lifetime.groupID, incarnation: lifetime.latestIncarnation },
        cause,
      })
    }
    try {
      assertTrustTransition(null, trust)
      if (
        trust.groupID !== lifetime.groupID ||
        trust.spentEpochAuthenticators.length === 0 ||
        !Number.isSafeInteger(lifetime.latestIncarnation) ||
        lifetime.latestIncarnation < 1 ||
        !Number.isSafeInteger(lifetime.revision) ||
        lifetime.revision < 1 ||
        (lifetime.activeIncarnation !== null &&
          lifetime.activeIncarnation !== lifetime.latestIncarnation)
      ) {
        throw new GroupStateConflictError('Invalid surviving admission trust or lifetime')
      }
    } catch (cause) {
      // biome-ignore lint/style/useErrorCause: The constructor forwards params.cause.
      throw new SeedAdmissionRefusedError({ reason: 'unavailable', cause })
    }
  }
  const spent = trust?.spentEpochAuthenticators ?? []
  if (spent.some((value) => sameStoredValue(value, welcome.epochAuthenticator)))
    throw new SeedAdmissionRefusedError({ reason: 'spent' })
  if (forkHalted) throw new SeedAdmissionRefusedError({ reason: 'fork-halted' })
  // Independent of epochs and spent state: only an explicit app clear lifts it.
  if (successorTombstoned === true)
    throw new SeedAdmissionRefusedError({ reason: 'successor-tombstone' })
  const active = lifetime?.activeIncarnation ?? null
  if (
    active !== null &&
    (metadata === null ||
      metadata.groupID !== lifetime?.groupID ||
      metadata.incarnation !== active ||
      metadata.deleted !== false ||
      !Number.isSafeInteger(metadata.version) ||
      metadata.version < 1 ||
      trust?.installed.groupID !== lifetime?.groupID ||
      trust?.installed.incarnation !== active)
  )
    throw new SeedAdmissionRefusedError({ reason: 'invalid-active-metadata' })
  const decision = judgeWelcomeAdmission({
    held:
      lifetime === null
        ? null
        : {
            incarnation: lifetime.latestIncarnation,
            epoch: active === null ? null : (trust?.installed.epoch ?? null),
            deleted: active === null,
            forkHalted,
          },
    spentEpochAuthenticators: spent,
    welcome,
  })
  if (decision === 'refused') throw new SeedAdmissionRefusedError({ reason: 'unavailable' })
  if (decision === 'replace') {
    if (replace !== true) throw new SeedAdmissionRefusedError({ reason: 'replace-required' })
    return 'readmit'
  }
  if (decision === 'join') return lifetime === null ? 'join' : 'next-incarnation'
  return 'alreadyJoined'
}

function metadataFailure(cause: unknown): never {
  if (cause instanceof GroupStateConflictError || isStoredOpenFailure(cause))
    throw new SeedAdmissionRefusedError({ reason: 'invalid-active-metadata', cause })
  throw cause
}
async function readAdmission(
  reads: Pick<EntryReads, 'lifetime' | 'trust' | 'metadata' | 'control' | 'checkpoints'>,
  held: (key: GroupKey) => SafetyHold,
): Promise<AdmissionInputs> {
  let lifetime: GroupLifetime | null = null
  let trust: GroupRecoveryTrust | null
  try {
    lifetime = await reads.lifetime()
    trust = await reads.trust()
  } catch (cause) {
    if (cause instanceof SpentSetCorruptError && lifetime !== null)
      // biome-ignore lint/style/useErrorCause: The constructor forwards cause.
      throw new SpentSetCorruptError({
        key: { groupID: lifetime.groupID, incarnation: lifetime.latestIncarnation },
        cause,
      })
    if (!(cause instanceof GroupStateConflictError) && !isStoredOpenFailure(cause)) throw cause
    // biome-ignore lint/style/useErrorCause: The constructor forwards params.cause.
    throw new SeedAdmissionRefusedError({ reason: 'unavailable', cause })
  }
  let forkHalted = false
  let successorTombstoned = false
  if (lifetime !== null) {
    try {
      successorTombstoned = openSuccessorTombstone(await reads.checkpoints(), lifetime.groupID)
      const control = await reads.control(lifetime.latestIncarnation)
      forkHalted =
        control.forkHalt !== null ||
        held({ groupID: lifetime.groupID, incarnation: lifetime.latestIncarnation }) ===
          'fork-halted'
    } catch (cause) {
      if (!(cause instanceof GroupStateConflictError) && !isStoredOpenFailure(cause)) throw cause
      // biome-ignore lint/style/useErrorCause: The constructor forwards cause.
      throw new SeedAdmissionRefusedError({ reason: 'unavailable', cause })
    }
  }
  let metadata: StateMetadata | null = null
  if (lifetime?.activeIncarnation != null) {
    try {
      metadata = await reads.metadata(lifetime.activeIncarnation)
    } catch (cause) {
      metadataFailure(cause)
    }
  }
  return { lifetime, trust, metadata, forkHalted, successorTombstoned }
}

export function createRegistrySeed<TTx extends GroupTransaction>(params: {
  capability: EntryCapability<TTx>
  retirement: RegistryRetirement
  environment: ColdEnvironment
  start(): Promise<void>
  held(key: GroupKey): SafetyHold
}) {
  return async (
    group: GroupHandle,
    options: { replace?: boolean; packageUse: PackageUse | null },
  ): Promise<{ key: GroupKey; reservation: Reservation | null }> => {
    params.retirement.assertEntry(() => ({ groupID: group.groupID, incarnation: 1 }))
    const captured = await relinquishSend(group)
    const groupID = captured.credential.groupID
    const base = capturedRecord(captured, { groupID, incarnation: 1 }, 1)
    const installed = await restoreCaptured(params.environment, base)
    params.retirement.assertAvailable(groupID)
    await params.start()
    const welcome = {
      epoch: Number(installed.epoch),
      epochAuthenticator: installed.state.keySchedule.epochAuthenticator.slice(),
    }
    const replace = options.replace
    const packageUse = options.packageUse === null ? null : { ...options.packageUse }
    if (welcome.epoch === 0) {
      if (packageUse !== null) throw new SeedAdmissionRefusedError({ reason: 'invalid-genesis' })
    } else if (
      packageUse === null ||
      typeof packageUse.sourceID !== 'string' ||
      packageUse.sourceID.length === 0 ||
      typeof packageUse.ref !== 'string' ||
      packageUse.ref.length === 0 ||
      (packageUse.kind !== 'ordinary' && packageUse.kind !== 'last-resort')
    ) {
      throw new SeedAdmissionRefusedError({ reason: 'invalid-package-use' })
    }
    const admission = await params.capability.read(groupID, (reads) =>
      readAdmission(reads, params.held),
    )
    function judge(inputs: AdmissionInputs): SeedDecision {
      const decision = seedAdmission({
        ...inputs,
        welcome,
        replace,
        forkHalted:
          inputs.forkHalted === true ||
          (inputs.lifetime !== null &&
            params.held({ groupID, incarnation: inputs.lifetime.latestIncarnation }) ===
              'fork-halted'),
      })
      if (welcome.epoch === 0 && inputs.lifetime !== null)
        throw new SeedAdmissionRefusedError({ reason: 'invalid-genesis' })
      return decision
    }
    const decision = judge(admission)
    const activeIncarnation = admission.lifetime?.activeIncarnation ?? null
    const source =
      admission.lifetime === null
        ? null
        : { groupID, incarnation: activeIncarnation ?? admission.lifetime.latestIncarnation }
    if (decision === 'alreadyJoined' && source === null)
      throw new SeedAdmissionRefusedError({ reason: 'invalid-active-metadata' })
    const key = {
      groupID,
      incarnation:
        decision === 'alreadyJoined' && source !== null
          ? source.incarnation
          : (admission.lifetime?.latestIncarnation ?? 0) + 1,
    }
    const reserved = await reserveFromBytes(
      { ...params.environment, restore: async () => installed },
      { ...base, ...key },
      0,
    )
    await validateRegistryHandle({
      handle: installed,
      key,
      trust: admission.trust,
      environment: params.environment.recovery,
      ownerDID: params.environment.ownerDID,
    })
    if (decision === 'alreadyJoined') return { key, reservation: null }
    const mutationID = crypto.randomUUID()
    let attempt: RetirementAttempt | null = null
    let stopObservation = () => {}
    let hooked = false
    function settle(outcome: 'committed' | 'rolled-back'): void {
      attempt?.settle(outcome)
      stopObservation()
    }
    let expectedAdmission = admission
    try {
      if (source !== null) {
        attempt = params.retirement.beginRetirement(source)
        await attempt.drain({ hooks: activeIncarnation !== null })
        await params.retirement.drainOpened(source)
        const drained = await params.capability.read(groupID, (reads) =>
          readAdmission(reads, params.held),
        )
        if (
          judge(drained) !== decision ||
          drained.lifetime?.activeIncarnation !== admission.lifetime?.activeIncarnation ||
          drained.lifetime?.latestIncarnation !== admission.lifetime?.latestIncarnation
        )
          throw new GroupStateConflictError('Seed admission moved')
        expectedAdmission = drained
      }
      function recheck(inputs: AdmissionInputs): void {
        const current = judge(inputs)
        if (current !== decision || !sameStoredValue(inputs, expectedAdmission))
          throw new GroupStateConflictError('Seed admission moved')
      }
      for (;;) {
        try {
          stopObservation = params.capability.observe(groupID, (observation) => {
            if (observation.mutationID === mutationID) settle('committed')
          })
          const result = await params.capability.run(
            { groupID, mutationID },
            async (reads, closing) => {
              if (source !== null) await assertRetirementDrained(reads)
              const current = await readAdmission(reads, params.held)
              recheck(current)
              await validateRegistryHandle({
                handle: installed,
                key,
                trust: current.trust,
                environment: params.environment.recovery,
                ownerDID: params.environment.ownerDID,
              })
              const record = {
                ...key,
                version: 1,
                deleted: false as const,
                terminal: false,
                epoch: Number(installed.epoch),
                epochAuthenticator: Uint8Array.from(installed.state.keySchedule.epochAuthenticator),
                state: reserved.state,
                credential: captured.credential,
                ledger: captured.ledgerTokens,
                senderHWM: reserved.senderHWM,
              }
              const lifetime = {
                groupID,
                latestIncarnation: key.incarnation,
                activeIncarnation: key.incarnation,
                revision: (current.lifetime?.revision ?? 0) + 1,
                mutationID,
                restorePending: false,
              }
              const prepared = {
                expected: current.lifetime,
                value: {
                  // Staged for the later combined package-install boundary; no provider package hook here.
                  packageUse,
                  retirement:
                    source === null
                      ? null
                      : await prepareIncarnationRetirement(reads, {
                          source,
                          nextIncarnation: key.incarnation,
                          mutationID,
                          at: Date.now(),
                        }),
                  lifetime,
                  checkpoint: await prepareCheckpointInstallation({
                    key,
                    handle: installed,
                    mutationID,
                    stateVersion: 1,
                    previousFact:
                      currentCheckpointFact(await reads.checkpoints())?.canonical ?? null,
                  }),
                  record,
                  reservation:
                    reserved.reservation === null
                      ? null
                      : {
                          ...reserved.reservation,
                          envelope: reservationEnvelope(record),
                        },
                  trust: await recoveryTrustFor(installed, key, current.trust),
                },
              }
              return source === null
                ? prepared
                : await closing.freeze({
                    source,
                    reason: 'readmission',
                    prepared,
                    domain: await retirementDomain(reads, lifetime, [record]),
                  })
            },
            async (stores, prepared) => {
              const current = await readAdmission(
                {
                  lifetime: stores.lifetime.load,
                  trust: stores.trust.load,
                  metadata: (incarnation) => stores.incarnation(incarnation).state.loadMetadata(),
                  control: (incarnation) => stores.incarnation(incarnation).control.load(),
                  checkpoints: stores.checkpoints.list,
                },
                params.held,
              )
              recheck(current)
              stores.tx.onRollback(() => settle('rolled-back'))
              hooked = true
              if (decision === 'readmit' && prepared.retirement !== null)
                await retireIncarnation(stores, prepared.retirement)
              await stores.lifetime.save(prepared.lifetime)
              const rows = stores.incarnation(key.incarnation)
              await rows.state.save(prepared.record)
              await stores.trust.save(prepared.trust)
              if (source !== null) await clearGroupCondition(stores.checkpoints, source)
              await stores.checkpoints.put(prepared.checkpoint)
              await stores.checkpoints.put({
                kind: 'publication',
                id: `publication:${prepared.checkpoint.id}`,
                key,
                factID: prepared.checkpoint.id,
                frame: null,
                publishID: null,
                accepted: false,
                nextHeartbeatAt: null,
              })
              await rows.control.apply({ cursor: null }, mutationID)
              await rows.anchor.save(null)
              return { key, reservation: prepared.reservation }
            },
          )
          settle('committed')
          return result
        } catch (error) {
          if (!(error instanceof RetirementWorkChangedError) || source === null) throw error
          stopObservation()
          await params.retirement.drainOpened(source)
          const drained = await params.capability.read(groupID, (reads) =>
            readAdmission(reads, params.held),
          )
          if (
            judge(drained) !== decision ||
            drained.lifetime?.activeIncarnation !== admission.lifetime?.activeIncarnation ||
            drained.lifetime?.latestIncarnation !== admission.lifetime?.latestIncarnation
          )
            throw new GroupStateConflictError('Seed admission moved', { cause: error })
          expectedAdmission = drained
        }
      }
    } catch (error) {
      if (!(hooked && error instanceof StorageOutcomeUnknownError)) settle('rolled-back')
      throw error
    }
  }
}
