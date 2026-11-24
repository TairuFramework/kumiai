import {
  type AdmissionContext,
  type CoverageToken,
  type DrainOperationHandle,
  EvictionRefused,
  type EvictionReport,
  forwardRemovalLifecycle,
  removalLifecycle,
  StorageOutcomeUnknownError,
} from '@kumiai/rpc'

import type { AdmissionExecution } from './registry/admission-configuration.js'
import type { RegistryControlBatchEntry } from './registry/control-batch.js'
import { registrySourceExecutor } from './registry/source-executor.js'

class RemovalSelected extends Error {
  #report: EvictionReport
  #token: CoverageToken
  constructor(params: { report: EvictionReport; token: CoverageToken }) {
    super('Removal selected')
    this.#report = params.report
    this.#token = params.token
  }
  get report() {
    return this.#report
  }
  get token() {
    return this.#token
  }
}
type Attempt = {
  handle: DrainOperationHandle
  source: Pick<EvictionReport, 'key' | 'lifecycleGeneration'>
  execution: AdmissionExecution
  token?: CoverageToken
  pendingToken?: CoverageToken
  closed: boolean
}
const attempts = new WeakMap<RegistryControlBatchEntry, Map<string, Attempt>>()

/** Selection unwinds G and its scheduler turn before joining completion roots.
 * Handlers must not await removal or switch of their own group; that stalls this
 * transition until the handler settles.
 */
export async function runRemovalBatch<T>(params: {
  batch: RegistryControlBatchEntry
  admission?: AdmissionContext
  run(execution: AdmissionExecution): Promise<T>
}): Promise<T> {
  const { batch, admission } = params
  const registry = batch.registry
  const lifecycle = removalLifecycle(admission)
  if (lifecycle === undefined || admission === undefined || registry === undefined)
    return params.run({ admission })
  const clearTokens = (state: Attempt) => {
    for (const token of new Set([state.token, state.pendingToken]))
      if (token !== undefined) admission.settled?.(token)
    state.token = undefined
    state.pendingToken = undefined
  }
  const matchesSource = (state: Attempt, report: EvictionReport) =>
    state.source.key.groupID === report.key.groupID &&
    state.source.key.incarnation === report.key.incarnation &&
    state.source.lifecycleGeneration === report.lifecycleGeneration
  let states = attempts.get(batch)
  if (states === undefined) {
    states = new Map()
    attempts.set(batch, states)
    const captured = states
    lifecycle.onCaptureAbandon((_report, handle) => () => {
      for (const [transition, state] of captured) {
        if (state.handle !== handle || state.closed) continue
        clearTokens(state)
        state.execution.lease?.release()
        state.execution.lease = undefined
        captured.delete(transition)
      }
    })
    lifecycle.onDispose(() => {
      for (const state of captured.values()) {
        clearTokens(state)
        state.execution.lease?.release()
      }
      captured.clear()
    })
  }
  const release = (transition: string, attempt: Attempt) => {
    clearTokens(attempt)
    attempt.execution.lease?.release()
    attempt.execution.lease = undefined
    if (states.get(transition) === attempt) states.delete(transition)
  }
  const prune = (keep?: string) => {
    for (const [transition, attempt] of states)
      if (transition !== keep) release(transition, attempt)
  }
  let reselected: string | undefined
  let selected: { report: EvictionReport; attempt: Attempt } | undefined
  const resetSelection = () => {
    selected = undefined
    reselected = undefined
  }
  const wrapped: AdmissionContext = {
    ...admission,
    admit(report) {
      reselected = report.removal ? report.transition : undefined
      prune(reselected)
      if (!report.removal) return admission.admit(report)
      let attempt = states.get(report.transition)
      let handle = lifecycle.operation(report)
      if (attempt !== undefined && (!matchesSource(attempt, report) || attempt.handle !== handle)) {
        release(report.transition, attempt)
        attempt = undefined
      }
      if (attempt?.token !== undefined && attempt.execution.lease !== undefined) {
        selected = { report, attempt }
        return attempt.token
      }
      const token = admission.admit(report)
      if (token === null) return null
      if (attempt === undefined) {
        // Admission can register the operation; cached-token lookup above cannot.
        handle = lifecycle.operation(report)
        if (handle === undefined) {
          admission.settled?.(token)
          return null
        }
        attempt = {
          handle,
          source: { key: { ...report.key }, lifecycleGeneration: report.lifecycleGeneration },
          execution: {},
          closed: false,
        }
        states.set(report.transition, attempt)
      }
      selected = { report, attempt }
      attempt.pendingToken = token
      throw new RemovalSelected({ report, token })
    },
  }
  forwardRemovalLifecycle(admission, wrapped)
  for (;;) {
    const execution = selected?.attempt.execution ?? { admission: wrapped }
    resetSelection()
    execution.fenceRefused = undefined
    execution.admission = wrapped
    execution.submit = {
      close() {
        if (selected !== undefined) selected.attempt.closed = true
      },
    }
    try {
      const result = await params.run(execution)
      if (selected !== undefined) {
        if (selected.attempt.closed) lifecycle.settled(true)
        selected.attempt.execution.lease?.release()
        if (selected.attempt.token !== undefined) admission.settled?.(selected.attempt.token)
        if (states.get(selected.report.transition) === selected.attempt)
          states.delete(selected.report.transition)
      }
      prune(reselected)
      return result
    } catch (error) {
      if (error instanceof RemovalSelected && selected !== undefined) {
        const { attempt, report } = selected
        try {
          const source = registrySourceExecutor(registry)
          attempt.execution.lease ??= await source.executor.quiesce(report.key, report.transition, {
            owner: attempt.execution,
          })
          if (states.get(report.transition) !== attempt)
            throw new Error('Removal selection superseded', { cause: error })
          const prepared = await lifecycle.prepare(error.token, () =>
            registry.prepareStoredOpened(report.key),
          )
          if (states.get(report.transition) !== attempt)
            throw new Error('Removal selection superseded', { cause: error })
          if (prepared.remaining !== 0) {
            clearTokens(attempt)
            lifecycle.retry(report, new Error('Opened preparation has remaining work'))
            const refusal = new EvictionRefused(report)
            refusal.cause = error
            throw refusal
          }
          // Only a leased, quiet preparation may issue a cached submission token.
          attempt.token = error.token
          attempt.pendingToken = undefined
        } catch (failure) {
          clearTokens(attempt)
          if (!(failure instanceof EvictionRefused)) release(report.transition, attempt)
          throw failure
        }
        continue
      }
      const fenceRefused = selected?.attempt.execution.fenceRefused?.() ?? false
      if (selected !== undefined) {
        const { attempt, report } = selected
        clearTokens(attempt)
        if (attempt.closed && !(error instanceof StorageOutcomeUnknownError))
          lifecycle.settled(false)
        if (!(error instanceof EvictionRefused) && !fenceRefused) {
          attempt.execution.lease?.release()
          if (states.get(report.transition) === attempt) states.delete(report.transition)
        }
      }
      if (selected !== undefined && fenceRefused && !(error instanceof EvictionRefused)) {
        lifecycle.retry(selected.report, error)
        const refusal = new EvictionRefused(selected.report)
        refusal.cause = error
        throw refusal
      }
      prune(reselected)
      throw error
    }
  }
}
