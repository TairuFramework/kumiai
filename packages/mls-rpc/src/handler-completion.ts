import {
  type AppCompletionCoverage,
  type AppCompletionCoverageSource,
  type BatchBudget,
  bindDurableClock,
  DeliveryAttemptStopped,
  type FinishDebt,
  type HandlerCompletion,
  registerAppCompletionCoverage,
  sortPendingAppFrames,
} from '@kumiai/rpc'
import { getReporter } from '@sozai/log'

import { groupDurableVersion } from './durable-clock.js'
import {
  coordinatorBinding,
  type EntryCapability,
  type EntryReads,
  entryCapability,
} from './entry-capability.js'
import { groupBatchFor } from './group-batch-binding.js'
import { copyStoredValue, sameStoredValue } from './memory-incarnation-stores.js'
import { GroupStateConflictError } from './persistence-errors.js'
import type {
  AppPoisonRecord,
  GroupKey,
  GroupPersistence,
  GroupStores,
  GroupTransaction,
  PendingAppFrame,
  PreOpenAppFrameRef,
} from './persistence-types.js'
import {
  assertRegistryDelivery,
  assertRegistryDeliveryAuthority,
  DeliveryGenerationRetiredError,
  finishDebtForRecord,
  installRegistryCompletionFactory,
  isRegistryDeliveryActive,
  type RegistryDelivery,
  registryDeliveryForEntry,
  registryDeliverySourceStopped,
  registryDeliveryWork,
} from './record-delivery-adapter.js'

type Registration = { source: AppCompletionCoverageSource; active: boolean }
type Capture = { registration: Registration; coverage: AppCompletionCoverage }
type Saved = { pending: PendingAppFrame | null; poison: AppPoisonRecord | null }
type Staged = {
  saved: Map<string, Saved>
  records: Array<PendingAppFrame>
  consumed: Array<Capture>
  remaining: Array<string>
}
class NoCompletion extends Error {
  remaining: Array<string>
  constructor(params: { remaining: Array<string> }) {
    super()
    this.remaining = params.remaining
  }
}
class CoverageMoved extends Error {}
/** One turn's sentinels: catches recognise only these instances, never a retained one. */
type Sentinels = { none?: NoCompletion; moved?: CoverageMoved }
const services = new WeakMap<RegistryDelivery, unknown>()
function occurrence(frame: PreOpenAppFrameRef): string {
  return JSON.stringify([
    frame.groupID,
    frame.incarnation,
    frame.topicID,
    frame.segment,
    frame.position,
    frame.id,
    frame.protocol,
  ])
}
function sameKey(a: GroupKey, b: GroupKey): boolean {
  return a.groupID === b.groupID && a.incarnation === b.incarnation
}
function frameOf(saved: Saved): PreOpenAppFrameRef | undefined {
  return saved.pending?.frame ?? saved.poison?.frame
}

export function createHandlerCompletion<TTx extends GroupTransaction>(params: {
  persistence: GroupPersistence<TTx>
  key: GroupKey
}): HandlerCompletion<TTx> {
  const capability = entryCapability(params.persistence)
  const binding = coordinatorBinding(params.persistence)
  if (capability === null || binding === null)
    throw new GroupStateConflictError('Completion requires registered entry capability')
  return handlerCompletionForEntry({ capability, binding, key: params.key })
}

/** Completion uses sealed pending/cursor storage independently of source admission. */
export function handlerCompletionForEntry<TTx extends GroupTransaction>(params: {
  capability: EntryCapability<TTx>
  binding: object
  key: GroupKey
}): HandlerCompletion<TTx> {
  return handlerCompletionForGeneration({ ...params, delivery: registryDeliveryForEntry(params) })
}

/** Internal generation injection never appears on the package's public completion factory. */
export function handlerCompletionForGeneration<TTx extends GroupTransaction>(params: {
  capability: EntryCapability<TTx>
  binding: object
  key: GroupKey
  delivery: RegistryDelivery
}): HandlerCompletion<TTx> {
  const { capability, binding } = params
  const key = { ...params.key }
  const delivery = params.delivery
  const failureSignal = delivery.failureSignal
  assertRegistryDeliveryAuthority(delivery, params)
  const existing = services.get(delivery) as HandlerCompletion<TTx> | undefined
  if (existing !== undefined) return existing
  const scheduler = groupBatchFor(binding, key.groupID)
  const registrations = new Set<Registration>()
  let aggregateSource = 0
  const sourceID = JSON.stringify(['kumiai/completion/v1', key.groupID, key.incarnation])

  function capture(ids: Array<string>, only?: Registration): Array<Capture> {
    const result: Array<Capture> = []
    for (const registration of only === undefined ? registrations : [only]) {
      if (!registration.active) continue
      for (const coverage of registration.source.capture([...ids])) {
        if (!sameKey(coverage.key, key)) continue
        // A withdrawn live projection may remain attached while admitted roots drain.
        // Recapturing it cannot restore authority and would retry forever without yielding.
        if (!registration.source.current(coverage)) continue
        result.push({ registration, coverage: copyStoredValue(coverage) })
      }
    }
    return result
  }
  function current(captured: Capture): boolean {
    return captured.registration.active && captured.registration.source.current(captured.coverage)
  }
  function requireCurrent(captures: Array<Capture>, sentinels: Sentinels): void {
    for (const captured of captures)
      if (!current(captured)) {
        sentinels.moved = new CoverageMoved()
        throw sentinels.moved
      }
  }
  async function validate(
    reads: EntryReads,
    captures: Array<Capture>,
    sentinels: Sentinels,
  ): Promise<void> {
    for (const captured of captures) {
      requireCurrent(captures, sentinels)
      const previous = await reads.appCursor(key.incarnation, captured.coverage.topicID)
      requireCurrent(captures, sentinels)
      if (previous !== captured.coverage.previous)
        throw new GroupStateConflictError('Completion cursor moved')
    }
  }
  async function stage(
    reads: EntryReads,
    ids: Array<string>,
    captures: Array<Capture>,
    budget: BatchBudget,
    atomic: boolean,
    advance: boolean,
    sentinels: Sentinels,
  ): Promise<Staged> {
    const none = (remaining: Array<string>): NoCompletion => {
      sentinels.none = new NoCompletion({ remaining })
      return sentinels.none
    }
    requireCurrent(captures, sentinels)
    const saved = new Map<string, Saved>()
    const read = new Map<string, Saved>()
    const charged = new Set<string>()
    const missing = new Set<string>()
    budget.begin()
    let next = 0
    for (const id of ids) {
      if (!budget.take()) {
        if (atomic) throw new RangeError('Atomic completion exceeds staging budget')
        break
      }
      const value = await reads.appFrame(key.incarnation, id)
      requireCurrent(captures, sentinels)
      next++
      read.set(id, value)
      const frame = frameOf(value)
      if (frame !== undefined) {
        if (!sameKey(frame, key) || frame.id !== id)
          throw new GroupStateConflictError('Saved completion identity mismatch')
        charged.add(occurrence(frame))
        saved.set(id, value)
      } else missing.add(id)
    }
    const remaining = ids.slice(next)
    if (saved.size === 0 && !advance) throw none(remaining)
    await validate(reads, captures, sentinels)
    const take = (frame: PreOpenAppFrameRef) => {
      const id = occurrence(frame)
      if (charged.has(id)) return true
      if (!missing.delete(frame.id) && !budget.take()) return false
      charged.add(id)
      return true
    }
    const consumed: Array<Capture> = []
    for (const captured of captures) {
      const coverage = captured.coverage
      if (coverage.through === null) continue
      const prefix: AppCompletionCoverage['prefix'] = []
      for (const member of coverage.prefix) {
        const frame = member.frame
        if (!sameKey(frame, key) || frame.topicID !== coverage.topicID) break
        if (member.state === 'pending' && !saved.has(frame.id)) break
        if (!take(frame)) break
        let value = read.get(frame.id)
        if (value === undefined) {
          value = await reads.appFrame(key.incarnation, frame.id)
          requireCurrent(captures, sentinels)
          read.set(frame.id, value)
        }
        const storedFrame = frameOf(value)
        if (storedFrame !== undefined && occurrence(storedFrame) !== occurrence(frame)) break
        if (member.state === 'completed' && storedFrame !== undefined && !saved.has(frame.id)) break
        if (member.state === 'dead' && value.pending !== null) break
        if (value.poison !== null) saved.set(frame.id, value)
        prefix.push(copyStoredValue(member))
        if (frame.position === coverage.through) break
      }
      if (prefix.length > 0)
        consumed.push({
          registration: captured.registration,
          coverage: {
            ...copyStoredValue(coverage),
            prefix,
            through: prefix.at(-1)?.frame.position ?? null,
          },
        })
    }
    if (saved.size === 0 && consumed.length === 0) throw none(remaining)
    const records = sortPendingAppFrames(
      [...saved.values()].flatMap((value) =>
        value.pending === null ? [] : [copyStoredValue(value.pending)],
      ),
    )
    return {
      saved,
      records,
      consumed,
      remaining,
    }
  }
  async function recheck(
    stores: GroupStores<TTx>,
    staged: Staged,
    captures: Array<Capture>,
    sentinels: Sentinels,
  ): Promise<void> {
    const rows = stores.incarnation(key.incarnation)
    for (const captured of captures) {
      requireCurrent(captures, sentinels)
      const previous = await rows.cursor.load(captured.coverage.topicID)
      requireCurrent(captures, sentinels)
      if (previous !== captured.coverage.previous)
        throw new GroupStateConflictError('Completion cursor moved')
    }
    const pending = await rows.pending.list()
    requireCurrent(captures, sentinels)
    const poison = await rows.pending.listPoison()
    requireCurrent(captures, sentinels)
    for (const [id, value] of staged.saved) {
      if (
        !sameStoredValue(pending.find((row) => row.frame.id === id) ?? null, value.pending) ||
        !sameStoredValue(poison.find((row) => row.frame.id === id) ?? null, value.poison)
      )
        throw new GroupStateConflictError('Saved completion changed')
    }
  }
  async function apply(
    stores: GroupStores<TTx>,
    staged: Staged,
    captures: Array<Capture>,
    sentinels: Sentinels,
    handle?: (tx: TTx, records: Array<PendingAppFrame>) => Promise<void>,
  ): Promise<void> {
    // Keep host invocation in the synchronous entry.callback scope, even without async context.
    requireCurrent(captures, sentinels)
    const rows = stores.incarnation(key.incarnation)
    const invoked = handle !== undefined && staged.records.length > 0
    if (invoked) await handle(stores.tx, copyStoredValue(staged.records))
    const check = () => {
      if (!invoked) return requireCurrent(captures, sentinels)
      // Effects must roll back; the exact admitted source can stop its own disposed attempt.
      for (const captured of captures)
        if (!current(captured)) {
          if (
            registryDeliverySourceStopped(
              delivery,
              staged.records.map((record) => record.frame.id),
            )
          )
            throw new DeliveryAttemptStopped({
              key,
              ids: staged.records.map((record) => record.frame.id),
              generation: delivery.generation,
            })
          throw new GroupStateConflictError('Coverage changed during completion effects')
        }
    }
    check()
    for (const captured of captures) {
      const previous = await rows.cursor.load(captured.coverage.topicID)
      check()
      if (previous !== captured.coverage.previous)
        throw new GroupStateConflictError('Coverage changed during completion callback')
    }
    await rows.pending.complete([...staged.saved.keys()])
    check()
    for (const { coverage } of staged.consumed) {
      if (coverage.through === null) continue
      check()
      await rows.cursor.save(coverage.topicID, coverage.through)
      check()
    }
  }
  async function turn(
    ids: Array<string>,
    captures: Array<Capture>,
    budget: BatchBudget,
    handle: ((tx: TTx, records: Array<PendingAppFrame>) => Promise<void>) | undefined,
    advance: boolean,
    sentinels: Sentinels,
    onRead?: () => void,
  ): Promise<Staged | undefined> {
    try {
      assertRegistryDelivery(delivery)
      const staged = await capability.run(
        { groupID: key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => {
          onRead?.()
          const expected = await reads.lifetime()
          const value = await stage(
            reads,
            ids,
            captures,
            budget,
            handle !== undefined,
            advance,
            sentinels,
          )
          return { expected, value }
        },
        async (stores, staged) => {
          await recheck(stores, staged, captures, sentinels)
          return staged
        },
        async (stores, staged) => apply(stores, staged, captures, sentinels, handle),
      )
      const debts: Array<FinishDebt> = [...staged.saved.values()].flatMap((saved) => {
        const record = saved.pending
        if (record === null) return []
        return [
          finishDebtForRecord(
            record,
            captures.map((item) => item.coverage),
            delivery.generation,
          ),
        ]
      })
      // A resolved root proves the write before any fallible projection is notified.
      try {
        delivery.committed(
          {
            key,
            ids: [...staged.saved.keys()],
            writeVersion: capability.writeVersion(key.groupID),
          },
          debts,
        )
      } catch (error) {
        if (!(error instanceof DeliveryGenerationRetiredError)) throw error
        // Report terminal health independently of an already proven completion.
        try {
          if (isRegistryDeliveryActive(delivery))
            getReporter(['kumiai', 'mls-rpc'], '@kumiai/mls-rpc')(
              'Completion committed after delivery retirement',
              error,
            )
        } catch {}
      }
      for (const registration of new Set(captures.map((item) => item.registration))) {
        if (registration.active)
          registration.source.committed(
            [...staged.saved.keys()],
            staged.consumed
              .filter((item) => item.registration === registration)
              .map((item) => copyStoredValue(item.coverage)),
          )
      }
      return staged
    } catch (error) {
      const none = sentinels.none
      if (none === undefined || error !== none) throw error
      return none.remaining.length === 0
        ? undefined
        : { saved: new Map(), records: [], consumed: [], remaining: none.remaining }
    }
  }
  async function run(
    ids: Array<string>,
    initial: Array<Capture>,
    handle?: (tx: TTx, records: Array<PendingAppFrame>) => Promise<void>,
    only?: Registration,
    advance = false,
    onRead?: () => void,
  ): Promise<void> {
    let callback = handle
    let scheduledSource = sourceID
    if (handle !== undefined) {
      const found = new Set<string>()
      const known = new Map(
        initial.flatMap(({ coverage }) =>
          coverage.prefix.map(({ frame }) => [frame.id, frame.protocol] as const),
        ),
      )
      for (const id of ids) {
        const protocol = known.get(id)
        if (protocol !== undefined) found.add(protocol)
      }
      let next = ids.every((id) => known.has(id)) ? ids.length : 0
      while (next < ids.length) {
        next = await scheduler.schedule({
          source: JSON.stringify([sourceID, 'identify']),
          kind: 'completion',
          signal: failureSignal,
          run: (budget) => {
            assertRegistryDelivery(delivery)
            return capability.read(key.groupID, async (reads) => {
              budget.begin()
              let index = next
              for (const id of ids.slice(next)) {
                if (!budget.take()) break
                const saved = await reads.appFrame(key.incarnation, id)
                const frame = frameOf(saved)
                if (frame !== undefined) found.add(frame.protocol)
                index++
              }
              return index
            })
          },
        })
      }
      const protocols = [...found].sort()
      if (protocols.length === 0) return
      scheduledSource =
        protocols.length === 1
          ? JSON.stringify([sourceID, 'protocol', protocols[0]])
          : JSON.stringify([sourceID, 'aggregate', ++aggregateSource])
    }
    let remaining = ids
    let captures = initial
    let advancing = advance
    for (;;) {
      let staged: Staged | undefined
      const sentinels: Sentinels = {}
      try {
        staged = await scheduler.schedule({
          source: scheduledSource,
          kind: 'completion',
          signal: failureSignal,
          run: (budget) =>
            turn(remaining, captures, budget, callback, advancing, sentinels, onRead),
        })
      } catch (error) {
        if (sentinels.moved === undefined || error !== sentinels.moved) throw error
        captures = capture(remaining, only)
        continue
      }
      if (staged === undefined) return
      remaining = staged.remaining
      // One explicit callback owns its complete atomic set, never a collector subset.
      callback = undefined
      scheduledSource = sourceID
      captures = capture(remaining, only)
      if (remaining.length === 0) advancing = true
      if (captures.length === 0 && remaining.length === 0) return
    }
  }
  type CompletionRequest = {
    ids: Array<string>
    advanceCoverage: boolean
    resolve(): void
    reject(error: unknown): void
  }
  const waiting: Array<CompletionRequest> = []
  let collecting = false
  function pumpCompletions(): void {
    if (collecting || waiting.length === 0) return
    collecting = true
    let selected: Array<CompletionRequest> = []
    const sentinels: Sentinels = {}
    void scheduler
      .schedule({
        source: sourceID,
        kind: 'completion',
        signal: failureSignal,
        run: (budget) => {
          selected = waiting.splice(0)
          const ids = [...new Set(selected.flatMap((request) => request.ids))]
          return turn(ids, capture(ids), budget, undefined, false, sentinels)
        },
      })
      .then(async (staged) => {
        const remaining = new Set(staged?.remaining ?? [])
        const suffix: Array<CompletionRequest> = []
        const completed: Array<CompletionRequest> = []
        for (const request of selected) {
          // A saved ID may precede a missing-only suffix of the same request.
          request.advanceCoverage ||= request.ids.some((id) => staged?.saved.has(id))
          request.ids = request.ids.filter((id) => remaining.has(id))
          if (request.ids.length === 0) completed.push(request)
          else suffix.push(request)
        }
        if (completed.some((request) => request.advanceCoverage)) {
          const captures = capture([])
          if (captures.length > 0) await run([], captures, undefined, undefined, true)
        }
        waiting.unshift(...suffix)
        for (const request of completed) request.resolve()
      })
      .catch((error: unknown) => {
        if (sentinels.moved !== undefined && error === sentinels.moved) waiting.unshift(...selected)
        else
          for (const request of selected.length === 0 ? waiting.splice(0) : selected)
            request.reject(error)
      })
      .finally(() => {
        collecting = false
        pumpCompletions()
      })
  }
  const completion: HandlerCompletion<TTx> = {
    get key() {
      return { ...key }
    },
    complete(ids) {
      try {
        assertRegistryDelivery(delivery)
      } catch (error) {
        return Promise.reject(error)
      }
      capability.assertRoot()
      const owned = [...new Set(ids)]
      if (owned.length === 0) return Promise.resolve()
      return registryDeliveryWork(
        delivery,
        () =>
          new Promise<void>((resolve, reject) => {
            waiting.push({ ids: owned, advanceCoverage: false, resolve, reject })
            pumpCompletions()
          }),
      )
    },
    transact(ids, handle) {
      try {
        assertRegistryDelivery(delivery)
      } catch (error) {
        return Promise.reject(error)
      }
      capability.assertRoot()
      const owned = [...new Set(ids)]
      if (owned.length === 0) return Promise.resolve()
      return registryDeliveryWork(delivery, () => run(owned, capture(owned), handle))
    },
  }
  registerAppCompletionCoverage(completion, (source) => {
    assertRegistryDelivery(delivery)
    const registration = { source, active: true }
    registrations.add(registration)
    return {
      advance(onRead) {
        assertRegistryDelivery(delivery)
        capability.assertRoot()
        if (!registration.active) throw new GroupStateConflictError('Completion coverage unbound')
        const captured = capture([], registration)
        return captured.length === 0
          ? Promise.resolve()
          : registryDeliveryWork(delivery, () =>
              run([], captured, undefined, registration, true, onRead),
            )
      },
      unbind() {
        registration.active = false
        registrations.delete(registration)
      },
    }
  })
  bindDurableClock(groupDurableVersion(capability, key.groupID), completion)
  services.set(delivery, completion)
  return completion
}

installRegistryCompletionFactory(handlerCompletionForGeneration)
