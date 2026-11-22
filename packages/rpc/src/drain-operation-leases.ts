import type { CoverageToken } from './admission.js'
import { AppDrainSupersededError } from './app-drain-giveup.js'
import type { DrainOperationHandle } from './drain-operation.js'

export type TokenLeaseState = Readonly<{ retrySuppressed: boolean; refused: boolean }>
export type OperationLeases = {
  acquireToken(token: CoverageToken): TokenLeaseState
  tokenState(token: CoverageToken): TokenLeaseState | null
  refuse(token: CoverageToken | null): 'protected' | 'yielded' | 'ignored'
  coverageReady(backoffMs: number): void
  settleToken(token: CoverageToken): void
  close(): void
}

export function createOperationLeases(params: {
  handle: DrainOperationHandle
  hold: () => () => void
  active(handle: DrainOperationHandle): boolean
}): OperationLeases {
  const tokens = new Map<CoverageToken, { state: TokenLeaseState; release: () => void }>()
  let closed = false
  let retry: { release: () => void; timer?: ReturnType<typeof setTimeout> } | undefined
  const active = () => !closed && params.active(params.handle)
  const releaseRetry = () => {
    const lease = retry
    retry = undefined
    if (lease === undefined) return
    clearTimeout(lease.timer)
    lease.release()
  }
  return {
    acquireToken: (token) => {
      if (!active()) throw new AppDrainSupersededError()
      const existing = tokens.get(token)
      if (existing !== undefined) return existing.state
      // Suppression must remain continuous while ownership transfers to the token.
      const release = params.hold()
      const state = Object.freeze({ retrySuppressed: retry !== undefined, refused: false })
      tokens.set(token, { release, state })
      releaseRetry()
      return state
    },
    tokenState: (token) => (active() ? (tokens.get(token)?.state ?? null) : null),
    refuse: (token) => {
      if (!active()) return 'ignored'
      const entry = token === null ? undefined : tokens.get(token)
      if (token !== null && (entry === undefined || entry.state.refused)) return 'ignored'
      const yielding = retry !== undefined || entry?.state.retrySuppressed === true
      if (!yielding) retry = { release: params.hold() }
      if (entry !== undefined) entry.state = Object.freeze({ ...entry.state, refused: true })
      if (yielding) {
        releaseRetry()
        return 'yielded'
      }
      return 'protected'
    },
    coverageReady: (backoffMs) => {
      const lease = retry
      if (!active() || lease === undefined) return
      if (backoffMs <= 0) {
        releaseRetry()
        return
      }
      // This lease's deadline remains bounded if the operation resumes collection.
      if (lease.timer !== undefined) return
      lease.timer = setTimeout(() => {
        if (active() && retry === lease) releaseRetry()
      }, backoffMs)
    },
    settleToken: (token) => {
      const entry = tokens.get(token)
      tokens.delete(token)
      entry?.release()
    },
    close: () => {
      if (closed) return
      closed = true
      releaseRetry()
      for (const entry of tokens.values()) entry.release()
      tokens.clear()
    },
  }
}
