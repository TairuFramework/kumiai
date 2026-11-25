import type {
  ConformanceGroupKey as GroupKey,
  ConformanceStoragePendingAppFrame as PendingAppFrame,
  ConformancePreOpenAppFrameRef as PreOpenAppFrameRef,
} from './persistence-fixture.js'

export type ConformanceAppCompletionCoverage = {
  key: GroupKey
  topicID: string
  generation: number
  previous: string | null
  through: string | null
  prefix: Array<{ frame: PreOpenAppFrameRef; state: 'pending' | 'dead' | 'completed' }>
}
export type ConformanceDeliveryPhase = 'pending' | 'dispatching' | 'finishing'
export type ConformanceAttemptToken = Readonly<{ owner: number; id: string; attempt: number }>
export type ConformanceDeliveryFailure = Readonly<{
  phase: ConformanceDeliveryPhase
  error: unknown
  fingerprint: string
}>
export type ConformanceFinishDebt = Readonly<{
  key: GroupKey
  id: string
  topicID: string
  record: PendingAppFrame
  coverage: ReadonlyArray<ConformanceAppCompletionCoverage>
  sourceGeneration: number | null
}>
export type ConformanceCompletionProof = Readonly<{
  key: GroupKey
  ids: ReadonlyArray<string>
  writeVersion: number
}>
export type ConformanceRemovalProof = ConformanceCompletionProof & Readonly<{ reason: 'removed' }>
export type ConformanceProtocolSnapshot = Readonly<{
  protocol: string
  read: number
  writeVersion: number
  pending: ReadonlyArray<PendingAppFrame>
  absent: ReadonlyArray<{ id: string; outcome: 'delivered' | 'removed' }>
}>
export type ConformanceRecordState = Readonly<{
  id: string
  protocol: string
  record: PendingAppFrame
  revision: number
  lifecycle:
    | {
        kind: 'active'
        phase: ConformanceDeliveryPhase
        attempt: number
        execution: 'ready' | 'running' | 'backoff'
        failure: ConformanceDeliveryFailure | null
        nextRetryAt: number | null
        finishDebt: ConformanceFinishDebt | null
      }
    | { kind: 'settled'; outcome: 'delivered' | 'removed' }
}>
export type ConformanceDeliveryRecordStatus = Readonly<{
  id: string
  protocol: string
  revision: number
  lifecycle: Readonly<
    | Omit<Extract<ConformanceRecordState['lifecycle'], { kind: 'active' }>, 'finishDebt'>
    | Extract<ConformanceRecordState['lifecycle'], { kind: 'settled' }>
  >
}>
export type ConformanceDeliveryEvent = Readonly<{
  revision: number
  id: string
  record: PendingAppFrame
  change: 'stalled' | 'updated' | 'resumed' | 'settled'
  failure: ConformanceDeliveryFailure | null
}>
export type ConformanceDeliveryDiscoveryEvent = Readonly<{
  revision: number
  protocol: string
  record?: PendingAppFrame
  change: 'stalled' | 'updated' | 'resumed'
  failure: { error: unknown; fingerprint: string } | null
  recordFailure?: boolean
}>
export type ConformanceDeliverySnapshot = Readonly<{
  revision: number
  records: ReadonlyArray<ConformanceRecordState>
  discovery: ReadonlyArray<{ protocol: string; read: number; failure: { error: unknown } | null }>
  lifetime: 'open' | 'closing' | 'failed'
  fatal: { error: unknown } | null
}>
export type ConformanceDeliveryScope = Readonly<{ owner: number; scope: number }>
export type ConformanceRecordDeliveryOwner = {
  register(record: PendingAppFrame): void
  beginDispatch(id: string, eligible: () => boolean): ConformanceAttemptToken | null
  beginFinish(id: string): ConformanceAttemptToken | null
  attemptStopped(token: ConformanceAttemptToken): void
  attemptFailed(token: ConformanceAttemptToken, error: unknown, nextRetryAt: number): void
  completionCommitted(
    proof: ConformanceCompletionProof,
    debts: ReadonlyArray<ConformanceFinishDebt>,
  ): void
  finishStopped(token: ConformanceAttemptToken): void
  finishSucceeded(token: ConformanceAttemptToken): void
  finishFailed(token: ConformanceAttemptToken, error: unknown, nextRetryAt: number): void
  removeCommitted(proof: ConformanceRemovalProof): void
  discoveryFailed(protocol: string, read: number, error: unknown): void
  reconcile(snapshot: ConformanceProtocolSnapshot): void
  version(): number
  isFailed(): boolean
  isSettled(id: string): boolean
  waitingForHandler(protocol: string): void
  discoveryRead(protocol: string): number
  status(id: string): ConformanceDeliveryRecordStatus | undefined
  activeIDs(protocol: string, phase?: ConformanceDeliveryPhase): ReadonlyArray<string>
  protocols(): ReadonlyArray<string>
  failure(protocol?: string): { error: unknown } | null
  record(id: string): PendingAppFrame | undefined
  finishDebt(id: string): ConformanceFinishDebt | null
  snapshot(): ConformanceDeliverySnapshot
  subscribe(listener: (event: ConformanceDeliveryEvent) => void): {
    snapshot: ConformanceDeliverySnapshot
    unsubscribe(): void
  }
  subscribeDiscovery(listener: (event: ConformanceDeliveryDiscoveryEvent) => void): {
    snapshot: ConformanceDeliverySnapshot
    unsubscribe(): void
  }
  scope(
    ids: ReadonlyArray<string>,
    discoveryProtocols: ReadonlyArray<string>,
  ): ConformanceDeliveryScope
  include(
    scope: ConformanceDeliveryScope,
    ids: ReadonlyArray<string>,
    protocols?: ReadonlyArray<string>,
  ): void
  seal(scope: ConformanceDeliveryScope): void
  join(scope: ConformanceDeliveryScope): Promise<void>
  fail(error: unknown): void
}
export type ConformanceFinishRevision = Readonly<{ generation: number; version: number }>
export type ConformanceFinishChanges = {
  current(): ConformanceFinishRevision
  wait(after: ConformanceFinishRevision, signal: AbortSignal): Promise<ConformanceFinishRevision>
  changed(): void
  close(error: unknown): void
}
export type ConformanceFinishResult =
  | { kind: 'settled' }
  | {
      kind: 'deferred'
      topicID: string
      after: string | null
      target: string
      reason: 'prefix-unproven'
      revision: ConformanceFinishRevision
    }
export type ConformanceDeliveryAdapter = {
  isActive?(): boolean
  snapshot(
    protocol: string,
    known: ReadonlyArray<string>,
    read: number,
  ): Promise<ConformanceProtocolSnapshot>
  claim<T>(protocol: string, work: () => Promise<T>): Promise<T>
  deliver(record: PendingAppFrame): Promise<void>
  finish(debt: ConformanceFinishDebt): Promise<ConformanceFinishResult>
  finishRevision(): ConformanceFinishRevision
  waitForFinishChange(
    after: ConformanceFinishRevision,
    signal: AbortSignal,
  ): Promise<ConformanceFinishRevision>
  waitingDelay?(protocol: string): number | undefined
  dispatchRetry?(protocol: string, selectedID?: string): { initialMs: number; maxMs: number }
  readonly failureSignal?: AbortSignal
}
export type ConformanceDeliveryCandidate = Readonly<{ id: string; eligible: () => boolean }>
export type ConformanceDeliveryExecutor = {
  readonly generation: number
  request(protocol: string, candidates: () => ReadonlyArray<ConformanceDeliveryCandidate>): void
  retryNow(protocol?: string): void
  joinTurn(protocol: string): Promise<void>
  stopAdmission(): void
  terminalDrain(): ConformanceDeliveryScope
  admitted(): ConformanceDeliveryScope
  joinOwnership(scope: ConformanceDeliveryScope): Promise<void>
  transfer(scope: ConformanceDeliveryScope, detachProjection: () => Promise<void>): Promise<void>
}
