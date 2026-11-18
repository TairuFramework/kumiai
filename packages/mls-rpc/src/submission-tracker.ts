import {
  type AdmissionContext,
  type CoverageToken,
  forwardRemovalLifecycle,
  type SubmitHook,
} from '@kumiai/rpc'

import { observeEvictionSubmission, settleEvictionSubmission } from './eviction-report.js'
import { SubmissionFenceError } from './persistence-errors.js'

/** Each caller owns a tracker; an access cannot silently discard its admission context. */
export function trackEvictionAdmission(admission?: AdmissionContext) {
  const pending = new Set<CoverageToken>()
  let admitted = false
  let validated = false
  let refused = false
  let closed = false
  let settled = false
  const tracked: AdmissionContext | undefined =
    admission === undefined
      ? undefined
      : {
          ...admission,
          admit(report) {
            const token = admission.admit(report)
            if (token !== null) {
              admitted = true
              pending.add(token)
            }
            return token
          },
          validate(token, context) {
            const valid = admission.validate(token, context)
            validated = valid
            refused ||= !valid
            return valid
          },
          settled(token) {
            pending.delete(token)
            admission.settled?.(token)
          },
        }
  if (admission !== undefined && tracked !== undefined) forwardRemovalLifecycle(admission, tracked)
  if (tracked !== undefined)
    observeEvictionSubmission(tracked, (phase) => {
      if (phase === 'close') closed = true
      else settled = true
    })
  return {
    admission: tracked,
    assertComplete() {
      if (!admitted || !validated || !closed || !settled || refused || pending.size !== 0)
        throw new SubmissionFenceError('Access persisted without completing eviction admission')
    },
    settle() {
      for (const token of pending) admission?.settled?.(token)
      pending.clear()
    },
  }
}

/** Check inside the MLS persist callback so an unfenced received candidate rolls back. */
export async function persistEvictionSubmission(
  submit: SubmitHook | undefined,
  persist: (submission: SubmitHook | undefined) => Promise<void>,
): Promise<void> {
  if (submit === undefined) return persist(undefined)
  let validated = false
  let closed = false
  let active = true
  let refusal: unknown
  const tracked: SubmitHook = {
    validate(context) {
      if (!active) throw new SubmissionFenceError('Persist has already settled')
      try {
        submit.validate?.(context)
        validated = true
      } catch (error) {
        refusal = error
        throw error
      }
    },
    close() {
      if (!active || !validated || refusal !== undefined || closed)
        throw new SubmissionFenceError('Submission closed without successful validation')
      submit.close?.()
      closed = true
    },
  }
  let committed = false
  try {
    await persist(tracked)
    if (!validated || !closed || refusal !== undefined)
      throw new SubmissionFenceError('Persist resolved without calling its submission fence', {
        cause: refusal,
      })
    committed = true
  } finally {
    active = false
    settleEvictionSubmission(submit, committed ? 'committed' : 'rolled-back')
  }
}
