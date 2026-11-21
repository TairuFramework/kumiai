import {
  type AppCompletionCoverage,
  type AppCompletionCoverageSource,
  bindAppCompletionCoverage,
  bindOpenedDelivery,
  type CompletionProof,
  compareLogPositions,
  createDeliveryExecutor,
  createFinishChanges,
  createRecordDeliveryOwner,
  type DeliveryAdapter,
  type DeliveryExecutor,
  type FinishChanges,
  type FinishDebt,
  type HandlerCompletion,
  type OpenedDeliveryBinding,
  type OpenedDeliveryContext,
  type RecordDeliveryOwner,
  requireOpenedDeliveryContext,
} from '@kumiai/rpc'
import { defer, onAbort } from '@sozai/async'

import type { EntryCapability, EntryReads } from './entry-capability.js'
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
  setDispatcher(deliver: (record: PendingAppFrame) => Promise<void>): void
  attachProjection(projection: DeliveryProjection): () => Promise<void>
  committed(proof: CompletionProof, debts: ReadonlyArray<FinishDebt>): void
}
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
  facades: Set<PendingAppFrames>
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
  detachBindings: Set<() => void>
}
const slots = new WeakMap<object, Map<string, Slot>>()
const services = new WeakMap<RegistryDelivery, Service>()
export function registryDeliverySlot(binding: object, key: GroupKey): Slot {
  let groups = slots.get(binding)
  if (!groups) {
    groups = new Map()
    slots.set(binding, groups)
  }
  const id = JSON.stringify([key.groupID, key.incarnation])
  let slot = groups.get(id)
  if (!slot) {
    slot = { lanes: new Map(), sources: new Set(), facades: new Set(), nextGeneration: 0 }
    groups.set(id, slot)
  }
  return slot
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

async function reconstruct(
  reads: Pick<EntryReads, 'appFrame' | 'appFrameDone' | 'appCursor'>,
  debt: FinishDebt,
  captures: ReadonlyArray<AppCompletionCoverage>,
  current: (capture: AppCompletionCoverage) => boolean,
  writeVersion: number,
): Promise<ReconstructedFinish> {
  const key = debt.key
  if (
    !sameKey(key, debt.record.frame) ||
    debt.id !== debt.record.frame.id ||
    debt.topicID !== debt.record.frame.topicID
  )
    throw new TypeError('Finish debt identity mismatch')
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
  const ready: Array<AppCompletionCoverage> = []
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
    for (const capture of captures) {
      if (
        !sameKey(capture.key, key) ||
        capture.topicID !== topicID ||
        capture.previous !== after ||
        capture.through === null ||
        !current(capture)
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
        const row = await reads.appFrame(key.incarnation, frame.id)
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
        if (!current(capture)) break
        prefix.push({ ...copyStoredValue(member), state: terminal ? 'completed' : 'dead' })
        previous = frame.position
        if (frame.position === capture.through) break
      }
      if (prefix.length > 0 && current(capture)) {
        ready.push({
          ...copyStoredValue(capture),
          prefix,
          through: prefix.at(-1)?.frame.position ?? null,
        })
        break
      }
    }
  }
  if (ready.length > 0) return { kind: 'ready', coverage: ready, writeVersion }
  if (deferred) return deferred
  return { kind: 'satisfied', writeVersion }
}
export async function reconstructFinishCoverage<TTx extends GroupTransaction>(params: {
  capability: EntryCapability<TTx>
  debt: FinishDebt
  captures: ReadonlyArray<AppCompletionCoverage>
  current: (capture: AppCompletionCoverage) => boolean
}): Promise<ReconstructedFinish> {
  for (;;) {
    const before = params.capability.writeVersion(params.debt.key.groupID)
    const result = await params.capability.read(params.debt.key.groupID, (reads) =>
      reconstruct(reads, params.debt, params.captures, params.current, before),
    )
    if (before === params.capability.writeVersion(params.debt.key.groupID)) return result
  }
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
  const owner = createRecordDeliveryOwner(key)
  const finishChanges = createFinishChanges(generation)
  let dispatcher: ((record: PendingAppFrame) => Promise<void>) | undefined
  const projections = new Set<Attachment>()
  const started = new Set<Promise<unknown>>()
  // Keep data, never peer retry closures, until authoritative completion classification.
  const completionChecks = new Map<string, FinishDebt>()
  const capture = () =>
    [...projections]
      .filter((a) => a.active)
      .flatMap((a) =>
        a.projection.coverage
          .capture([])
          .map((coverage) => ({ a, coverage: copyStoredValue(coverage) })),
      )
  const adapter: DeliveryAdapter = {
    failureSignal,
    snapshot: (protocol, known, read) =>
      registryDeliveryWork(delivery, async () => {
        for (;;) {
          const writeVersion = capability.writeVersion(key.groupID)
          const result = await capability.read(key.groupID, async (reads) => {
            const pending = await reads.pendingFrames(key.incarnation)
            const present = new Set(pending.map((r) => r.frame.id))
            const absent: Array<{ id: string; outcome: 'delivered' | 'removed' }> = []
            for (const id of known) {
              if (present.has(id)) continue
              const record = owner.record(id)
              const done = record ? await reads.appFrameDone(key.incarnation, record.frame) : null
              absent.push({ id, outcome: done === null ? 'removed' : 'delivered' })
            }
            return {
              protocol,
              read,
              writeVersion,
              pending: pending.filter((r) => r.frame.protocol === protocol),
              absent,
            }
          })
          for (const absent of result.absent) {
            const debt = completionChecks.get(absent.id)
            if (debt === undefined) continue
            // Classifies a removed row; missing-ID completion does not retry coverage advancement.
            await completionForEntry({ binding, capability, key, delivery }).complete([absent.id])
            delivery.committed(
              { key, ids: [absent.id], writeVersion: capability.writeVersion(key.groupID) },
              [debt],
            )
            absent.outcome = 'delivered'
            completionChecks.delete(absent.id)
          }
          for (const [id, debt] of completionChecks) {
            if (
              debt.record.frame.protocol === protocol &&
              owner.status(id)?.lifecycle.kind === 'settled'
            )
              completionChecks.delete(id)
          }
          if (writeVersion === capability.writeVersion(key.groupID)) return result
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
        if (!dispatcher) throw new Error('Missing opened delivery handler')
        const id = record.frame.id
        completionChecks.set(
          id,
          finishDebtForRecord(
            record,
            capture().map((c) => c.coverage),
            generation,
          ),
        )
        await dispatcher(copyStoredValue(record))
        await completionForEntry({ binding, capability, key, delivery }).complete([id])
        const debt = completionChecks.get(id)
        if (debt !== undefined)
          delivery.committed(
            { key, ids: [id], writeVersion: capability.writeVersion(key.groupID) },
            [debt],
          )
      }),
    finish: (debt) =>
      registryDeliveryWork(delivery, async () => {
        if (!sameKey(debt.key, key)) throw new TypeError('Finish key mismatch')
        for (;;) {
          assertRegistryDelivery(delivery)
          const revision = finishChanges.current()
          const captures = capture()
          const current = (c: AppCompletionCoverage) =>
            captures.some(
              ({ a, coverage }) =>
                a.active &&
                coverage.generation === c.generation &&
                coverage.topicID === c.topicID &&
                a.projection.coverage.current(c),
            )
          const result = await reconstructFinishCoverage({
            capability,
            debt,
            captures: captures.map(({ coverage }) => coverage),
            current,
          })
          if (result.kind === 'deferred') return { ...result, revision }
          if (result.kind === 'satisfied') {
            for (const a of [...projections])
              if (a.active) await track(a.started, () => a.projection.committed([debt.id]))
            completionChecks.delete(debt.id)
            return { kind: 'settled' }
          }
          // Reuse completion's staging budget and transactional cursor/row rechecks.
          const completion = completionForEntry({ binding, capability, key, delivery })
          let consumed: Array<AppCompletionCoverage> = []
          let available = true
          const registration = bindAppCompletionCoverage(completion, {
            capture: () => (available ? copyStoredValue([...result.coverage]) : []),
            current,
            committed(_ids, coverage) {
              available = false
              consumed = coverage
            },
          })
          if (!registration) throw new TypeError('Missing finishing coverage binding')
          try {
            const root = registration.advance()
            for (const { a } of captures) {
              a.started.add(root)
              void root.then(
                () => a.started.delete(root),
                () => a.started.delete(root),
              )
            }
            await root
          } finally {
            registration.unbind()
          }
          for (const { a } of captures)
            if (a.active) a.projection.coverage.committed([debt.id], consumed)
        }
      }),
    finishRevision: () => finishChanges.current(),
    waitForFinishChange: (after, signal) => finishChanges.wait(after, signal),
  }
  const worker = createDeliveryExecutor({
    owner,
    adapter,
    now: Date.now,
    retry: {
      dispatchInitialMs: 100,
      dispatchMaxMs: 15_000,
      finishInitialMs: 100,
      finishMaxMs: 15_000,
    },
  })
  const executor: DeliveryExecutor = {
    ...worker,
    request(protocol, candidates) {
      if (serviceOf(delivery).active) worker.request(protocol, candidates)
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
    setDispatcher(deliver) {
      // Bootstrap can install the private candidate before publication opens provider admission.
      const s = serviceOf(delivery)
      if (owner.isFailed() || (s.published && slot.current !== delivery))
        throw new DeliveryGenerationRetiredError(key, generation)
      dispatcher = deliver
    },
    attachProjection(projection) {
      assertRegistryDelivery(delivery)
      if (projection.generation !== generation)
        throw new TypeError('Projection service generation mismatch')
      const a: Attachment = {
        projection,
        active: true,
        unsubscribe: () => {},
        unbind: () => {},
        started: new Set(),
      }
      const changed = () => {
        if (
          a.active &&
          !owner.isFailed() &&
          (!serviceOf(delivery).published || slot.current === delivery)
        )
          finishChanges.changed()
      }
      a.unsubscribe = projection.subscribeFinishChanges(changed)
      projections.add(a)
      const registration = bindAppCompletionCoverage(
        completionForEntry({ binding, capability, key, delivery }),
        {
          capture: (ids) => (a.active ? projection.coverage.capture(ids) : []),
          current: (coverage) => a.active && projection.coverage.current(coverage),
          committed: (ids, coverage) => {
            if (a.active) projection.coverage.committed(ids, coverage)
          },
        },
      )
      if (!registration) throw new TypeError('Missing projection completion binding')
      a.unbind = registration.unbind
      projection.coverage.capture([])
      changed()
      return () => detach(a)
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
        owner.completionCommitted(proof, obligations)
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
    a.unbind()
    finishChanges.changed()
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
    void (async () => {
      await join(a.started)
      try {
        await a.projection.joinStarted()
      } catch (error) {
        failure ??= { error }
      }
      if (failure !== null) throw failure.error
    })().then(done.resolve, done.reject)
    return done.promise
  }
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
  return Object.freeze(delivery)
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
    list: () =>
      registryDeliveryWork(delivery, () =>
        capability.read(key.groupID, (reads) => reads.pendingFrames(key.incarnation)),
      ),
    complete: (id: string) => registryDeliveryWork(delivery, () => completion.complete([id])),
    claim: (record: PendingAppFrame, work: () => Promise<void>) =>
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
    attach(context: OpenedDeliveryContext, source: Parameters<OpenedDeliveryBinding['attach']>[1]) {
      assertRegistryDelivery(delivery)
      requireOpenedDeliveryContext(context)
      if (s.slot.context !== undefined && s.slot.context !== context)
        throw new TypeError('Opened delivery requires the shared coordinator context')
      s.slot.context = context
      s.slot.sources.add(source)
      let attached = true
      const detach = () => {
        if (attached) {
          attached = false
          s.detachBindings.delete(detach)
          s.slot.sources.delete(source)
        }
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
  const candidates = [...slot.facades].map((pending) => ({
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
  if (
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
    const replacement = construct(params, slot)
    candidate = replacement
    const fresh = serviceOf(replacement)
    const pending = await params.capability.read(params.key.groupID, (reads) =>
      reads.pendingFrames(params.key.incarnation),
    )
    for (const record of pending) replacement.owner.register(record)
    for (const record of params.expected.owner.snapshot().records) {
      const debt = record.lifecycle.kind === 'active' ? record.lifecycle.finishDebt : null
      if (!debt) continue
      const saved = await params.capability.read(params.key.groupID, (reads) =>
        reads.appFrame(params.key.incarnation, debt.id),
      )
      const identity = saved.pending?.frame ?? saved.poison?.frame
      if (identity && !sameFrame(identity, debt.record.frame))
        throw new TypeError('Replacement debt identity mismatch')
      if (saved.pending !== null && !sameStoredValue(saved.pending, debt.record))
        throw new TypeError('Replacement debt record changed')
      await reconstructFinishCoverage({
        capability: params.capability,
        debt,
        captures: [],
        current: () => false,
      })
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
