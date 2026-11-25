import {
  type AppCompletionCoverage,
  type AppCompletionCoverageSource,
  type BatchBudget,
  bindAppCompletionCoverage,
  bindOpenedDelivery,
  type CompletionProof,
  compareLogPositions,
  createDeliveryExecutor,
  createFinishChanges,
  createRecordDeliveryOwner,
  type DeliveryAdapter,
  type DeliveryExecutor,
  DeliverySnapshotPending,
  type FinishChanges,
  type FinishDebt,
  type HandlerCompletion,
  normaliseOpenedAppHandler,
  type OpenedDeliveryBinding,
  type OpenedDeliveryContext,
  type RecordDeliveryOwner,
  requireOpenedDeliveryContext,
} from '@kumiai/rpc'
import { defer, getRetryDelay, onAbort } from '@sozai/async'
import { getReporter } from '@sozai/log'

import { type EntryCapability, type EntryReads, entryClockOwner } from './entry-capability.js'
import { groupBatchFor } from './group-batch-binding.js'
import { copyStoredValue, sameStoredValue } from './memory-incarnation-stores.js'
import type {
  GroupKey,
  GroupTransaction,
  PendingAppFrame,
  PendingAppFrames,
  PreOpenAppFrameRef,
} from './persistence-types.js'

export type DeliveryProjection = {
  generation: number
  coverage: AppCompletionCoverageSource
  subscribeFinishChanges(listener: () => void): () => void
  committed(ids: ReadonlyArray<string>): Promise<void>
  joinStarted(): Promise<void>
  revoke(): void
}
export type RegistryDelivery = {
  readonly generation: number
  owner: RecordDeliveryOwner
  executor: DeliveryExecutor
  readonly failureSignal: AbortSignal | undefined
  readonly finishChanges: FinishChanges
  activate(): void
  setDispatcher(deliver: (record: PendingAppFrame) => Promise<void>, completes?: boolean): void
  attachProjection(projection: DeliveryProjection): () => Promise<void>
  committed(proof: CompletionProof, debts: ReadonlyArray<FinishDebt>): void
}
/** Checked by rpc-conformance testDeliveryBindingConformance (real MLS and double). */
export type RegistryOpenedDeliveryBinding = Readonly<OpenedDeliveryBinding & { generation: number }>
export class DeliveryGenerationRetiredError extends Error {
  constructor(key: GroupKey, generation: number) {
    super(`Delivery generation retired: ${key.groupID}/${key.incarnation}/${generation}`)
    this.name = 'DeliveryGenerationRetiredError'
  }
}

type CompletionFactory = <TTx extends GroupTransaction>(params: {
  binding: object
  key: GroupKey
  capability: EntryCapability<TTx>
  delivery: RegistryDelivery
}) => HandlerCompletion<TTx>
let completionFactory: CompletionFactory | undefined
// Completion installs the capability factory; constructing a registry slot never constructs a handler.
export function installRegistryCompletionFactory(factory: CompletionFactory): void {
  if (completionFactory !== undefined && completionFactory !== factory)
    throw new TypeError('Registry completion factory already installed')
  completionFactory = factory
}
function completionForEntry<TTx extends GroupTransaction>(params: {
  binding: object
  key: GroupKey
  capability: EntryCapability<TTx>
  delivery: RegistryDelivery
}): HandlerCompletion<TTx> {
  if (completionFactory === undefined) throw new TypeError('Missing registry completion factory')
  return completionFactory(params)
}

type Slot = {
  lanes: Map<string, Promise<unknown>>
  sources: Set<Parameters<OpenedDeliveryBinding['attach']>[1]>
  facades: Set<WeakRef<PendingAppFrames>>
  publication: number
  context?: OpenedDeliveryContext
  current?: RegistryDelivery
  nextGeneration: number
  replacement?: Promise<RegistryDelivery>
  installDispatcher?: (
    delivery: RegistryDelivery,
    capability: EntryCapability<GroupTransaction>,
  ) => void
}
type Attachment = {
  projection: DeliveryProjection
  active: boolean
  retained: boolean
  unsubscribe(): void
  unbind(): void
  started: Set<Promise<unknown>>
  detached?: Promise<void>
}
type Service = {
  binding: object
  key: GroupKey
  capability: EntryCapability<GroupTransaction>
  slot: Slot
  active: boolean
  published: boolean
  adapter: DeliveryAdapter
  started: Set<Promise<unknown>>
  projections: Set<Attachment>
  detachBindings: Set<() => Promise<void>>
  holdDispatcher(): () => void
  requestStored(): Promise<void>
  storedRecords: Set<string>
  inheritedLiveRecords: Set<string>
  completionChecks: Map<string, FinishDebt>
  dispatchSources: Map<string, Parameters<OpenedDeliveryBinding['attach']>[1]>
  owedAcknowledgements: Map<string, Set<Attachment>>
}
const slots = new WeakMap<object, Map<string, Slot>>()
const services = new WeakMap<RegistryDelivery, Service>()
const projectionOwnership = new WeakMap<DeliveryProjection, (record: PendingAppFrame) => boolean>()
/** Only the exact source admitted for these records can classify its own disposal. */
export function registryDeliverySourceStopped(
  delivery: RegistryDelivery,
  ids: Array<string>,
): boolean {
  const sources = serviceOf(delivery).dispatchSources
  return ids.length > 0 && ids.every((id) => sources.get(id)?.canDeliver?.() === false)
}
export function holdRegistryStoredDispatcher(delivery: RegistryDelivery): () => void {
  return serviceOf(delivery).holdDispatcher()
}
export function joinRegistryStoredDelivery(delivery: RegistryDelivery): Promise<void> {
  return serviceOf(delivery).requestStored()
}
export function registryDeliverySlot(binding: object, key: GroupKey): Slot {
  let groups = slots.get(binding)
  if (!groups) {
    groups = new Map()
    slots.set(binding, groups)
  }
  const id = JSON.stringify([key.groupID, key.incarnation])
  let slot = groups.get(id)
  if (!slot) {
    slot = {
      lanes: new Map(),
      sources: new Set(),
      facades: new Set(),
      publication: 0,
      nextGeneration: 0,
    }
    groups.set(id, slot)
  }
  return slot
}
export function liveRegistryOpenedFacades(binding: object, key: GroupKey): Array<PendingAppFrames> {
  const slot = registryDeliverySlot(binding, key)
  const live: Array<PendingAppFrames> = []
  for (const reference of slot.facades) {
    const pending = reference.deref()
    if (pending === undefined) slot.facades.delete(reference)
    else live.push(pending)
  }
  return live
}
export function registerRegistryOpenedFacade(
  binding: object,
  key: GroupKey,
  pending: PendingAppFrames,
): void {
  if (!liveRegistryOpenedFacades(binding, key).includes(pending))
    registryDeliverySlot(binding, key).facades.add(new WeakRef(pending))
}
function serviceOf(delivery: RegistryDelivery): Service {
  const service = services.get(delivery)
  if (!service) throw new TypeError('Unregistered delivery service')
  return service
}
function sameKey(a: GroupKey, b: GroupKey): boolean {
  return a.groupID === b.groupID && a.incarnation === b.incarnation
}
function sameFrame(a: PreOpenAppFrameRef, b: PreOpenAppFrameRef): boolean {
  return (
    sameKey(a, b) &&
    a.id === b.id &&
    a.topicID === b.topicID &&
    a.position === b.position &&
    a.segment === b.segment &&
    a.protocol === b.protocol
  )
}
export function assertRegistryDeliveryAuthority<TTx extends GroupTransaction>(
  delivery: RegistryDelivery,
  params: { binding: object; key: GroupKey; capability: EntryCapability<TTx> },
): void {
  const s = serviceOf(delivery)
  if (
    s.binding !== params.binding ||
    s.capability !== params.capability ||
    !sameKey(s.key, params.key)
  )
    throw new TypeError('Delivery binding authority mismatch')
}
export function assertRegistryDelivery(delivery: RegistryDelivery): void {
  const s = serviceOf(delivery)
  if (delivery.owner.isFailed() || s.slot.current !== delivery)
    throw new DeliveryGenerationRetiredError(s.key, delivery.generation)
}
function track<T>(started: Set<Promise<unknown>>, work: () => Promise<T>): Promise<T> {
  const promise = work()
  started.add(promise)
  void promise.then(
    () => started.delete(promise),
    () => started.delete(promise),
  )
  return promise
}
export async function registryDeliveryWork<T>(
  delivery: RegistryDelivery,
  work: () => Promise<T>,
): Promise<T> {
  assertRegistryDelivery(delivery)
  return await track(serviceOf(delivery).started, work)
}
async function join(started: Set<Promise<unknown>>): Promise<void> {
  while (started.size > 0) await Promise.allSettled([...started])
}
export async function withRegistryProtocolClaim<T>(params: {
  binding: object
  key: GroupKey
  protocol: string
  work: () => Promise<T>
}): Promise<T> {
  const lanes = registryDeliverySlot(params.binding, params.key).lanes
  const previous = lanes.get(params.protocol) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(params.work)
  lanes.set(params.protocol, next)
  try {
    return await next
  } finally {
    if (lanes.get(params.protocol) === next) lanes.delete(params.protocol)
  }
}

export type ReconstructedFinish =
  | { kind: 'satisfied'; writeVersion: number }
  | { kind: 'ready'; coverage: ReadonlyArray<AppCompletionCoverage>; writeVersion: number }
  | {
      kind: 'deferred'
      topicID: string
      after: string | null
      target: string
      reason: 'prefix-unproven'
    }

type FinishCapture<TAttachment> = {
  attachment: TAttachment
  coverage: AppCompletionCoverage
  current(coverage: AppCompletionCoverage): boolean
}
type CapturedFinish<TAttachment> =
  | Exclude<ReconstructedFinish, { kind: 'ready' }>
  | {
      kind: 'ready'
      coverage: Array<FinishCapture<TAttachment>>
      writeVersion: number
    }
async function reconstruct<TAttachment>(
  reads: Pick<EntryReads, 'appFrame' | 'appFrameDone' | 'appCursor'>,
  debt: FinishDebt,
  captures: ReadonlyArray<FinishCapture<TAttachment>>,
  writeVersion: number,
  budget: BatchBudget,
): Promise<CapturedFinish<TAttachment>> {
  const key = debt.key
  if (
    !sameKey(key, debt.record.frame) ||
    debt.id !== debt.record.frame.id ||
    debt.topicID !== debt.record.frame.topicID
  )
    throw new TypeError('Finish debt identity mismatch')
  budget.begin()
  budget.take()
  const saved = await reads.appFrame(key.incarnation, debt.id)
  const stored = saved.pending?.frame ?? saved.poison?.frame
  if (stored && !sameFrame(stored, debt.record.frame))
    throw new TypeError('Finish debt occurrence changed')
  const targets = new Map<string, string>()
  for (const coverage of debt.coverage) {
    if (!sameKey(coverage.key, key)) throw new TypeError('Finish coverage key mismatch')
    const previous = targets.get(coverage.topicID)
    if (
      coverage.through !== null &&
      (previous === undefined || compareLogPositions(coverage.through, previous) > 0)
    )
      targets.set(coverage.topicID, coverage.through)
  }
  if (saved.pending !== null || saved.poison !== null)
    targets.set(debt.topicID, targets.get(debt.topicID) ?? debt.record.frame.position)
  const ready: Array<FinishCapture<TAttachment>> = []
  let deferred: Extract<ReconstructedFinish, { kind: 'deferred' }> | undefined
  for (const [topicID, target] of targets) {
    const after = await reads.appCursor(key.incarnation, topicID)
    if (
      after !== null &&
      compareLogPositions(after, target) >= 0 &&
      saved.pending === null &&
      saved.poison === null
    )
      continue
    deferred ??= { kind: 'deferred', topicID, after, target, reason: 'prefix-unproven' }
    for (const witnessed of captures) {
      const capture = witnessed.coverage
      if (
        !sameKey(capture.key, key) ||
        capture.topicID !== topicID ||
        capture.previous !== after ||
        capture.through === null ||
        !witnessed.current(capture)
      )
        continue
      const prefix: AppCompletionCoverage['prefix'] = []
      let previous = after
      for (const member of capture.prefix) {
        const frame = member.frame
        if (
          !sameKey(frame, key) ||
          frame.topicID !== topicID ||
          (previous !== null && compareLogPositions(frame.position, previous) <= 0) ||
          compareLogPositions(frame.position, capture.through) > 0
        )
          break
        // Charge occurrences, as completion does; the debt row was already read in this turn.
        const same = sameFrame(frame, debt.record.frame)
        if (!same && !budget.take()) break
        const row = same ? saved : await reads.appFrame(key.incarnation, frame.id)
        const identity = row.pending?.frame ?? row.poison?.frame
        if (identity && !sameFrame(identity, frame)) break
        if (row.pending !== null) break
        const done = await reads.appFrameDone(key.incarnation, frame)
        // A current completed walk witnesses this occurrence; absence alone does not.
        const terminal =
          (member.state === 'completed' && row.poison === null) ||
          (done !== null &&
            done.frameID === frame.id &&
            done.topicID === frame.topicID &&
            done.position === frame.position)
        if (!terminal && !(member.state === 'dead' && row.poison !== null)) break
        if (!witnessed.current(capture)) break
        prefix.push({ ...copyStoredValue(member), state: terminal ? 'completed' : 'dead' })
        previous = frame.position
        if (frame.position === capture.through) break
      }
      if (prefix.length > 0 && witnessed.current(capture)) {
        ready.push({
          ...witnessed,
          coverage: {
            ...copyStoredValue(capture),
            prefix,
            through: prefix.at(-1)?.frame.position ?? null,
          },
        })
        break
      }
    }
  }
  if (ready.length > 0) return { kind: 'ready', coverage: ready, writeVersion }
  if (deferred) return deferred
  return { kind: 'satisfied', writeVersion }
}
const READ_ATTEMPTS = 3
async function reconstructCaptured<TTx extends GroupTransaction, TAttachment>(params: {
  binding: object
  capability: EntryCapability<TTx>
  debt: FinishDebt
  signal?: AbortSignal
  beforeRead?: () => void
  captures: ReadonlyArray<FinishCapture<TAttachment>>
}): Promise<CapturedFinish<TAttachment>> {
  const signal = 'signal' in params ? params.signal : params.capability.failureSignal
  let last: CapturedFinish<TAttachment> | undefined
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    const snapshot = await groupBatchFor(params.binding, params.debt.key.groupID).schedule({
      source: JSON.stringify(['delivery-reconstruct', params.debt.id]),
      kind: 'completion',
      signal,
      run: (budget) => {
        params.beforeRead?.()
        return params.capability.read(params.debt.key.groupID, async (reads) => {
          const writeVersion = params.capability.writeVersion(params.debt.key.groupID)
          return {
            result: await reconstruct(reads, params.debt, params.captures, writeVersion, budget),
            writeVersion,
          }
        })
      },
    })
    last = snapshot.result
    if (snapshot.writeVersion === params.capability.writeVersion(params.debt.key.groupID))
      return last
  }
  if (last?.kind === 'deferred') return last
  const required = params.debt.coverage.find((c) => c.through !== null)
  return {
    kind: 'deferred',
    topicID: required?.topicID ?? params.debt.topicID,
    after: null,
    target: required?.through ?? params.debt.record.frame.position,
    reason: 'prefix-unproven',
  }
}
export async function reconstructFinishCoverage<TTx extends GroupTransaction>(params: {
  capability: EntryCapability<TTx>
  debt: FinishDebt
  captures: ReadonlyArray<AppCompletionCoverage>
  current: (capture: AppCompletionCoverage) => boolean
}): Promise<ReconstructedFinish> {
  const result = await reconstructCaptured({
    ...params,
    binding: entryClockOwner(params.capability),
    captures: params.captures.map((coverage) => ({
      attachment: null,
      coverage,
      current: params.current,
    })),
  })
  return result.kind === 'ready'
    ? { ...result, coverage: result.coverage.map((c) => c.coverage) }
    : result
}

export function finishDebtForRecord(
  record: PendingAppFrame,
  captures: ReadonlyArray<AppCompletionCoverage>,
  sourceGeneration: number,
): FinishDebt {
  const key = { groupID: record.frame.groupID, incarnation: record.frame.incarnation }
  return {
    key,
    id: record.frame.id,
    topicID: record.frame.topicID,
    record: copyStoredValue(record),
    sourceGeneration,
    coverage: captures.flatMap((coverage) => {
      if (!sameKey(coverage.key, key) || coverage.topicID !== record.frame.topicID) return []
      const index = coverage.prefix.findIndex((member) => sameFrame(member.frame, record.frame))
      return index < 0
        ? []
        : [
            {
              ...copyStoredValue(coverage),
              through: record.frame.position,
              prefix: copyStoredValue(coverage.prefix.slice(0, index + 1)),
            },
          ]
    }),
  }
}

export function isRegistryDeliveryActive(delivery: RegistryDelivery): boolean {
  return serviceOf(delivery).active
}

export function registryDeliveryAdapter(delivery: RegistryDelivery): DeliveryAdapter {
  return serviceOf(delivery).adapter
}
function construct<TTx extends GroupTransaction>(
  params: { binding: object; capability: EntryCapability<TTx>; key: GroupKey },
  slot: Slot,
): RegistryDelivery {
  const { binding, capability } = params
  const key = Object.freeze({ ...params.key })
  const failureSignal = capability.failureSignal
  const generation = ++slot.nextGeneration
  const rawOwner = createRecordDeliveryOwner(key)
  function pruneAcknowledgements(): void {
    for (const id of owedAcknowledgements.keys())
      if (rawOwner.isSettled(id)) owedAcknowledgements.delete(id)
    for (const id of storedRecords) if (rawOwner.isSettled(id)) storedRecords.delete(id)
    for (const id of inheritedLiveRecords)
      if (rawOwner.isSettled(id)) inheritedLiveRecords.delete(id)
  }
  // Owner methods close over state and never use this or prototype members. Preserve that
  // contract here so these settlement hooks delegate to the same authoritative closure.
  const owner: RecordDeliveryOwner = {
    ...rawOwner,
    register(record) {
      classify(record)
      rawOwner.register(record)
    },
    completionCommitted(...args) {
      rawOwner.completionCommitted(...args)
      pruneAcknowledgements()
    },
    removeCommitted(...args) {
      rawOwner.removeCommitted(...args)
      pruneAcknowledgements()
    },
    reconcile(snapshot) {
      for (const record of snapshot.pending) classify(record, true)
      rawOwner.reconcile(snapshot)
      pruneAcknowledgements()
    },
    finishSucceeded(...args) {
      rawOwner.finishSucceeded(...args)
      pruneAcknowledgements()
    },
  }
  const finishChanges = createFinishChanges(generation)
  let dispatcher: ((record: PendingAppFrame) => Promise<void>) | undefined
  let dispatcherCompletes = false
  const projections = new Set<Attachment>()
  const started = new Set<Promise<unknown>>()
  // Keep data, never peer retry closures, until authoritative completion classification.
  const completionChecks = new Map<string, FinishDebt>()
  const dispatchSources: Service['dispatchSources'] = new Map()
  // Ownership earns an acknowledgement only after this debt's reconstruction is satisfied.
  const owedAcknowledgements = new Map<string, Set<Attachment>>()
  function owe(id: string, a: Attachment): void {
    if (!a.active || owner.isSettled(id)) return
    const owners = owedAcknowledgements.get(id) ?? new Set<Attachment>()
    owners.add(a)
    owedAcknowledgements.set(id, owners)
  }
  function consumedBy(a: Attachment, consumed: ReadonlyArray<AppCompletionCoverage>): void {
    for (const coverage of consumed) {
      if (coverage.through === null) continue
      for (const member of coverage.prefix)
        if (
          member.state !== 'dead' &&
          compareLogPositions(member.frame.position, coverage.through) <= 0
        )
          owe(member.frame.id, a)
    }
  }
  const capture = () =>
    [...projections]
      .filter((a) => a.active)
      .flatMap((a) =>
        a.projection.coverage
          .capture([])
          .map((coverage) => ({ a, coverage: copyStoredValue(coverage) })),
      )
  const inventoryProtocol = 'kumiai/internal/delivery-inventory/v1'
  let storedPolicy = false
  const storedRecords = new Set<string>()
  const inheritedLiveRecords = new Set<string>()
  function classify(record: PendingAppFrame, storedRow = false): void {
    const id = record.frame.id
    if (owner.isSettled(id) || inheritedLiveRecords.has(id) || storedRecords.has(id)) return
    if (
      [...slot.sources].some(
        (source) => source.owns?.(record) !== false && source.restored?.(record) === true,
      ) ||
      (storedRow &&
        owner.status(id) === undefined &&
        ![...slot.sources].some((source) => source.owns?.(record) === true))
    )
      storedRecords.add(id)
  }
  let storedSessionRequested = false
  let storedJoins = 0
  let storedHandoffs = 0
  const protocols = new Set<string>()
  const inventories = new Set<ReturnType<RecordDeliveryOwner['scope']>>()
  const waiting = new Map<string, { delay: number; reported: boolean; availableDelay?: number }>()
  const markWaiting = (protocol: string) => {
    let state = waiting.get(protocol)
    if (state === undefined) {
      state = { delay: 100, reported: false }
      waiting.set(protocol, state)
    }
    // Publish wake membership before owner effects or the protocol claim can release.
    owner.waitingForHandler(protocol)
    return state
  }
  const report = getReporter(['kumiai', 'mls-rpc'], '@kumiai/mls-rpc')
  const sourceFor = (record: PendingAppFrame) =>
    [...slot.sources].find(
      (source) =>
        source.canDeliver?.() !== false &&
        source.owns?.(record) !== false &&
        source.eligible?.(record) !== false,
    )
  const dispatchable = (record: PendingAppFrame) =>
    dispatcher !== undefined || sourceFor(record) !== undefined
  const available = (protocol: string) =>
    owner.activeIDs(protocol).some((id) => {
      const record = owner.record(id)
      return record !== undefined && dispatchable(record)
    })
  const candidatesForProtocol = (protocol: string) =>
    owner.activeIDs(protocol).map((id) => ({
      id,
      eligible: () => {
        const record = owner.record(id)
        return record !== undefined && dispatchable(record)
      },
    }))
  const inventory = (
    records: ReadonlyArray<PendingAppFrame>,
    read: number,
    writeVersion: number,
    absent: Array<{ id: string; outcome: 'delivered' | 'removed' }>,
  ) => {
    for (const protocol of owner.protocols())
      if (protocol !== inventoryProtocol) protocols.add(protocol)
    // Publish every row before settlement listeners can release the stored dispatcher.
    for (const record of records) {
      classify(record, true)
      owner.register(record)
      protocols.add(record.frame.protocol)
    }
    for (const protocol of protocols)
      owner.reconcile({
        protocol,
        read,
        writeVersion,
        pending: records.filter((record) => record.frame.protocol === protocol),
        absent: absent.filter(({ id }) => owner.status(id)?.protocol === protocol),
      })
    for (const scope of inventories) {
      owner.include(
        scope,
        [...protocols].flatMap((protocol) => owner.activeIDs(protocol)),
        [...protocols],
      )
      owner.seal(scope)
    }
    inventories.clear()
    for (const protocol of protocols)
      worker.request(protocol, () => candidatesForProtocol(protocol))
  }
  const admitRead = <T>(protocol: string, take: (budget: BatchBudget) => T) =>
    groupBatchFor(binding, key.groupID).schedule({
      source: JSON.stringify(['delivery-snapshot', key.incarnation, protocol]),
      kind: 'completion',
      signal: failureSignal,
      run: async (budget) => {
        assertRegistryDelivery(delivery)
        budget.begin()
        return take(budget)
      },
    })
  const advanceDeadPrefixes = async (protocol: string) => {
    for (const a of [...projections]) {
      if (!a.active) continue
      for (const captured of a.projection.coverage.capture([])) {
        const head = captured.prefix[0]
        if (
          head?.frame.protocol !== protocol ||
          head.state !== 'dead' ||
          (owner.status(head.frame.id) !== undefined && !owner.isSettled(head.frame.id))
        )
          continue
        const cursor = await track(a.started, async () => {
          await admitRead(protocol, (budget) => {
            budget.take()
          })
          assertRegistryDelivery(delivery)
          if (!a.active) return undefined
          return capability.read(key.groupID, (reads) =>
            reads.appCursor(key.incarnation, captured.topicID),
          )
        })
        if (cursor === undefined || !a.active || !a.projection.coverage.current(captured)) continue
        if (cursor !== captured.previous) {
          // Another projection may already have proved this prefix. Adopt only this capture's
          // covered members instead of retrying a stale previous cursor forever.
          if (
            cursor !== null &&
            (captured.previous === null || compareLogPositions(cursor, captured.previous) > 0)
          ) {
            const prefix = captured.prefix.filter(
              (member) => compareLogPositions(member.frame.position, cursor) <= 0,
            )
            const through = prefix.at(-1)?.frame.position
            if (through !== undefined) {
              const consumed = { ...captured, prefix, through }
              consumedBy(a, [consumed])
              a.projection.coverage.committed([], [consumed])
            }
          }
          continue
        }
        let version: number | undefined
        let capturedOnce = false
        let consumed = false
        const registration = bindAppCompletionCoverage(
          completionForEntry({ binding, capability, key, delivery }),
          {
            // One bounded canonical turn; a moved cursor is recaptured on a new executor turn.
            capture: () => {
              if (capturedOnce) return []
              capturedOnce = true
              return [copyStoredValue(captured)]
            },
            current: (coverage) => a.active && a.projection.coverage.current(coverage),
            committed(ids, coverage) {
              consumed = coverage.length > 0
              consumedBy(a, coverage)
              a.projection.coverage.committed(ids, coverage)
            },
          },
        )
        if (!registration) throw new TypeError('Missing dead-prefix completion binding')
        try {
          await track(a.started, () =>
            registration.advance(() => {
              version = capability.writeVersion(key.groupID)
            }),
          )
        } finally {
          registration.unbind()
        }
        if (version === undefined)
          throw new TypeError('Dead-prefix completion did not observe an admitted read')
        if (!consumed && version !== capability.writeVersion(key.groupID))
          throw new DeliverySnapshotPending()
      }
    }
  }
  const adapter: DeliveryAdapter = {
    failureSignal,
    snapshot: (protocol, known, read) =>
      registryDeliveryWork(delivery, async () => {
        const knownIDs = [
          ...new Set([
            ...known,
            ...(protocol === inventoryProtocol
              ? owner.protocols().flatMap((name) => owner.activeIDs(name))
              : owner.activeIDs(protocol)),
          ]),
        ]
        const needsReceipt = (id: string, present: Set<string>) => {
          const lifecycle = owner.status(id)?.lifecycle
          return !present.has(id) && lifecycle?.kind === 'active' && lifecycle.phase !== 'finishing'
        }
        const absentByID = new Map<string, 'delivered' | 'removed'>()
        let records: Array<PendingAppFrame> = []
        let writeVersion = -1
        const receiptIDs = [...knownIDs]
        let next = 0
        let first = true
        const admitSnapshot = async (candidates: ReadonlyArray<string>) => {
          const ids = await admitRead(protocol, (budget) => {
            budget.take() // Pending-list read.
            const ids: Array<string> = []
            for (const id of candidates) {
              if (!budget.take()) break
              ids.push(id)
            }
            return ids
          })
          if (ids.length > 0 || candidates.length === 0) return ids
          // A one-unit budget needs another admission before the same provider snapshot.
          return admitRead(protocol, (budget) => {
            const ids: Array<string> = []
            for (const id of candidates) {
              if (!budget.take()) break
              ids.push(id)
            }
            return ids
          })
        }
        do {
          // Each receipt batch carries its own pending snapshot and admitted version. A write
          // before the next root cannot invalidate all earlier progress and starve new rows.
          let ids = await admitSnapshot(receiptIDs.slice(next))
          next += ids.length
          if (first) await advanceDeadPrefixes(protocol)
          first = false
          let accepted = false
          for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
            if (attempt > 0) {
              const admitted = await admitSnapshot(ids)
              receiptIDs.splice(next, 0, ...ids.slice(admitted.length))
              ids = admitted
            }
            assertRegistryDelivery(delivery)
            const snapshot = await capability.read(key.groupID, async (reads) => {
              const writeVersion = capability.writeVersion(key.groupID)
              const records = await reads.pendingFrames(key.incarnation)
              const present = new Set(records.map((record) => record.frame.id))
              const absent: Array<{ id: string; outcome: 'delivered' | 'removed' }> = []
              for (const id of ids) {
                if (!needsReceipt(id, present)) continue
                const record = owner.record(id)
                const done = record ? await reads.appFrameDone(key.incarnation, record.frame) : null
                absent.push({ id, outcome: done === null ? 'removed' : 'delivered' })
              }
              return { records, writeVersion, absent }
            })
            assertRegistryDelivery(delivery)
            if (snapshot.writeVersion !== capability.writeVersion(key.groupID)) continue
            records = snapshot.records
            writeVersion = snapshot.writeVersion
            for (const { id, outcome } of snapshot.absent) absentByID.set(id, outcome)
            accepted = true
            break
          }
          if (!accepted) throw new DeliverySnapshotPending()
          const present = new Set(records.map((record) => record.frame.id))
          while (next < receiptIDs.length) {
            const id = receiptIDs[next]
            if (id !== undefined && needsReceipt(id, present)) break
            next++
          }
          if (next === receiptIDs.length) {
            // An earlier present row may have completed while a later batch was in flight.
            receiptIDs.push(
              ...knownIDs.filter((id) => needsReceipt(id, present) && !absentByID.has(id)),
            )
          }
        } while (next < receiptIDs.length)
        const present = new Set(records.map((record) => record.frame.id))
        const absent = knownIDs.flatMap((id) => {
          const outcome = absentByID.get(id)
          return needsReceipt(id, present) && outcome !== undefined ? [{ id, outcome }] : []
        })
        for (const missing of absent) {
          const debt = completionChecks.get(missing.id)
          if (debt === undefined || (owner.status(missing.id)?.revision ?? 0) > read) continue
          // Absence discharges dispatch, never the retained finishing obligations.
          delivery.committed({ key, ids: [missing.id], writeVersion }, [])
          missing.outcome = 'delivered'
          completionChecks.delete(missing.id)
        }
        for (const [id, debt] of completionChecks) {
          if (debt.record.frame.protocol === protocol && owner.isSettled(id))
            completionChecks.delete(id)
        }
        if (protocol === inventoryProtocol) inventory(records, read, writeVersion, absent)
        if (!available(protocol) && protocol !== inventoryProtocol) markWaiting(protocol)
        return {
          protocol,
          read,
          writeVersion,
          pending: records.filter((record) => record.frame.protocol === protocol),
          absent,
        }
      }),
    claim: (protocol, work) =>
      registryDeliveryWork(delivery, () =>
        withRegistryProtocolClaim({
          binding,
          key,
          protocol,
          work: async () => {
            assertRegistryDelivery(delivery)
            return await work()
          },
        }),
      ),
    deliver: (record) =>
      registryDeliveryWork(delivery, async () => {
        if (!sameKey(record.frame, key)) throw new TypeError('Delivery key mismatch')
        const source = sourceFor(record)
        const completes = dispatcher === undefined || dispatcherCompletes
        const selected =
          dispatcher ??
          (source === undefined
            ? undefined
            : (saved: PendingAppFrame) =>
                normaliseOpenedAppHandler({
                  deliver: source.handler ?? source.deliver,
                  completion: completionForEntry({ binding, capability, key, delivery }),
                  openedDeliveryContext: slot.context as OpenedDeliveryContext,
                }).deliver(saved))
        if (!selected) throw new Error('Missing opened delivery handler')
        waiting.delete(record.frame.protocol)
        for (const a of projections)
          if (projectionOwnership.get(a.projection)?.(record)) owe(record.frame.id, a)
        const id = record.frame.id
        const captured = capture()
        for (const { a, coverage } of captured)
          if (coverage.prefix.some((member) => sameFrame(member.frame, record.frame))) owe(id, a)
        completionChecks.set(
          id,
          finishDebtForRecord(
            record,
            captured.map((c) => c.coverage),
            generation,
          ),
        )
        if (dispatcher === undefined && source !== undefined) dispatchSources.set(id, source)
        try {
          await selected(copyStoredValue(record))
          if (!completes)
            await completionForEntry({ binding, capability, key, delivery }).complete([id])
        } finally {
          dispatchSources.delete(id)
        }
      }),
    finish: (debt) =>
      registryDeliveryWork(delivery, async () => {
        if (!sameKey(debt.key, key)) throw new TypeError('Finish key mismatch')
        for (;;) {
          assertRegistryDelivery(delivery)
          const revision = finishChanges.current()
          const captures = capture().map(({ a, coverage }) => ({
            attachment: a,
            coverage,
            current: (c: AppCompletionCoverage) => a.retained && a.projection.coverage.current(c),
          }))
          for (const { attachment, coverage } of captures)
            if (coverage.prefix.some((member) => sameFrame(member.frame, debt.record.frame)))
              owe(debt.id, attachment)
          const result = await reconstructCaptured({
            binding,
            capability,
            debt,
            captures,
            signal: failureSignal,
            beforeRead: () => assertRegistryDelivery(delivery),
          })
          if (result.kind === 'deferred') return { ...result, revision }
          if (result.kind === 'satisfied') {
            const owed = owedAcknowledgements.get(debt.id)
            for (const a of owed ?? []) {
              if (!a.active) continue
              // Satisfaction proves this debt only, never another consumed record's acknowledgement.
              await track(a.started, () => a.projection.committed([debt.id]))
              owed?.delete(a)
            }
            if (owed?.size === 0) owedAcknowledgements.delete(debt.id)
            completionChecks.delete(debt.id)
            return { kind: 'settled' }
          }
          // Each temporary completion registration owns exactly one projection's authority.
          const grouped = new Map<Attachment, Array<FinishCapture<Attachment>>>()
          for (const witnessed of result.coverage) {
            const values = grouped.get(witnessed.attachment) ?? []
            values.push(witnessed)
            grouped.set(witnessed.attachment, values)
          }
          for (const [attachment, witnesses] of grouped) {
            if (!attachment.active) continue
            const coverage = witnesses.map((witnessed) => witnessed.coverage)
            const completion = completionForEntry({ binding, capability, key, delivery })
            let consumed: Array<AppCompletionCoverage> = []
            let available = true
            const registration = bindAppCompletionCoverage(completion, {
              capture: () => (available ? copyStoredValue(coverage) : []),
              current: (c) => witnesses[0]?.current(c) === true,
              committed(_ids, committed) {
                available = false
                consumed = committed
                consumedBy(attachment, committed)
              },
            })
            if (!registration) throw new TypeError('Missing finishing coverage binding')
            try {
              const root = registration.advance()
              attachment.started.add(root)
              void root.then(
                () => attachment.started.delete(root),
                () => attachment.started.delete(root),
              )
              await root
            } finally {
              registration.unbind()
            }
            if (attachment.active && consumed.length > 0) {
              const ids = [
                ...new Set(consumed.flatMap((c) => c.prefix.map((member) => member.frame.id))),
              ]
              attachment.projection.coverage.committed(ids, consumed)
            }
          }
        }
      }),
    dispatchRetry(protocol, selectedID) {
      const ids = owner.activeIDs(protocol)
      const head =
        selectedID ??
        ids.find((id) => {
          const work = owner.status(id)?.lifecycle
          return work?.kind === 'active' && work.phase !== 'finishing'
        }) ??
        ids[0]
      const stored = head === undefined ? storedPolicy : storedRecords.has(head)
      return stored ? { initialMs: 100, maxMs: 15_000 } : { initialMs: 1000, maxMs: 60_000 }
    },
    waitingDelay(protocol) {
      const undispatched = owner.activeIDs(protocol).some((id) => {
        const work = owner.status(id)?.lifecycle
        return work?.kind === 'active' && work.phase !== 'finishing'
      })
      if (protocol === inventoryProtocol || !undispatched) {
        waiting.delete(protocol)
        return undefined
      }
      if (available(protocol)) {
        const state = waiting.get(protocol) ?? { delay: 100, reported: false }
        waiting.set(protocol, state)
        // Eligibility may change without a notification in the claim-release window.
        // Keep the turn alive until this waiting protocol actually dispatches.
        const delay = state.availableDelay ?? 100
        state.availableDelay = Math.min(1000, delay * 2)
        return delay
      }
      const state = markWaiting(protocol)
      state.availableDelay = undefined
      const delay = state.delay
      if (!state.reported) {
        state.reported = true
        try {
          report('Stored app delivery waiting for an opened handler', { protocol })
        } catch {}
      }
      state.delay = getRetryDelay(
        {
          maxAttempts: 1,
          backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
        },
        2,
      )
      return delay
    },
    finishRevision: () => finishChanges.current(),
    waitForFinishChange: (after, signal) => finishChanges.wait(after, signal),
  }
  const worker = createDeliveryExecutor({
    owner,
    adapter,
    now: () => Date.now(),
    retry: {
      dispatchInitialMs: 100,
      dispatchMaxMs: 15_000,
      finishInitialMs: 100,
      finishMaxMs: 15_000,
    },
  })
  const executor: DeliveryExecutor = {
    ...worker,
    request(protocol, _candidates) {
      protocols.add(protocol)
      if (serviceOf(delivery).active)
        worker.request(protocol, () => candidatesForProtocol(protocol))
    },
  }
  const delivery: RegistryDelivery = {
    generation,
    owner,
    executor,
    failureSignal,
    finishChanges,
    activate() {
      assertRegistryDelivery(delivery)
      serviceOf(delivery).active = true
    },
    setDispatcher(deliver, completes = false) {
      // Bootstrap can install the private candidate before publication opens provider admission.
      const s = serviceOf(delivery)
      if (owner.isFailed() || (s.published && slot.current !== delivery))
        throw new DeliveryGenerationRetiredError(key, generation)
      dispatcher = deliver
      dispatcherCompletes = completes
      // A stored dispatcher is usable before handoff joins an already admitted live body.
      storedPolicy = true
      waiting.clear()
      worker.retryNow()
    },
    attachProjection(projection) {
      assertRegistryDelivery(delivery)
      if (projection.generation !== generation)
        throw new TypeError('Projection service generation mismatch')
      const a: Attachment = {
        projection,
        active: true,
        retained: true,
        unsubscribe: () => {},
        unbind: () => {},
        started: new Set(),
      }
      const changed = () => {
        if (
          a.active &&
          !owner.isFailed() &&
          (!serviceOf(delivery).published || slot.current === delivery)
        ) {
          finishChanges.changed()
          for (const [protocol, state] of waiting)
            if (available(protocol)) {
              state.delay = 100
              state.availableDelay = undefined
              worker.retryNow(protocol)
            }
          // Dead opened occurrences have cursor work even when no pending row was created.
          // Request that protocol's existing executor; provider admission stays under its claim.
          if (serviceOf(delivery).active)
            for (const coverage of projection.coverage.capture([])) {
              const head = coverage.prefix[0]
              if (head !== undefined && head.state === 'dead')
                executor.request(head.frame.protocol, () =>
                  candidatesForProtocol(head.frame.protocol),
                )
            }
        }
      }
      try {
        a.unsubscribe = projection.subscribeFinishChanges(changed)
        projections.add(a)
        const registration = bindAppCompletionCoverage(
          completionForEntry({ binding, capability, key, delivery }),
          {
            capture: (ids) => {
              if (!projections.has(a)) return []
              const captured = projection.coverage.capture(ids)
              for (const coverage of captured)
                for (const member of coverage.prefix) owe(member.frame.id, a)
              return captured
            },
            current: (coverage) => a.retained && projection.coverage.current(coverage),
            committed: (ids, coverage) => {
              if (a.active) {
                consumedBy(a, coverage)
                projection.coverage.committed(ids, coverage)
              }
            },
          },
        )
        if (!registration) throw new TypeError('Missing projection completion binding')
        a.unbind = registration.unbind
        // Validate after subscribing; finishing recaptures instead of retaining this initial view.
        projection.coverage.capture([])
        changed()
        return () => detach(a)
      } catch (error) {
        void detach(a).catch(() => {})
        throw error
      }
    },
    committed(proof, debts) {
      assertRegistryDelivery(delivery)
      if (!sameKey(proof.key, key)) throw new TypeError('Completion proof key mismatch')
      if (serviceOf(delivery).active) {
        const obligations = debts.map((debt) => ({
          ...debt,
          coverage: [...debt.coverage, ...(completionChecks.get(debt.id)?.coverage ?? [])],
        }))
        for (const id of proof.ids) {
          const debt = completionChecks.get(id)
          if (debt && !obligations.some((d) => d.id === id))
            obligations.push({ ...debt, coverage: [...debt.coverage] })
        }
        for (const debt of obligations)
          for (const a of projections)
            if (projectionOwnership.get(a.projection)?.(debt.record)) owe(debt.id, a)
        owner.completionCommitted(proof, obligations)
        for (const debt of obligations) {
          protocols.add(debt.record.frame.protocol)
          executor.request(debt.record.frame.protocol, () =>
            candidatesForProtocol(debt.record.frame.protocol),
          )
          worker.retryNow(debt.record.frame.protocol)
        }
      }
      finishChanges.changed()
    },
  }
  function detach(a: Attachment): Promise<void> {
    if (a.detached) return a.detached
    const done = defer<void>()
    a.detached = done.promise
    a.active = false
    projections.delete(a)
    for (const [id, owners] of owedAcknowledgements) {
      owners.delete(a)
      if (owners.size === 0) owedAcknowledgements.delete(id)
    }
    let failure: { error: unknown } | null = null
    try {
      a.unsubscribe()
    } catch (error) {
      failure = { error }
    }
    try {
      a.projection.revoke()
    } catch (error) {
      failure ??= { error }
    }
    finishChanges.changed()
    void (async () => {
      // An admitted source completion can still own a captured cursor write.
      try {
        await a.projection.joinStarted()
      } catch (error) {
        failure ??= { error }
      }
      await join(a.started)
      a.retained = false
      a.unbind()
      finishChanges.changed()
      if (failure !== null) throw failure.error
    })().then(done.resolve, done.reject)
    return done.promise
  }
  function releaseStoredDispatcher(): void {
    if (
      !storedSessionRequested ||
      owner.isFailed() ||
      storedJoins !== 0 ||
      storedHandoffs !== 0 ||
      inventories.size !== 0 ||
      [...protocols].some((protocol) => owner.activeIDs(protocol).length !== 0)
    )
      return
    if (owner.snapshot().discovery.some((entry) => entry.failure !== null)) return
    // A completed drain releases its override; rejected health joins retain record/discovery debt.
    dispatcher = undefined
    dispatcherCompletes = false
    storedPolicy = false
    storedSessionRequested = false
    waiting.clear()
    if (slot.current === delivery) slot.installDispatcher = undefined
  }
  const reportStall = (error: unknown): void => {
    if (!serviceOf(delivery).active) return
    try {
      report('Stored app delivery stalled; retrying', error)
    } catch {}
  }
  owner.subscribe((event) => {
    if (event.change === 'settled') releaseStoredDispatcher()
    if (event.failure !== null) reportStall(event.failure.error)
  })
  owner.subscribeDiscovery((event) => {
    if (event.failure !== null) reportStall(event.failure.error)
    else releaseStoredDispatcher()
  })
  services.set(delivery, {
    binding,
    key,
    capability,
    slot,
    active: false,
    published: false,
    adapter,
    started,
    projections,
    detachBindings: new Set(),
    holdDispatcher() {
      storedHandoffs++
      let held = true
      return () => {
        if (!held) return
        held = false
        storedHandoffs--
        releaseStoredDispatcher()
      }
    },
    requestStored() {
      assertRegistryDelivery(delivery)
      storedPolicy = true
      storedSessionRequested = true
      const scope = owner.scope(
        [...protocols].flatMap((protocol) => owner.activeIDs(protocol)),
        [inventoryProtocol, ...protocols],
      )
      for (const protocol of protocols) if (!available(protocol)) markWaiting(protocol)
      inventories.add(scope)
      worker.request(inventoryProtocol, () => [])
      storedJoins++
      const joining = owner.join(scope)
      void joining
        .finally(() => {
          inventories.delete(scope)
          storedJoins--
          releaseStoredDispatcher()
        })
        .catch(() => {})
      return joining
    },
    storedRecords,
    inheritedLiveRecords,
    completionChecks,
    dispatchSources,
    owedAcknowledgements,
  })
  const fail = (error: unknown) => {
    owner.fail(error)
    finishChanges.close(error)
    for (const detach of [...serviceOf(delivery).detachBindings]) detach()
    for (const a of [...projections]) void track(started, () => detach(a)).catch(() => {})
  }
  onAbort(failureSignal, () => fail(failureSignal?.reason))
  const terminal = owner.scope([], [])
  void owner.join(terminal).catch(fail)
  return Object.freeze(delivery)
}
export function registryDeliveryForEntry<TTx extends GroupTransaction>(params: {
  binding: object
  capability: EntryCapability<TTx>
  key: GroupKey
}): RegistryDelivery {
  const slot = registryDeliverySlot(params.binding, params.key)
  if (slot.current) return slot.current
  const delivery = construct(params, slot)
  slot.current = delivery
  serviceOf(delivery).published = true
  return delivery
}
export function createRegistryOpenedBinding<TTx extends GroupTransaction>(params: {
  binding: object
  key: GroupKey
  capability: EntryCapability<TTx>
  delivery: RegistryDelivery
}): RegistryOpenedDeliveryBinding {
  const { binding, capability, delivery } = params
  const s = serviceOf(delivery)
  assertRegistryDeliveryAuthority(delivery, params)
  const key = Object.freeze({ ...s.key })
  const completion = completionForEntry({ binding, capability, key, delivery })
  return Object.freeze({
    key,
    generation: delivery.generation,
    failureSignal: delivery.failureSignal,
    delivery: Object.freeze({ owner: delivery.owner, executor: delivery.executor }),
    completion,
    list: () =>
      registryDeliveryWork(delivery, () =>
        capability.read(key.groupID, (reads) => reads.pendingFrames(key.incarnation)),
      ),
    complete: (id: string) => registryDeliveryWork(delivery, () => completion.complete([id])),
    claim: (record: PendingAppFrame, work: () => Promise<void>) =>
      registryDeliveryWork(delivery, () =>
        registryDeliveryAdapter(delivery).claim(record.frame.protocol, async () => {
          if (!sameKey(record.frame, key)) throw new TypeError('Delivery key mismatch')
          const saved = await capability.read(key.groupID, (reads) =>
            reads.appFrame(key.incarnation, record.frame.id),
          )
          assertRegistryDelivery(delivery)
          if (saved.pending === null) return false
          if (!sameFrame(saved.pending.frame, record.frame))
            throw new TypeError('Delivery occurrence mismatch')
          await work()
          return true
        }),
      ),
    attach(context: OpenedDeliveryContext, source: Parameters<OpenedDeliveryBinding['attach']>[1]) {
      assertRegistryDelivery(delivery)
      requireOpenedDeliveryContext(context)
      if (s.slot.context !== undefined && s.slot.context !== context)
        throw new TypeError('Opened delivery requires the shared coordinator context')
      s.slot.context = context
      s.slot.sources.add(source)
      let detachProjection: () => Promise<void>
      try {
        for (const protocol of delivery.owner.protocols())
          for (const id of delivery.owner.activeIDs(protocol)) {
            if (s.storedRecords.has(id) || s.inheritedLiveRecords.has(id)) continue
            const record = delivery.owner.record(id)
            if (record && source.owns?.(record) !== false && source.restored?.(record) === true)
              s.storedRecords.add(id)
          }
        const projection: DeliveryProjection = {
          generation: delivery.generation,
          coverage: source.coverage ?? {
            capture: () => [],
            current: () => false,
            committed: () => {},
          },
          subscribeFinishChanges: source.subscribeFinishChanges ?? (() => () => {}),
          committed: async (ids) => {
            for (const id of ids) await source.completed(id)
          },
          joinStarted: source.joinStarted ?? (async () => {}),
          revoke: source.revoke ?? (() => {}),
        }
        projectionOwnership.set(projection, source.owns ?? (() => true))
        detachProjection = delivery.attachProjection(projection)
      } catch (error) {
        s.slot.sources.delete(source)
        throw error
      }
      delivery.executor.retryNow()
      let detached: Promise<void> | undefined
      const detach = (): Promise<void> => {
        if (detached === undefined) {
          s.detachBindings.delete(detach)
          s.slot.sources.delete(source)
          detached = detachProjection()
          void detached.catch(() => {})
          delivery.executor.retryNow()
        }
        return detached
      }
      s.detachBindings.add(detach)
      return detach
    },
  })
}
export function publishRegistryOpenedBindings(params: {
  binding: object
  key: GroupKey
  expected: RegistryDelivery
  replacement: RegistryDelivery
}): void {
  const slot = registryDeliverySlot(params.binding, params.key)
  const s = serviceOf(params.replacement)
  if (s.binding !== params.binding || !sameKey(s.key, params.key) || s.slot !== slot)
    throw new TypeError('Replacement binding mismatch')
  if (s.published || params.replacement.owner.isFailed())
    throw new TypeError('Delivery replacement CAS requires an unpublished healthy service')
  const candidates = liveRegistryOpenedFacades(params.binding, params.key).map((pending) => ({
    pending,
    binding: createRegistryOpenedBinding({
      ...params,
      capability: s.capability,
      delivery: params.replacement,
    }),
  }))
  if (slot.current !== params.expected || slot.current.generation !== params.expected.generation)
    throw new TypeError('Delivery replacement CAS failed')
  for (const detach of [...serviceOf(params.expected).detachBindings]) detach()
  slot.sources.clear()
  slot.publication++
  slot.current = params.replacement
  s.published = true
  for (const candidate of candidates) bindOpenedDelivery(candidate.pending, candidate.binding)
}
export function replaceRegistryDeliveryForEntry<TTx extends GroupTransaction>(params: {
  binding: object
  key: GroupKey
  expected: RegistryDelivery
  capability: EntryCapability<TTx>
  context: OpenedDeliveryContext
}): Promise<RegistryDelivery> {
  const slot = registryDeliverySlot(params.binding, params.key)
  const old = serviceOf(params.expected)
  const capabilityOwner = entryClockOwner(params.capability)
  if (
    (capabilityOwner !== params.capability && capabilityOwner !== params.binding) ||
    old.binding !== params.binding ||
    !sameKey(old.key, params.key) ||
    slot.context !== params.context ||
    !params.expected.owner.isFailed() ||
    params.capability.failureSignal?.aborted ||
    slot.current !== params.expected
  )
    return Promise.reject(new TypeError('Delivery replacement refused'))
  if (slot.replacement) return slot.replacement
  let candidate: RegistryDelivery | undefined
  const work = (async () => {
    const scope = params.expected.executor.admitted()
    await params.expected.executor.joinOwnership(scope)
    await join(old.started)
    await Promise.allSettled([...slot.lanes.values()])
    if (params.capability.failureSignal?.aborted) throw new TypeError('Replacement signal aborted')
    old.owedAcknowledgements.clear()
    const replacement = construct(params, slot)
    candidate = replacement
    const fresh = serviceOf(replacement)
    // Hydration has one pending-list read and one bounded row/receipt read per old active record.
    // Reconstruction itself is scheduled and budgeted separately; hydration never retries this pass.
    const pending = await params.capability.read(params.key.groupID, (reads) =>
      reads.pendingFrames(params.key.incarnation),
    )
    for (const record of pending) {
      const id = record.frame.id
      if (old.storedRecords.has(id)) fresh.storedRecords.add(id)
      else if (params.expected.owner.status(id)?.lifecycle.kind === 'active')
        fresh.inheritedLiveRecords.add(id)
      else fresh.storedRecords.add(id)
      replacement.owner.register(record)
    }
    for (const record of params.expected.owner.snapshot().records) {
      if (record.lifecycle.kind !== 'active') continue
      const debt =
        record.lifecycle.finishDebt ??
        old.completionChecks.get(record.id) ??
        finishDebtForRecord(record.record, [], params.expected.generation)
      const saved = await params.capability.read(params.key.groupID, async (reads) => ({
        ...(await reads.appFrame(params.key.incarnation, debt.id)),
        done: await reads.appFrameDone(params.key.incarnation, debt.record.frame),
      }))
      if (
        saved.done !== null &&
        (saved.done.frameID !== debt.id ||
          saved.done.topicID !== debt.topicID ||
          saved.done.position !== debt.record.frame.position)
      )
        throw new TypeError('Replacement receipt identity mismatch')
      const identity = saved.pending?.frame ?? saved.poison?.frame
      if (identity && !sameFrame(identity, debt.record.frame))
        throw new TypeError('Replacement debt identity mismatch')
      if (saved.pending !== null && !sameStoredValue(saved.pending, debt.record))
        throw new TypeError('Replacement debt record changed')
      if (saved.pending !== null && record.lifecycle.finishDebt === null) continue
      const reconstruction = await reconstructCaptured({
        binding: params.binding,
        capability: params.capability,
        debt,
        captures: [],
        signal: replacement.failureSignal,
        beforeRead: () => {
          if (replacement.owner.isFailed())
            throw new DeliveryGenerationRetiredError(params.key, replacement.generation)
        },
      })
      if (reconstruction.kind === 'satisfied') {
        const proof = { key: params.key, ids: [debt.id], writeVersion: reconstruction.writeVersion }
        replacement.owner.register(debt.record)
        if (saved.done !== null) replacement.owner.completionCommitted(proof, [])
        else replacement.owner.removeCommitted({ ...proof, reason: 'removed' })
        continue
      }
      replacement.owner.completionCommitted(
        {
          key: params.key,
          ids: [debt.id],
          writeVersion: params.capability.writeVersion(params.key.groupID),
        },
        [{ ...debt, sourceGeneration: null }],
      )
    }
    completionForEntry({ ...params, delivery: replacement })
    slot.installDispatcher?.(replacement, params.capability)
    fresh.active = old.active
    // Legacy claims may arrive during hydration; publication must join those too.
    while (slot.lanes.size > 0) await Promise.allSettled([...slot.lanes.values()])
    if (replacement.owner.isFailed() || replacement.failureSignal?.aborted)
      throw new TypeError('Replacement signal aborted')
    publishRegistryOpenedBindings({ ...params, replacement })
    return replacement
  })()
  slot.replacement = work
  void work.then(
    () => {
      if (slot.replacement === work) slot.replacement = undefined
    },
    (error: unknown) => {
      candidate?.owner.fail(error)
      if (slot.replacement === work) slot.replacement = undefined
    },
  )
  return work
}
