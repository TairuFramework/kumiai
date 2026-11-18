import { denyApplicationSend, type GroupHandle, relinquishSend } from '@kumiai/mls'
import { judgeWelcomeAdmission } from '@kumiai/mls-hub'
import type { SafetyHold } from '@kumiai/rpc'

import { copyBytes } from '../bytes.js'
import { currentCheckpointFact, prepareCheckpointInstallation } from '../checkpoint-capture.js'
import { retirementDomain } from '../closing-preparation.js'
import { type DeviceEntryReads, deviceEntryCapability } from '../device-entry-capability.js'
import type {
  ClosingPreparation,
  EntryCapability,
  EntryReads,
  Prepared,
  StateMetadata,
} from '../entry-capability.js'
import { entryReadsAttempt } from '../entry-capability.js'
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
  DevicePackageAdapters,
  DevicePersistence,
  DeviceStores,
  GroupKey,
  GroupLifetime,
  GroupRecoveryTrust,
  GroupStores,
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
import { sourceCryptoScope } from './source-crypto-commands.js'
import { executeWelcomeInstall, registerWelcomeInstall } from './source-executor.js'
import type { SourceExecutor, WelcomeCommands } from './source-executor-types.js'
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
  device: DevicePersistence<TTx>
  packages: DevicePackageAdapters
  retirement: RegistryRetirement
  environment: ColdEnvironment
  start(): Promise<void>
  held(key: GroupKey): SafetyHold
}) {
  const registeredDeviceEntry = deviceEntryCapability(params.device)
  if (registeredDeviceEntry === null)
    throw new TypeError('Welcome installation requires device entries')
  const deviceEntry = registeredDeviceEntry
  type WelcomeInstall = WelcomeCommands['welcome.install']
  // Destination commands never admit, restore or renew the old source binding.
  const commands = {
    'welcome.install': async (input: WelcomeInstall['input']) => {
      params.capability.assertRoot()
      deviceEntry.assertRoot()
      params.retirement.assertEntry(() => ({ groupID: input.candidate.groupID, incarnation: 1 }))
      await params.start()
      const group = input.candidate
      const groupID = group.groupID
      params.retirement.assertAvailable(groupID)
      const replace = input.replace
      const packageUse = input.packageUse
      if (
        packageUse !== null &&
        !params.packages.sources.some(
          (source) => source.sourceID === packageUse.sourceID && source.kind === packageUse.kind,
        )
      )
        throw new SeedAdmissionRefusedError({ reason: 'invalid-package-use' })
      const mutationID = crypto.randomUUID()
      // A host persistence callback may enter a root store while holding this serializer.
      // Drain it after lifecycle admission, before acquiring either destination owner.
      const captured = await relinquishSend(group)
      const base = capturedRecord(captured, { groupID, incarnation: 1 }, 1)
      let installed!: GroupHandle
      let welcome!: { epoch: number; epochAuthenticator: Uint8Array }
      async function packageRecord(reads: Pick<DeviceEntryReads, 'ordinary' | 'lastResort'>) {
        if (packageUse === null) return null
        const port =
          packageUse.kind === 'ordinary'
            ? reads.ordinary(packageUse.sourceID)
            : reads.lastResort(packageUse.sourceID)
        if (packageUse.kind === 'ordinary' && (await port.receipt(packageUse.ref)) !== null)
          throw new SeedAdmissionRefusedError({ reason: 'package-consumed' })
        const record = (await port.list(params.device.ownerDID)).find(
          (record) => record.ref === packageUse.ref,
        )
        if (record === undefined || !record.privatePackage)
          throw new SeedAdmissionRefusedError({ reason: 'invalid-package-use' })
        return record
      }
      async function run<TPrepared, TResult>(
        prepare: (
          reads: EntryReads,
          closing: ClosingPreparation,
          packages?: DeviceEntryReads,
        ) => Promise<Prepared<TPrepared>>,
        work: (
          stores: GroupStores<TTx>,
          prepared: TPrepared,
          device?: DeviceStores<TTx>,
        ) => Promise<TResult>,
      ): Promise<TResult> {
        if (packageUse === null)
          return params.capability.run({ groupID, mutationID }, prepare, work)
        return deviceEntry.runCombined(
          { groupID, mutationID },
          async (reads, closing) => {
            const device = await reads.device()
            if (device.restoreWork !== null)
              throw new SeedAdmissionRefusedError({ reason: 'unavailable' })
            const prepared = await prepare(
              reads.group,
              {
                discard: closing.discard,
                freeze: (request) =>
                  closing.freeze({
                    ...request,
                    prepared: { ...request.prepared, expectedDeviceRevision: device.revision },
                  }),
              },
              reads,
            )
            return Object.assign(prepared, { expectedDeviceRevision: device.revision })
          },
          async (stores, prepared) => {
            if (stores.group === null) throw new GroupStateConflictError('Missing Combined group')
            return work(stores.group, prepared, stores)
          },
        )
      }
      async function inspect<TValue>(
        work: (reads: EntryReads, packages?: DeviceEntryReads) => Promise<TValue>,
      ): Promise<TValue> {
        if (packageUse === null) return params.capability.read(groupID, work)
        return deviceEntry.readCombined(groupID, async (reads) => {
          if ((await reads.device()).restoreWork !== null)
            throw new SeedAdmissionRefusedError({ reason: 'unavailable' })
          return work(reads.group, reads)
        })
      }
      const admission = await inspect(async (reads) => {
        const scope = sourceCryptoScope(entryReadsAttempt(reads), () => {})
        installed = scope.protect(
          await scope.call(() => restoreCaptured(params.environment, base, scope)),
        )
        welcome = {
          epoch: Number(installed.epoch),
          epochAuthenticator: copyBytes(installed.state.keySchedule.epochAuthenticator),
        }
        if (welcome.epoch === 0) {
          if (packageUse !== null)
            throw new SeedAdmissionRefusedError({ reason: 'invalid-genesis' })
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
        return readAdmission(reads, params.held)
      })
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
      // Validation also applies to an already-joined invitation, without reserving or burning it.
      await inspect(async (reads, packages) => {
        const current = await readAdmission(reads, params.held)
        if (judge(current) !== decision || !sameStoredValue(current, admission))
          throw new GroupStateConflictError('Seed admission moved')
        const scope = sourceCryptoScope(entryReadsAttempt(reads), () => {})
        scope.protect(installed)
        await scope.call(() =>
          validateRegistryHandle({
            handle: installed,
            key,
            trust: current.trust,
            environment: params.environment.recovery,
            ownerDID: params.environment.ownerDID,
          }),
        )
        if (packages !== undefined) await packageRecord(packages)
      })
      if (decision === 'alreadyJoined') return { key, reservation: null }
      const obligated =
        activeIncarnation !== null &&
        source !== null &&
        params.retirement.obligatedProtocols(source)?.length !== 0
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
            const result = await run(
              async (reads, closing, packages) => {
                if (source !== null) await assertRetirementDrained(reads)
                const current = await readAdmission(reads, params.held)
                recheck(current)
                const scope = sourceCryptoScope(entryReadsAttempt(reads), () => {})
                scope.protect(installed)
                await scope.call(() =>
                  validateRegistryHandle({
                    handle: installed,
                    key,
                    trust: current.trust,
                    environment: params.environment.recovery,
                    ownerDID: params.environment.ownerDID,
                  }),
                )
                const ordinaryRecord = packages === undefined ? null : await packageRecord(packages)
                const reserved = await scope.call(() =>
                  reserveFromBytes(
                    { ...params.environment, restore: async () => installed },
                    { ...base, ...key },
                    0,
                  ),
                )
                const record = {
                  ...key,
                  version: 1,
                  deleted: false as const,
                  terminal: false,
                  epoch: Number(installed.epoch),
                  epochAuthenticator: Uint8Array.from(
                    installed.state.keySchedule.epochAuthenticator,
                  ),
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
                const previousFact =
                  currentCheckpointFact(await reads.checkpoints())?.canonical ?? null
                const prepared = {
                  expected: current.lifetime,
                  value: {
                    ordinaryRecord,
                    ordinarySources:
                      packageUse?.kind === 'ordinary' && packages !== undefined
                        ? await packages.ordinarySources(packageUse.ref)
                        : [],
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
                    checkpoint: await scope.call(() =>
                      prepareCheckpointInstallation({
                        key,
                        handle: installed,
                        mutationID,
                        stateVersion: 1,
                        previousFact: previousFact,
                      }),
                    ),
                    record,
                    reservation:
                      reserved.reservation === null
                        ? null
                        : {
                            ...reserved.reservation,
                            envelope: reservationEnvelope(record),
                          },
                    trust: await scope.call(() => recoveryTrustFor(installed, key, current.trust)),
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
              async (stores, prepared, device) => {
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
                if (packageUse !== null) {
                  if (device === undefined)
                    throw new GroupStateConflictError('Welcome requires Combined ownership')
                  const record = await packageRecord(device)
                  if (!sameStoredValue(record, prepared.ordinaryRecord))
                    throw new GroupStateConflictError('Prepared package material moved')
                  if (packageUse.kind === 'ordinary' && record !== null) {
                    await device.ordinary(packageUse.sourceID).consume(packageUse.ref, key.groupID)
                    for (const sourceID of prepared.ordinarySources)
                      await device.cleanup.put({
                        ...packageUse,
                        sourceID,
                        id: JSON.stringify([
                          'welcome-cleanup',
                          params.device.ownerDID,
                          sourceID,
                          packageUse.ref,
                        ]),
                        ownerDID: params.device.ownerDID,
                        groupID: key.groupID,
                        notAfter: record.notAfter,
                      })
                  }
                }
                stores.tx.onRollback(() => settle('rolled-back'))
                hooked = true
                if (source !== null && obligated) {
                  const id = crypto.randomUUID()
                  await stores.incarnation(source.incarnation).pending.recordGiveUp({
                    id,
                    exemption: {
                      id,
                      key: source,
                      transition: mutationID,
                      scope: { kind: 'source', key: source },
                      cause: 'replace',
                      at: Date.now(),
                    },
                  })
                }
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
    },
  }
  const handoffs = new WeakMap<GroupKey, Reservation | null>()
  let executor: SourceExecutor | undefined
  const seed = async (
    group: GroupHandle,
    options: { replace?: boolean; packageUse: PackageUse | null },
  ) => {
    if (executor === undefined) throw new GroupStateConflictError('Missing destination executor')
    params.capability.assertRoot()
    deviceEntry.assertRoot()
    // Sender revocation is synchronous. Capture waits for device lifecycle admission.
    denyApplicationSend(group)
    const key = await executeWelcomeInstall(executor, {
      command: 'welcome.install',
      input: {
        candidate: group,
        replace: options.replace === true,
        packageUse: options.packageUse,
      },
    })
    const reservation = handoffs.get(key) ?? null
    handoffs.delete(key)
    return { key, reservation }
  }
  return Object.assign(seed, {
    configure(source: SourceExecutor) {
      executor = source
      registerWelcomeInstall(source, async (input) => {
        const result = await commands['welcome.install'](input)
        handoffs.set(result.key, result.reservation)
        return result.key
      })
    },
  })
}
