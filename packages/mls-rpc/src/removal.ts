import {
  type AdmissionContext,
  type CoverageToken,
  EvictionRefused,
  type EvictionReport,
  forwardRemovalLifecycle,
  removalLifecycle,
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
type Attempt = { execution: AdmissionExecution; token?: CoverageToken; closed: boolean }
const attempts = new WeakMap<RegistryControlBatchEntry, Map<string, Attempt>>()

/** Selection must unwind G and its scheduler turn before joining completion roots. */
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
  let states = attempts.get(batch)
  if (states === undefined) {
    states = new Map()
    attempts.set(batch, states)
    const captured = states
    lifecycle.onDispose(() => {
      for (const state of captured.values()) state.execution.lease?.release()
      captured.clear()
    })
  }
  let selected: { report: EvictionReport; attempt: Attempt } | undefined
  const wrapped: AdmissionContext = {
    ...admission,
    admit(report) {
      if (!report.removal) return admission.admit(report)
      let attempt = states.get(report.transition)
      if (attempt?.token !== undefined) {
        selected = { report, attempt }
        return attempt.token
      }
      const token = admission.admit(report)
      if (token === null) return null
      if (attempt === undefined) {
        attempt = { execution: {}, closed: false }
        states.set(report.transition, attempt)
      }
      selected = { report, attempt }
      attempt.token = token
      throw new RemovalSelected({ report, token })
    },
  }
  forwardRemovalLifecycle(admission, wrapped)
  for (;;) {
    const execution = selected?.attempt.execution ?? { admission: wrapped }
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
        states.delete(selected.report.transition)
      }
      return result
    } catch (error) {
      if (error instanceof RemovalSelected && selected !== undefined) {
        const { attempt, report } = selected
        const source = registrySourceExecutor(registry)
        attempt.execution.lease ??= await source.executor.quiesce(report.key, report.transition, {
          owner: attempt.execution,
        })
        try {
          const prepared = await lifecycle.prepare(error.token, () =>
            registry.prepareStoredOpened(report.key),
          )
          if (prepared.remaining !== 0) {
            admission.settled?.(error.token)
            attempt.token = undefined
            lifecycle.retry(report, new Error('Opened preparation has remaining work'))
            const refusal = new EvictionRefused(report)
            refusal.cause = error
            throw refusal
          }
        } catch (failure) {
          if (!(failure instanceof EvictionRefused)) {
            attempt.execution.lease.release()
            states.delete(report.transition)
            admission.settled?.(error.token)
          }
          throw failure
        }
        continue
      }
      const fenceRefused = selected?.attempt.execution.fenceRefused?.() ?? false
      if (selected !== undefined) {
        const { attempt, report } = selected
        if (attempt.token !== undefined) admission.settled?.(attempt.token)
        attempt.token = undefined
        if (attempt.closed) lifecycle.settled(false)
        if (!(error instanceof EvictionRefused) && !fenceRefused) {
          attempt.execution.lease?.release()
          states.delete(report.transition)
        }
      }
      if (selected !== undefined && fenceRefused && !(error instanceof EvictionRefused)) {
        lifecycle.retry(selected.report, error)
        const refusal = new EvictionRefused(selected.report)
        refusal.cause = error
        throw refusal
      }
      throw error
    }
  }
}
