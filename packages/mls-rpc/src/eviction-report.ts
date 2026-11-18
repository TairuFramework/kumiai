import type { GroupHandle } from '@kumiai/mls'
import {
  type AdmissionContext,
  EvictionRefused,
  type EvictionReport,
  type GroupKey,
  removalLifecycle,
  removalSubmission,
  type SubmitHook,
} from '@kumiai/rpc'

import {
  admissionAccess,
  requireAdmission,
  setAdmission,
} from './registry/admission-configuration.js'

const observers = new WeakMap<AdmissionContext, (phase: 'close' | 'settled') => void>()
export function observeEvictionSubmission(
  admission: AdmissionContext,
  observe: (phase: 'close' | 'settled') => void,
): void {
  observers.set(admission, observe)
}

const settlements = new WeakMap<SubmitHook, (outcome?: 'committed' | 'rolled-back') => void>()
/** Track a wrapper's root outcome without settling its underlying admission early. */
export function registerEvictionSettlement(
  hook: SubmitHook,
  settle: (outcome?: 'committed' | 'rolled-back') => void,
): void {
  settlements.set(hook, settle)
}
export function settleEvictionSubmission(
  hook: SubmitHook,
  outcome?: 'committed' | 'rolled-back',
): void {
  const settle = settlements.get(hook)
  settlements.delete(hook)
  settle?.(outcome)
}
export function bindEvictionSubmission(
  tx: {
    onSubmit(hook: SubmitHook): void
    onCommit(fn: () => void): void
    onRollback(fn: () => void): void
  },
  hook: SubmitHook,
): void {
  tx.onCommit(() => settleEvictionSubmission(hook, 'committed'))
  tx.onRollback(() => settleEvictionSubmission(hook, 'rolled-back'))
  tx.onSubmit(hook)
}

type EvictionReportParams = {
  key: GroupKey
  lifecycleGeneration: number
  transition: string
  path: EvictionReport['path']
  before: GroupHandle
  candidate: GroupHandle
  removal: boolean
}

function readable(handle: GroupHandle): Array<number> {
  return [
    ...new Set([
      Number(handle.epoch),
      ...[...handle.state.historicalReceiverData.keys()].map(Number),
    ]),
  ].sort((a, b) => a - b)
}

export function handleEvicts(
  before: GroupHandle,
  candidate: GroupHandle,
  path: EvictionReport['path'],
): boolean {
  if (candidate.state.groupActiveState.kind === 'removedFromGroup' || path === 'replacement')
    return true
  const retained = new Set(readable(candidate))
  return readable(before).some((epoch) => !retained.has(epoch))
}

/** Capture before processing: the persist hook sees the same handle with candidate state. */
export function captureEvictionReport(before: GroupHandle) {
  const fromEpoch = Number(before.epoch)
  const epochs = readable(before)
  return (params: Omit<EvictionReportParams, 'before'>): EvictionReport => {
    const retained = new Set(readable(params.candidate))
    return {
      key: { ...params.key },
      lifecycleGeneration: params.lifecycleGeneration,
      transition: params.transition,
      path: params.path,
      fromEpoch,
      toEpoch: Number(params.candidate.epoch),
      removal: params.removal,
      evicted:
        params.removal || params.path === 'replacement'
          ? epochs.slice()
          : epochs.filter((epoch) => !retained.has(epoch)),
    }
  }
}

export function evictionReport(params: EvictionReportParams): EvictionReport {
  return captureEvictionReport(params.before)(params)
}

/** Called on the reconciled candidate, before staging or persisting any adoption rows. */
export function admitHandleEviction(
  params: Omit<EvictionReportParams, 'lifecycleGeneration'> & {
    access: object
    admission?: AdmissionContext
    capture?: ReturnType<typeof captureEvictionReport>
  },
): SubmitHook | undefined {
  const source = admissionAccess(params.access)
  const report = (params.capture ?? captureEvictionReport(params.before))({
    ...params,
    lifecycleGeneration: source.lifecycleGeneration,
  })
  if (!report.removal && report.evicted.length === 0) return
  const request = {}
  if (params.admission !== undefined) setAdmission(request, params.admission)
  const admission = requireAdmission(request, report, source.mode)
  const token = admission.admit(report)
  if (token === null) throw new EvictionRefused(report)
  if (source.mode === 'unobligated') {
    admission.settled?.(token)
    return
  }
  let closed = false
  const submission = report.removal ? removalSubmission(admission) : undefined
  const hook: SubmitHook = {
    close() {
      observers.get(admission)?.('close')
      if (submission !== undefined) {
        closed = true
        submission.close?.()
      }
    },
    validate(context) {
      if (!admission.validate(token, context)) {
        admission.settled?.(token)
        throw new EvictionRefused(report)
      }
    },
  }
  settlements.set(hook, (outcome) => {
    observers.get(admission)?.('settled')
    admission.settled?.(token)
    if (closed && outcome !== undefined && source.mode === 'portable-obligated')
      removalLifecycle(admission)?.settled(outcome === 'committed')
  })
  return hook
}
