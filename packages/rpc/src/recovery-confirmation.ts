import { encodeMultibase } from '@kokuin/token'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { createRuntime, type Now } from '@sozai/runtime'

import type {
  GroupMLS,
  OpenedRecoveryVerdict,
  PendingRecovery,
  RecoveryRefusalReason,
} from './crypto.js'

export type RecoveryCommitOutcome = { commitDigest: string } & (
  | { kind: 'applied'; epoch: number; key: Uint8Array }
  | { kind: 'superseded' }
  | { kind: 'refused'; reason: RecoveryRefusalReason }
)

export function confirmationTag(key: Uint8Array, requestID: string): string {
  return encodeMultibase(hmac(sha256, key, new TextEncoder().encode(requestID)))
}

export type RecoveryCacheEntry<TValue> = { value: TValue; expiresAt: number }

export function createRecoveryCache<TValue>(
  release: (value: TValue) => void = () => {},
  monotonicNow: Now = createRuntime().monotonicNow,
) {
  const entries = new Map<
    string,
    RecoveryCacheEntry<TValue> & { timer: ReturnType<typeof setTimeout> }
  >()
  const remove = (key: string): void => {
    const held = entries.get(key)
    if (held == null) return
    clearTimeout(held.timer)
    release(held.value)
    entries.delete(key)
  }
  type SetParams = {
    key: string
    value: TValue
    expiresAt: number
  }

  return {
    delete: remove,
    get(key: string): RecoveryCacheEntry<TValue> | undefined {
      const held = entries.get(key)
      if (held != null && held.expiresAt <= monotonicNow()) {
        remove(key)
        return
      }
      return held
    },
    set({ key, value, expiresAt }: SetParams): void {
      remove(key)
      if (expiresAt <= monotonicNow()) {
        release(value)
        return
      }
      entries.set(key, {
        value,
        expiresAt,
        timer: setTimeout(() => remove(key), expiresAt - monotonicNow()),
      })
      while (entries.size > 1024) {
        const oldest = entries.keys().next().value
        if (oldest != null) remove(oldest)
      }
    },
    clear(): void {
      for (const key of entries.keys()) remove(key)
    },
  }
}

export type ConfirmationOutcome =
  | { kind: 'confirmed'; position: string; epoch: number }
  | { kind: 'superseded' }
  | { kind: 'refused'; refusal: RecoveryRefusalReason; responder: string }
  | { kind: 'unconfirmed'; advisory: Array<OpenedRecoveryVerdict>; interrupted?: true }
  | { kind: 'log-closed' }
  | { kind: 'disposed' }
  | { kind: 'error'; error: unknown }

export type ConfirmationWaiter = {
  receive: (sealed: Uint8Array) => void
  dispose: (kind?: 'disposed' | 'log-closed') => void
}

export type WaitForRecoveryConfirmationParams = {
  monotonicNow?: Now
  port: GroupMLS
  pending: PendingRecovery
  groupID: string
  requestID: string
  position: string
  commitDigest: string
  key: Uint8Array
  deadline: number
  timeoutMs: number
  send: () => Promise<unknown>
  waiters: Map<string, ConfirmationWaiter>
}

export function waitForRecoveryConfirmation(
  params: WaitForRecoveryConfirmationParams,
): Promise<ConfirmationOutcome> {
  const {
    port,
    monotonicNow = createRuntime().monotonicNow,
    pending,
    groupID,
    requestID,
    position,
    commitDigest,
    key,
    deadline,
    timeoutMs,
    send,
    waiters,
  } = params
  return new Promise((resolve) => {
    let finished = false
    let receiving = true
    let settling = false
    let drain: ReturnType<typeof setTimeout> | undefined
    let settle: ReturnType<typeof setTimeout> | undefined
    let best: Extract<ConfirmationOutcome, { kind: 'superseded' | 'refused' }> | undefined
    const advisory = new Map<string, OpenedRecoveryVerdict>()
    let opening = Promise.resolve()
    let outstanding = 0
    const finish = (outcome: ConfirmationOutcome): void => {
      if (finished) return
      finished = true
      clearTimeout(end)
      if (drain != null) clearTimeout(drain)
      clearInterval(repeat)
      if (settle != null) clearTimeout(settle)
      waiters.delete(requestID)
      key.fill(0)
      resolve(outcome)
    }
    const ask = (): void => {
      if (finished || !receiving || monotonicNow() >= deadline) return
      void send().catch((error: unknown) => finish({ kind: 'error', error }))
    }
    const finishWithBest = (): void => {
      if (finished) return
      if (outstanding > 0) pending.onDiscarded()
      finish(
        best ?? {
          kind: 'unconfirmed',
          advisory: [...advisory.values()],
          ...(outstanding > 0 ? { interrupted: true as const } : {}),
        },
      )
    }
    const stopIfExpired = (): boolean => {
      if (monotonicNow() >= deadline + timeoutMs) finishWithBest()
      return finished
    }
    const finishAfterReceived = (): void => {
      settling = true
      if (outstanding === 0) finishWithBest()
    }
    const end = setTimeout(
      () => {
        receiving = false
        clearInterval(repeat)
        if (settle != null) clearTimeout(settle)
        if (outstanding === 0) finishWithBest()
        else drain = setTimeout(finishWithBest, Math.max(0, deadline + timeoutMs - monotonicNow()))
      },
      Math.max(0, deadline - monotonicNow()),
    )
    const repeat = setInterval(ask, timeoutMs)
    waiters.set(requestID, {
      dispose: (kind = 'disposed') => finish({ kind }),
      receive: (sealed) => {
        if (finished || !receiving || monotonicNow() >= deadline) return
        outstanding++
        opening = opening
          .then(async () => {
            if (stopIfExpired()) return
            const opened = await port.openRecoveryVerdict({ sealed, requestID })
            if (stopIfExpired() || opened == null) return
            const verdict = opened.verdict
            const boundToAttempt =
              verdict.groupID === groupID &&
              verdict.requestID === requestID &&
              verdict.position === position &&
              verdict.commitDigest === commitDigest
            if (!boundToAttempt) return
            if (
              verdict.verdict === 'confirmed' &&
              (verdict.epoch !== pending.epoch || verdict.tag !== confirmationTag(key, requestID))
            )
              return
            const standing = await pending.judgeVerdict(opened)
            if (stopIfExpired()) return
            if (standing === 'advisory') {
              advisory.set(JSON.stringify(opened), opened)
              if (advisory.size > 1024) {
                const oldest = advisory.keys().next().value
                if (oldest != null) advisory.delete(oldest)
              }
              return
            }
            if (verdict.verdict === 'confirmed') {
              finish({ kind: 'confirmed', position, epoch: pending.epoch })
              return
            }
            if (verdict.verdict === 'superseded') best = { kind: 'superseded' }
            else if (best == null)
              best = { kind: 'refused', refusal: verdict.reason, responder: opened.signer }
            if (receiving && settle == null) {
              clearInterval(repeat)
              settle = setTimeout(
                finishAfterReceived,
                Math.min(timeoutMs, Math.max(0, deadline - monotonicNow())),
              )
              ask()
            }
          })
          .catch((error: unknown) => finish({ kind: 'error', error }))
          .finally(() => {
            outstanding--
            if ((!receiving || settling) && outstanding === 0) finishWithBest()
          })
      },
    })
    ask()
  })
}
