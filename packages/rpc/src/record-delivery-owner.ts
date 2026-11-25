import type { AppCompletionCoverage } from './app-completion-coverage.js'
import { copyBytes } from './bytes.js'
import type { GroupKey } from './control/types.js'
import type { PendingAppFrame } from './crypto.js'
import { compareLogPositions } from './cursor.js'

export type DeliveryPhase = 'pending' | 'dispatching' | 'finishing'
export type AttemptToken = Readonly<{ owner: number; id: string; attempt: number }>
export type DeliveryFailure = Readonly<{
  phase: DeliveryPhase
  error: unknown
  fingerprint: string
}>
export type FinishDebt = Readonly<{
  key: GroupKey
  id: string
  topicID: string
  record: PendingAppFrame
  coverage: ReadonlyArray<AppCompletionCoverage>
  sourceGeneration: number | null
}>
export type CompletionProof = Readonly<{
  key: GroupKey
  ids: ReadonlyArray<string>
  writeVersion: number
}>
export type RemovalProof = CompletionProof & Readonly<{ reason: 'removed' }>
export type ProtocolSnapshot = Readonly<{
  protocol: string
  /** Owner revision captured before the authoritative read starts. */
  read: number
  writeVersion: number
  pending: ReadonlyArray<PendingAppFrame>
  absent: ReadonlyArray<{ id: string; outcome: 'delivered' | 'removed' }>
}>
export type RecordState = Readonly<{
  id: string
  protocol: string
  record: PendingAppFrame
  revision: number
  lifecycle:
    | {
        kind: 'active'
        phase: DeliveryPhase
        attempt: number
        execution: 'ready' | 'running' | 'backoff'
        failure: DeliveryFailure | null
        nextRetryAt: number | null
        finishDebt: FinishDebt | null
      }
    | { kind: 'settled'; outcome: 'delivered' | 'removed' }
}>
/** Scheduling metadata excludes records and finish-debt payloads. */
export type DeliveryRecordStatus = Readonly<{
  id: string
  protocol: string
  revision: number
  lifecycle: Readonly<
    | Omit<Extract<RecordState['lifecycle'], { kind: 'active' }>, 'finishDebt'>
    | Extract<RecordState['lifecycle'], { kind: 'settled' }>
  >
}>
/** Effects are revision ordered under reentry; recovery emits resumed before settled. */
export type DeliveryEvent = Readonly<{
  revision: number
  id: string
  record: PendingAppFrame
  change: 'stalled' | 'updated' | 'resumed' | 'settled'
  failure: DeliveryFailure | null
}>
export type DeliveryDiscoveryEvent = Readonly<{
  revision: number
  protocol: string
  record?: PendingAppFrame
  change: 'stalled' | 'updated' | 'resumed'
  failure: { error: unknown; fingerprint: string } | null
  recordFailure?: boolean
}>
export type DeliverySnapshot = Readonly<{
  revision: number
  records: ReadonlyArray<RecordState>
  discovery: ReadonlyArray<{ protocol: string; read: number; failure: { error: unknown } | null }>
  lifetime: 'open' | 'closing' | 'failed'
  fatal: { error: unknown } | null
}>
/** Use the identical handle returned by scope(); copied or reconstructed objects are invalid. */
export type DeliveryScope = Readonly<{ owner: number; scope: number }>
/** Hosts must run testDeliveryOwnerConformance from @kumiai/rpc-conformance. */
export type RecordDeliveryOwner = {
  register(record: PendingAppFrame): void
  beginDispatch(id: string, eligible: () => boolean): AttemptToken | null
  beginFinish(id: string): AttemptToken | null
  attemptStopped(token: AttemptToken): void
  attemptFailed(token: AttemptToken, error: unknown, nextRetryAt: number): void
  completionCommitted(proof: CompletionProof, debts: ReadonlyArray<FinishDebt>): void
  finishStopped(token: AttemptToken): void
  finishSucceeded(token: AttemptToken): void
  finishFailed(token: AttemptToken, error: unknown, nextRetryAt: number): void
  removeCommitted(proof: RemovalProof): void
  discoveryFailed(protocol: string, read: number, error: unknown): void
  reconcile(snapshot: ProtocolSnapshot): void
  version(): number
  isFailed(): boolean
  /** Includes proof-only tombstones without retaining a record payload. */
  isSettled(id: string): boolean
  waitingForHandler(protocol: string): void
  discoveryRead(protocol: string): number
  status(id: string): DeliveryRecordStatus | undefined
  activeIDs(protocol: string, phase?: DeliveryPhase): ReadonlyArray<string>
  /** Scheduling and health metadata never copy retained plaintext. */
  protocols(): ReadonlyArray<string>
  failure(protocol?: string): { error: unknown } | null
  /** Copy only the selected active record at the provider boundary. */
  record(id: string): PendingAppFrame | undefined
  finishDebt(id: string): FinishDebt | null
  snapshot(): DeliverySnapshot
  subscribe(listener: (event: DeliveryEvent) => void): {
    snapshot: DeliverySnapshot
    unsubscribe(): void
  }
  subscribeDiscovery(listener: (event: DeliveryDiscoveryEvent) => void): {
    snapshot: DeliverySnapshot
    unsubscribe(): void
  }
  scope(ids: ReadonlyArray<string>, discoveryProtocols: ReadonlyArray<string>): DeliveryScope
  include(scope: DeliveryScope, ids: ReadonlyArray<string>, protocols?: ReadonlyArray<string>): void
  seal(scope: DeliveryScope): void
  join(scope: DeliveryScope): Promise<void>
  fail(error: unknown): void
}
let nextOwner = 0

export function deliveryFailureFingerprint(phase: DeliveryPhase, error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const value = error as { code?: unknown; name?: unknown; message?: unknown }
    if (typeof value.code === 'string') return JSON.stringify([phase, 'code', value.code])
    return JSON.stringify([phase, 'error', String(value.name), String(value.message)])
  }
  return JSON.stringify([phase, typeof error, String(error)])
}

function copyRecord(record: PendingAppFrame): PendingAppFrame {
  return Object.freeze({
    ...record,
    frame: Object.freeze({ ...record.frame }),
    payload: copyBytes(record.payload),
  })
}

function copyDebt(debt: FinishDebt, record = copyRecord(debt.record)): FinishDebt {
  return Object.freeze({
    ...debt,
    key: Object.freeze({ ...debt.key }),
    record,
    topicID: record.frame.topicID,
    coverage: Object.freeze(
      debt.coverage.map((coverage) => {
        const prefix = coverage.prefix.map((entry) =>
          Object.freeze({
            ...entry,
            frame: Object.freeze({ ...entry.frame }),
          }),
        )
        Object.freeze(prefix)
        return Object.freeze({ ...coverage, key: Object.freeze({ ...coverage.key }), prefix })
      }),
    ),
  })
}

function copyState(state: RecordState): RecordState {
  const work = state.lifecycle
  const record = copyRecord(state.record)
  return Object.freeze({
    ...state,
    record,
    lifecycle: Object.freeze(
      work.kind === 'settled'
        ? { ...work }
        : {
            ...work,
            failure: work.failure === null ? null : Object.freeze({ ...work.failure }),
            finishDebt: work.finishDebt === null ? null : copyDebt(work.finishDebt, record),
          },
    ),
  })
}

// Settled tombstones retain identity metadata, never decrypted records or finish debt.
// This union keeps every tombstone in the same ID-indexed authority.
type DeliveryEntry =
  | RecordState
  | Readonly<{
      id: string
      revision: number
      record?: never
      protocol?: string
      topicID?: string
      idempotencyKey?: string
      lifecycle: Extract<RecordState['lifecycle'], { kind: 'settled' }>
    }>
function hasRecord(entry: DeliveryEntry): entry is RecordState {
  return entry.record !== undefined
}

type ScopeState = {
  ids: Set<string>
  protocols: Set<string>
  sealed: boolean
}
type Waiter = { scope: ScopeState; resolve(): void; reject(error: unknown): void }
type Subscription = { listener(event: DeliveryEvent): void }
type Active = Extract<RecordState['lifecycle'], { kind: 'active' }>

export function createRecordDeliveryOwner(key: GroupKey): RecordDeliveryOwner {
  const ownedKey = { ...key }
  const owner = ++nextOwner
  let revision = 0
  let nextScope = 0
  let fatal: { error: unknown } | null = null
  let publishing = false
  const records = new Map<string, DeliveryEntry>()
  const activeRecords = new Map<string, Set<string>>()
  const discovery = new Map<
    string,
    Omit<DeliverySnapshot['discovery'][number], 'failure'> & {
      failure: { error: unknown; fingerprint: string } | null
    }
  >()
  // Notice episodes survive a healthy read until the affected record really settles.
  // This carries no error authority; scoped health still reads discovery and record lifecycle.
  const discoveryNotices = new Map<string, string>()
  // Availability may clear health, but its already published notice ends only at settlement.
  const waitingNotices = new Set<string>()
  const protocolWrites = new Map<string, number>()
  const listeners = new Set<Subscription>()
  type DiscoverySubscription = { listener(event: DeliveryDiscoveryEvent): void }
  const discoveryListeners = new Set<DiscoverySubscription>()
  const scopes = new WeakMap<DeliveryScope, ScopeState>()
  const waiters = new Set<Waiter>()
  const effects: Array<
    | { kind: 'record'; event: DeliveryEvent; listeners: Array<Subscription> }
    | { kind: 'discovery'; event: DeliveryDiscoveryEvent; listeners: Array<DiscoverySubscription> }
  > = []

  function assertKey(value: GroupKey): void {
    if (value.groupID !== ownedKey.groupID || value.incarnation !== ownedKey.incarnation) {
      throw new TypeError('Delivery key mismatch')
    }
  }

  function snapshot(): DeliverySnapshot {
    return Object.freeze({
      revision,
      records: Object.freeze([...records.values()].filter(hasRecord).map(copyState)),
      discovery: Object.freeze(
        [...discovery.values()].map((entry) =>
          Object.freeze({
            ...entry,
            failure: entry.failure === null ? null : Object.freeze({ error: entry.failure.error }),
          }),
        ),
      ),
      // Closing is reserved for the later peer-lifetime integration.
      lifetime: fatal === null ? 'open' : 'failed',
      fatal: fatal === null ? null : Object.freeze({ ...fatal }),
    })
  }

  function evaluate(waiter: Waiter): void {
    let failure = fatal
    let pending = !waiter.scope.sealed
    for (const id of waiter.scope.ids) {
      const work = records.get(id)?.lifecycle
      if (work === undefined || work.kind === 'active') pending = true
      if (failure === null && work?.kind === 'active' && work.failure !== null)
        failure = work.failure
    }
    for (const protocol of waiter.scope.protocols) {
      const read = discovery.get(protocol)
      if (failure === null && read?.failure != null) failure = read.failure
    }
    if (failure !== null) {
      waiters.delete(waiter)
      waiter.reject(failure.error)
    } else if (!pending) {
      waiters.delete(waiter)
      waiter.resolve()
    }
  }

  function flush(): void {
    for (const waiter of waiters) evaluate(waiter)
    if (publishing) return
    publishing = true
    try {
      while (effects.length > 0) {
        const effect = effects.shift()
        if (!effect) break
        if (effect.kind === 'discovery') {
          for (const listener of effect.listeners) {
            if (!discoveryListeners.has(listener)) continue
            try {
              listener.listener(
                Object.freeze({
                  ...effect.event,
                  ...(effect.event.record ? { record: copyRecord(effect.event.record) } : {}),
                  failure:
                    effect.event.failure === null
                      ? null
                      : Object.freeze({ ...effect.event.failure }),
                }),
              )
            } catch {}
          }
          continue
        }
        for (const listener of effect.listeners) {
          if (!listeners.has(listener)) continue
          // A host listener cannot interrupt delivery of already committed effects.
          try {
            listener.listener(
              Object.freeze({
                ...effect.event,
                record: copyRecord(effect.event.record),
                failure:
                  effect.event.failure === null ? null : Object.freeze({ ...effect.event.failure }),
              }),
            )
          } catch {
            // Host notifications have no authority over the committed lifecycle.
          }
        }
      }
    } finally {
      publishing = false
    }
  }

  function replace(previous: RecordState, lifecycle: RecordState['lifecycle']): void {
    const current = { ...previous, revision: ++revision, lifecycle }
    records.set(
      current.id,
      lifecycle.kind === 'settled'
        ? {
            id: current.id,
            revision,
            protocol: previous.protocol,
            topicID: previous.record.frame.topicID,
            idempotencyKey: previous.record.idempotencyKey,
            lifecycle,
          }
        : current,
    )
    if (lifecycle.kind === 'settled') {
      const ids = activeRecords.get(previous.protocol)
      ids?.delete(previous.id)
      if (ids?.size === 0) activeRecords.delete(previous.protocol)
    }
    const before = previous.lifecycle.kind === 'active' ? previous.lifecycle.failure : null
    const after = lifecycle.kind === 'active' ? lifecycle.failure : null
    const changes: Array<DeliveryEvent['change']> = []
    const waitingNotice = waitingNotices.has(previous.id)
    if (before === null && after !== null) changes.push(waitingNotice ? 'updated' : 'stalled')
    else if (before !== null && after !== null && before.fingerprint !== after.fingerprint)
      changes.push('updated')
    else if (before !== null && after === null) changes.push('resumed')
    if (lifecycle.kind === 'settled') {
      if (waitingNotice && before === null) changes.push('resumed')
      waitingNotices.delete(previous.id)
      const protocol = discoveryNotices.get(previous.id)
      if (protocol !== undefined) {
        discoveryNotices.delete(previous.id)
        effects.push({
          kind: 'discovery',
          event: {
            revision,
            protocol,
            record: previous.record,
            change: 'resumed',
            failure: null,
            recordFailure: before !== null || waitingNotice,
          },
          listeners: [...discoveryListeners],
        })
      }
      changes.push('settled')
    }
    for (const change of changes) {
      effects.push({
        kind: 'record',
        event: { revision, id: current.id, record: current.record, change, failure: after },
        listeners: [...listeners],
      })
    }
  }

  function getRecord(id: string): RecordState | undefined {
    const entry = records.get(id)
    return entry !== undefined && hasRecord(entry) ? entry : undefined
  }

  // Proof-only settlements wake joins without publishing a fabricated record event.
  function settle(id: string, outcome: 'delivered' | 'removed'): void {
    if (records.get(id)?.lifecycle.kind === 'settled') return
    const previous = getRecord(id)
    if (previous) replace(previous, { kind: 'settled', outcome })
    else records.set(id, { id, revision: ++revision, lifecycle: { kind: 'settled', outcome } })
  }

  function register(record: PendingAppFrame): void {
    assertKey(record.frame)
    if (fatal !== null || records.has(record.frame.id)) return
    records.set(record.frame.id, {
      id: record.frame.id,
      protocol: record.frame.protocol,
      record: copyRecord(record),
      revision: ++revision,
      lifecycle: {
        kind: 'active',
        phase: 'pending',
        attempt: 0,
        execution: 'ready',
        failure: null,
        nextRetryAt: null,
        finishDebt: null,
      },
    })
    let ids = activeRecords.get(record.frame.protocol)
    if (!ids) {
      ids = new Set()
      activeRecords.set(record.frame.protocol, ids)
    }
    ids.add(record.frame.id)
  }

  function begin(
    id: string,
    phase: 'dispatching' | 'finishing',
    eligible: () => boolean,
  ): AttemptToken | null {
    const previous = getRecord(id)
    if (fatal !== null || !previous || previous.lifecycle.kind === 'settled') return null
    const work = previous.lifecycle
    if (work.execution === 'running' || (work.phase === 'finishing') !== (phase === 'finishing'))
      return null
    if (!eligible() || records.get(id) !== previous || fatal !== null) return null
    const attempt = work.attempt + 1
    replace(previous, { ...work, phase, attempt, execution: 'running', nextRetryAt: null })
    flush()
    return Object.freeze({ owner, id, attempt })
  }

  function currentAttempt(
    token: AttemptToken,
    allowFinishingReady = false,
  ): { state: RecordState; work: Active } | null {
    if (token.owner !== owner || fatal !== null) return null
    const state = getRecord(token.id)
    if (!state || state.lifecycle.kind === 'settled') return null
    const work = state.lifecycle
    if (
      work.attempt !== token.attempt ||
      (work.execution !== 'running' &&
        !(allowFinishingReady && work.phase === 'finishing' && work.execution === 'ready'))
    )
      return null
    return { state, work }
  }

  function failed(
    token: AttemptToken,
    error: unknown,
    nextRetryAt: number,
    finishing: boolean,
  ): void {
    const current = currentAttempt(token, !finishing)
    if (!current || (finishing && current.work.phase !== 'finishing')) return
    const { state, work } = current
    replace(state, {
      ...work,
      execution: 'backoff',
      nextRetryAt,
      failure: {
        phase: work.phase,
        error,
        fingerprint: deliveryFailureFingerprint(work.phase, error),
      },
    })
    flush()
  }

  function getScope(scope: DeliveryScope): ScopeState {
    const value = scopes.get(scope)
    if (scope.owner !== owner || !value) throw new TypeError('Delivery scope mismatch')
    return value
  }

  function validateProof(proof: CompletionProof): void {
    assertKey(proof.key)
  }

  return {
    register(record) {
      register(record)
      flush()
    },
    beginDispatch(id, eligible) {
      return begin(id, 'dispatching', eligible)
    },
    beginFinish(id) {
      return begin(id, 'finishing', () => true)
    },
    attemptStopped(token) {
      const current = currentAttempt(token)
      if (current?.work.phase !== 'dispatching') return
      replace(current.state, {
        ...current.work,
        phase: 'pending',
        execution: 'ready',
        nextRetryAt: null,
      })
      flush()
    },
    attemptFailed(token, error, nextRetryAt) {
      failed(token, error, nextRetryAt, false)
    },
    completionCommitted(proof, debts) {
      validateProof(proof)
      // Validate the complete input before publishing any part of a durable outcome.
      for (const debt of debts) {
        assertKey(debt.key)
        assertKey(debt.record.frame)
        if (
          !proof.ids.includes(debt.id) ||
          debt.id !== debt.record.frame.id ||
          debt.topicID !== debt.record.frame.topicID
        ) {
          throw new TypeError('Finish debt mismatch')
        }
        const entry = records.get(debt.id)
        const existing =
          entry && hasRecord(entry)
            ? {
                protocol: entry.protocol,
                topicID: entry.record.frame.topicID,
                idempotencyKey: entry.record.idempotencyKey,
              }
            : entry
        if (
          existing?.protocol !== undefined &&
          (debt.record.frame.protocol !== existing.protocol ||
            debt.record.frame.topicID !== existing.topicID ||
            debt.record.idempotencyKey !== existing.idempotencyKey)
        )
          throw new TypeError('Finish debt mismatch')
        for (const coverage of debt.coverage) assertKey(coverage.key)
      }
      if (fatal !== null) return
      for (const id of proof.ids) {
        const debt = debts.find((entry) => entry.id === id)
        if (!records.has(id) && debt) register(debt.record)
        const previous = getRecord(id)
        if (!previous) {
          settle(id, 'delivered')
          continue
        }
        if (previous.lifecycle.kind === 'settled') continue
        const work = previous.lifecycle
        if (work.phase === 'finishing') continue
        if (debt) {
          replace(previous, {
            ...work,
            phase: 'finishing',
            execution: 'ready',
            nextRetryAt: null,
            finishDebt: copyDebt(debt, previous.record),
          })
        } else settle(id, 'delivered')
      }
      flush()
    },
    finishStopped(token) {
      const current = currentAttempt(token)
      if (current?.work.phase !== 'finishing') return
      replace(current.state, { ...current.work, execution: 'ready' })
      flush()
    },
    finishSucceeded(token) {
      const current = currentAttempt(token)
      if (current?.work.phase !== 'finishing') return
      replace(current.state, { kind: 'settled', outcome: 'delivered' })
      flush()
    },
    finishFailed(token, error, nextRetryAt) {
      failed(token, error, nextRetryAt, true)
    },
    removeCommitted(proof) {
      validateProof(proof)
      if (fatal !== null) return
      for (const id of proof.ids) {
        const previous = getRecord(id)
        if (previous?.lifecycle.kind === 'active' && previous.lifecycle.phase === 'finishing')
          continue
        settle(id, 'removed')
      }
      flush()
    },
    discoveryFailed(protocol, read, error) {
      if (fatal !== null || read <= (discovery.get(protocol)?.read ?? -1)) return
      const previousFailure = discovery.get(protocol)?.failure
      const fingerprint = deliveryFailureFingerprint('pending', error)
      discovery.set(protocol, { protocol, read, failure: { error, fingerprint } })
      ++revision
      if (previousFailure?.fingerprint !== fingerprint) {
        let notified = false
        for (const id of activeRecords.get(protocol) ?? []) {
          const record = getRecord(id)
          if (!record || record.revision > read || record.lifecycle.kind !== 'active') continue
          const change =
            discoveryNotices.has(id) || record.lifecycle.failure !== null ? 'updated' : 'stalled'
          discoveryNotices.set(id, protocol)
          notified = true
          effects.push({
            kind: 'discovery',
            event: {
              revision,
              protocol,
              record: record.record,
              change,
              failure: { error, fingerprint },
            },
            listeners: [...discoveryListeners],
          })
        }
        if (!notified)
          effects.push({
            kind: 'discovery',
            event: {
              revision,
              protocol,
              change: previousFailure ? 'updated' : 'stalled',
              failure: { error, fingerprint },
            },
            listeners: [...discoveryListeners],
          })
      }
      flush()
    },
    reconcile(input) {
      if (fatal !== null) return
      for (const record of input.pending) {
        assertKey(record.frame)
        if (record.frame.protocol !== input.protocol)
          throw new TypeError('Delivery protocol mismatch')
      }
      if (
        input.read < (discovery.get(input.protocol)?.read ?? -1) ||
        input.writeVersion < (protocolWrites.get(input.protocol) ?? -1)
      )
        return
      const recovered = discovery.get(input.protocol)?.failure != null
      discovery.set(input.protocol, { protocol: input.protocol, read: input.read, failure: null })
      protocolWrites.set(input.protocol, input.writeVersion)
      const pending = new Set(input.pending.map((record) => record.frame.id))
      for (const id of activeRecords.get(input.protocol) ?? []) {
        const previous = getRecord(id)
        if (
          !previous ||
          previous.protocol !== input.protocol ||
          previous.lifecycle.kind === 'settled' ||
          previous.revision > input.read ||
          pending.has(previous.id)
        )
          continue
        if (previous.lifecycle.phase === 'finishing' || previous.lifecycle.execution === 'running')
          continue
        const evidence = input.absent.find((entry) => entry.id === previous.id)
        replace(previous, { kind: 'settled', outcome: evidence?.outcome ?? 'removed' })
      }
      for (const record of input.pending) register(record)
      ++revision
      if (recovered)
        effects.push({
          kind: 'discovery',
          // Metadata recovery is distinct from any affected record's final resume.
          event: { revision, protocol: input.protocol, change: 'resumed', failure: null },
          listeners: [...discoveryListeners],
        })
      flush()
    },
    version: () => revision,
    isFailed: () => fatal !== null,
    isSettled: (id) => records.get(id)?.lifecycle.kind === 'settled',
    waitingForHandler(protocol) {
      if (fatal !== null) return
      for (const id of activeRecords.get(protocol) ?? []) {
        const previous = getRecord(id)
        if (previous?.lifecycle.kind !== 'active') continue
        const work = previous.lifecycle
        if (work.phase === 'finishing' || work.execution === 'running' || work.failure === null)
          continue
        // Availability is not recovery. Clear stale health without publishing a fabricated resume.
        waitingNotices.add(id)
        records.set(id, {
          ...previous,
          revision: ++revision,
          lifecycle: { ...work, failure: null, nextRetryAt: null },
        })
      }
      flush()
    },
    discoveryRead: (protocol) => discovery.get(protocol)?.read ?? -1,
    status(id) {
      const state = records.get(id)
      if (!state || state.protocol === undefined) return undefined
      const work = state.lifecycle
      const lifecycle =
        work.kind === 'settled'
          ? { ...work }
          : {
              kind: work.kind,
              phase: work.phase,
              attempt: work.attempt,
              execution: work.execution,
              failure: work.failure === null ? null : Object.freeze({ ...work.failure }),
              nextRetryAt: work.nextRetryAt,
            }
      return Object.freeze({
        id: state.id,
        protocol: state.protocol,
        revision: state.revision,
        lifecycle: Object.freeze(lifecycle),
      })
    },
    protocols: () => [...new Set([...activeRecords.keys(), ...discovery.keys()])],
    failure(protocol) {
      if (fatal !== null) return { ...fatal }
      for (const ids of protocol === undefined
        ? activeRecords.values()
        : [activeRecords.get(protocol) ?? []])
        for (const id of ids) {
          const work = getRecord(id)?.lifecycle
          if (work?.kind === 'active' && work.failure !== null) return { error: work.failure.error }
        }
      for (const entry of discovery.values())
        if ((protocol === undefined || entry.protocol === protocol) && entry.failure !== null)
          return { error: entry.failure.error }
      return null
    },
    activeIDs: (protocol, phase) =>
      [...(activeRecords.get(protocol) ?? [])]
        .filter((id) => {
          if (phase === undefined) return true
          const work = getRecord(id)?.lifecycle
          return work?.kind === 'active' && work.phase === phase
        })
        .sort((left, right) => {
          // Read immutable active headers in place; scheduling never copies payloads or settled history.
          const a = getRecord(left)?.record.frame
          const b = getRecord(right)?.record.frame
          if (!a || !b) return 0
          return (
            a.incarnation - b.incarnation ||
            a.segment - b.segment ||
            compareLogPositions(a.position, b.position)
          )
        }),
    record(id) {
      const state = getRecord(id)
      return state?.lifecycle.kind === 'active' ? copyRecord(state.record) : undefined
    },
    finishDebt(id) {
      const work = getRecord(id)?.lifecycle
      return work?.kind === 'active' && work.finishDebt !== null ? copyDebt(work.finishDebt) : null
    },
    snapshot,
    subscribe(listener) {
      const subscription = { listener }
      listeners.add(subscription)
      return {
        snapshot: snapshot(),
        unsubscribe() {
          listeners.delete(subscription)
        },
      }
    },
    subscribeDiscovery(listener) {
      const subscription = { listener }
      discoveryListeners.add(subscription)
      return {
        snapshot: snapshot(),
        unsubscribe: () => {
          discoveryListeners.delete(subscription)
        },
      }
    },
    scope(ids, discoveryProtocols) {
      const scope = Object.freeze({ owner, scope: ++nextScope })
      scopes.set(scope, {
        ids: new Set(ids),
        protocols: new Set(discoveryProtocols),
        sealed: false,
      })
      return scope
    },
    include(scope, ids, protocols = []) {
      const value = getScope(scope)
      if (value.sealed) throw new TypeError('Delivery scope sealed')
      for (const id of ids) value.ids.add(id)
      for (const protocol of protocols) value.protocols.add(protocol)
      flush()
    },
    seal(scope) {
      getScope(scope).sealed = true
      flush()
    },
    join(scope) {
      const value = getScope(scope)
      return new Promise<void>((resolve, reject) => {
        const waiter = { scope: value, resolve, reject }
        waiters.add(waiter)
        evaluate(waiter)
      })
    },
    fail(error) {
      if (fatal !== null) return
      fatal = { error }
      ++revision
      flush()
    },
  }
}
