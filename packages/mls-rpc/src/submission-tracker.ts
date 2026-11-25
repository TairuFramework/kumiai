import {
  type AdmissionContext,
  type CoverageToken,
  forwardRemovalLifecycle,
  type SubmitHook,
} from '@kumiai/rpc'

import {
  observeEvictionSubmission,
  registerEvictionSettlement,
  settleEvictionSubmission,
} from './eviction-report.js'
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

/** A portable root may submit after its mutation callback and persist callbacks resolve. */
export function trackEvictionSubmission(submit: SubmitHook) {
  let validated = false
  let closed = false
  let active = true
  let refused = false
  let refusal: unknown
  let rootOutcome: 'committed' | 'rolled-back' | undefined
  const tracked: SubmitHook = {
    validate(context) {
      if (!active) throw new SubmissionFenceError('Mutation has already settled')
      try {
        submit.validate?.(context)
        validated = true
      } catch (error) {
        refused = true
        refusal = error
        throw error
      }
    },
    close() {
      if (!active || !validated || refused || closed) return
      submit.close?.()
      closed = true
    },
  }
  registerEvictionSettlement(tracked, (outcome) => {
    rootOutcome ??= outcome
  })
  return {
    submit: tracked,
    assertComplete() {
      if (!validated || !closed || refused)
        throw new SubmissionFenceError('Mutation resolved without calling its submission fence', {
          cause: refusal,
        })
    },
    settle(outcome: 'committed' | 'rolled-back') {
      if (!active) return
      active = false
      settleEvictionSubmission(tracked)
      settleEvictionSubmission(submit, rootOutcome ?? outcome)
    },
  }
}
