import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'

import type { AppliedCommit } from './classify.js'
import type { RecoveryVerdict } from './crypto.js'
import {
  type DecodedHandshakeFrame,
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_VERSION,
} from './handshake.js'
import type { HubMux } from './hub-mux.js'
import type { PeerLane } from './peer-lane.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerParams } from './peer-types.js'
import {
  decodeLedgerReply,
  decodeLedgerRequest,
  decodeRecoveryConfirmRequest,
  decodeRecoveryReply,
  decodeRecoveryRequest,
  decodeRecoveryVerdict,
  encodeLedgerReply,
  encodeRecoveryReply,
  encodeRecoveryRequest,
  encodeRecoveryVerdict,
  type RecoveryConfirmRequest,
} from './recovery.js'
import {
  type ConfirmationWaiter,
  confirmationTag,
  createRecoveryCache,
  type RecoveryCommitOutcome,
} from './recovery-confirmation.js'

const SUPPRESSED_REQUESTS_MAX = 1024

export type RendezvousOutcome =
  | { kind: 'reply'; sealed: Uint8Array }
  | { kind: 'timeout'; atDeadline: boolean }
  | { kind: 'log-closed' }
  | { kind: 'disposed' }
  | { kind: 'publish-failed'; error: unknown }

type RecoveryVerdictBinding = Pick<
  RecoveryVerdict,
  'groupID' | 'requestID' | 'position' | 'commitDigest'
>

function verdictForOutcome(
  binding: RecoveryVerdictBinding,
  outcome: RecoveryCommitOutcome,
): RecoveryVerdict {
  switch (outcome.kind) {
    case 'applied':
      return {
        ...binding,
        verdict: 'confirmed',
        epoch: outcome.epoch,
        tag: confirmationTag(outcome.key, binding.requestID),
      }
    case 'superseded':
      return { ...binding, verdict: 'superseded' }
    case 'refused':
      return { ...binding, verdict: 'refused', reason: outcome.reason }
  }
}

type RequestGroupInfoParams = {
  request: Uint8Array
  requestID: string
  topicID: string
  deadline: number
}

export type PeerRendezvousHost = Pick<GroupPeerParams<Record<string, ProtocolDefinition>>, 'mls'>

export type PeerRendezvousParams = {
  state: PeerState
  host: PeerRendezvousHost
  lane: PeerLane
  mux: HubMux
  appliedByEpoch: Map<number, AppliedCommit & { confirmationEpoch?: number }>
  localDID: string
  monotonicNow: () => number
  getReplyDelayMs: () => number
  recoveryTimeoutMs: number
  recoveryDeadlineMs: number
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  reconcileCommits: () => Promise<void>
  isStranded: () => boolean
  isLogClosed: () => boolean
}

export type PeerRendezvous = {
  confirmationWaiters: Map<string, ConfirmationWaiter>
  ledgerWaiters: Map<string, (sealed: Uint8Array) => void>
  recordCommitOutcome: (position: string, outcome: RecoveryCommitOutcome) => void
  onRendezvousMessage: (message: StoredMessage, ack: () => void) => void
  requestGroupInfo: (params: RequestGroupInfoParams) => Promise<RendezvousOutcome>
  closeLog: () => void
  closeConfirmations: () => void
  closeRequests: () => void
}

export function createPeerRendezvous(params: PeerRendezvousParams): PeerRendezvous {
  const {
    state,
    lane,
    mux,
    appliedByEpoch,
    localDID,
    monotonicNow,
    getReplyDelayMs,
    recoveryTimeoutMs,
    recoveryDeadlineMs,
    ready,
    replayJournal,
    rebuildEpoch,
    reconcileCommits,
    isStranded,
    isLogClosed,
  } = params
  const { mls } = params.host
  const recoveryWaiters = new Map<string, (outcome: RendezvousOutcome) => void>()
  const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingReplies = new Map<string, ReturnType<typeof setTimeout>>()
  const suppressedRequests = new Set<string>()
  const confirmationWaiters = new Map<string, ConfirmationWaiter>()
  const commitOutcomes = createRecoveryCache<RecoveryCommitOutcome>((outcome) => {
    if (outcome.kind === 'applied') outcome.key.fill(0)
  }, monotonicNow)
  const recordCommitOutcome = (position: string, outcome: RecoveryCommitOutcome): void => {
    if (commitOutcomes.get(position) != null) {
      if (outcome.kind === 'applied') outcome.key.fill(0)
      return
    }
    commitOutcomes.set({
      key: position,
      value: outcome,
      expiresAt: monotonicNow() + recoveryDeadlineMs,
    })
  }
  const verdictCache = createRecoveryCache<Promise<Uint8Array>>(undefined, monotonicNow)
  const verdictTimers = new Set<ReturnType<typeof setTimeout>>()
  const ledgerWaiters = new Map<string, (sealed: Uint8Array) => void>()
  const pendingLedgerReplies = new Set<ReturnType<typeof setTimeout>>()

  const handleRecoveryConfirmRequest = (request: RecoveryConfirmRequest): void => {
    if (mls == null || state.rendezvousTopicID == null || state.disposed) return
    const port = mls
    const topicID = state.rendezvousTopicID
    void (async () => {
      const verified = await port.verifyRecoveryRequest(request.request)
      if (
        state.disposed ||
        verified == null ||
        verified.requestID !== request.requestID ||
        normalizeDID(verified.requesterDID) === localDID
      )
        return
      const blocked = () =>
        state.pendingRecovery?.record.position != null &&
        request.position >= state.pendingRecovery.record.position
      if (blocked()) return
      let record = commitOutcomes.get(request.position)
      if (record == null) {
        await ready()
        if (state.disposed) return
        await lane.runSerial(async () => {
          if (state.disposed) return
          if (await replayJournal()) await rebuildEpoch()
          await reconcileCommits()
          if (
            state.disposed ||
            blocked() ||
            isStranded() ||
            commitOutcomes.get(request.position) != null
          )
            return
          const currentEpoch = await port.readEpoch()
          const applied = appliedByEpoch.get(currentEpoch - 1)
          if (
            applied?.confirmationEpoch !== currentEpoch ||
            applied.sequenceID !== request.position ||
            applied.digest !== request.commitDigest
          )
            return
          const derived = await port.confirmationKey({
            position: request.position,
            commitDigest: request.commitDigest,
          })
          if (state.disposed || isStranded() || derived.epoch !== applied.confirmationEpoch) {
            derived.key.fill(0)
            return
          }
          recordCommitOutcome(request.position, {
            kind: 'applied',
            commitDigest: request.commitDigest,
            ...derived,
          })
        })
        if (state.disposed || blocked()) return
        record = commitOutcomes.get(request.position)
      }
      if (record == null || record.value.commitDigest !== request.commitDigest) return
      const cacheKey = JSON.stringify([
        verified.requesterDID,
        request.requestID,
        Array.from(request.request),
        request.position,
        request.commitDigest,
      ])
      let cached = verdictCache.get(cacheKey)
      if (cached == null) {
        const verdict = verdictForOutcome(
          {
            groupID: verified.groupID,
            requestID: request.requestID,
            position: request.position,
            commitDigest: request.commitDigest,
          },
          record.value,
        )
        const sealed = port
          .sealRecoveryVerdict({ request: request.request, verdict })
          .catch((error: unknown) => {
            if (verdictCache.get(cacheKey)?.value === sealed) verdictCache.delete(cacheKey)
            throw error
          })
        verdictCache.set({ key: cacheKey, value: sealed, expiresAt: record.expiresAt })
        cached = { value: sealed, expiresAt: record.expiresAt }
      }
      const sealed = await cached.value
      const expiresAt = cached.expiresAt
      if (state.disposed || blocked() || expiresAt <= monotonicNow()) return
      const timer = setTimeout(
        () => {
          verdictTimers.delete(timer)
          if (state.disposed || blocked() || expiresAt <= monotonicNow()) return
          void mux
            .publish({
              topicID,
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.recoveryVerdict,
                payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed }),
              }),
            })
            .catch(() => {})
        },
        Math.max(0, Math.min(getReplyDelayMs(), recoveryTimeoutMs, expiresAt - monotonicNow())),
      )
      verdictTimers.add(timer)
    })().catch((error: unknown) => state.lifecycle?.reportFailure(error))
  }

  const handleRecoveryRequest = (request: { requestID: string; request: Uint8Array }): void => {
    const { requestID } = request
    if (mls == null || state.rendezvousTopicID == null || state.pendingRecovery != null) return
    if (isLogClosed()) return
    if (suppressedRequests.has(requestID) || pendingReplies.has(requestID)) return
    const port = mls
    const topicID = state.rendezvousTopicID
    const timer = setTimeout(() => {
      pendingReplies.delete(requestID)
      void (async () => {
        try {
          if (state.pendingRecovery != null || isLogClosed()) return
          const groupInfo = await port.sealGroupInfo(request.request)
          if (state.disposed || state.pendingRecovery != null || isLogClosed()) return
          await mux.publish({
            topicID,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.recoveryReply,
              payload: encodeRecoveryReply({ requestID, groupInfo }),
            }),
          })
        } catch {}
      })()
    }, getReplyDelayMs())
    pendingReplies.set(requestID, timer)
  }

  const handleRecoveryReply = (reply: { requestID: string; groupInfo: Uint8Array }): void => {
    suppressedRequests.add(reply.requestID)
    while (suppressedRequests.size > SUPPRESSED_REQUESTS_MAX) {
      const oldest = suppressedRequests.values().next().value
      if (oldest === undefined) break
      suppressedRequests.delete(oldest)
    }
    const replyTimer = pendingReplies.get(reply.requestID)
    if (replyTimer != null) {
      clearTimeout(replyTimer)
      pendingReplies.delete(reply.requestID)
    }
    const waiter = recoveryWaiters.get(reply.requestID)
    if (waiter != null) {
      recoveryWaiters.delete(reply.requestID)
      const timer = recoveryTimers.get(reply.requestID)
      if (timer != null) {
        clearTimeout(timer)
        recoveryTimers.delete(reply.requestID)
      }
      waiter({ kind: 'reply', sealed: reply.groupInfo })
    }
  }

  const handleLedgerRequest = (request: { requestID: string; request: Uint8Array }): void => {
    if (mls == null || state.rendezvousTopicID == null) return
    const port = mls
    const topicID = state.rendezvousTopicID
    const timer = setTimeout(() => {
      pendingLedgerReplies.delete(timer)
      void (async () => {
        try {
          if (!(await port.isLedgerComplete())) return
          const sealed = await port.sealLedger(request.request)
          if (state.disposed) return
          await mux.publish({
            topicID,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.ledgerReply,
              payload: encodeLedgerReply({ requestID: request.requestID, sealed }),
            }),
          })
        } catch {}
      })()
    }, getReplyDelayMs())
    pendingLedgerReplies.add(timer)
  }

  const handleLedgerReply = (reply: { requestID: string; sealed: Uint8Array }): void => {
    ledgerWaiters.get(reply.requestID)?.(reply.sealed)
  }

  const onRendezvousMessage = (message: StoredMessage, ack: () => void): void => {
    ack()
    if (mls == null) return
    let frame: DecodedHandshakeFrame
    try {
      frame = decodeHandshakeFrame(message.payload)
    } catch {
      return
    }
    if (frame.version !== HANDSHAKE_VERSION) return
    try {
      if (frame.kind === HANDSHAKE_KIND.recoveryRequest) {
        handleRecoveryRequest(decodeRecoveryRequest(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.recoveryReply) {
        handleRecoveryReply(decodeRecoveryReply(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.ledgerRequest) {
        handleLedgerRequest(decodeLedgerRequest(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.ledgerReply) {
        handleLedgerReply(decodeLedgerReply(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
        handleRecoveryConfirmRequest(decodeRecoveryConfirmRequest(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.recoveryVerdict) {
        const verdict = decodeRecoveryVerdict(frame.payload)
        confirmationWaiters.get(verdict.requestID)?.receive(verdict.sealed)
      }
    } catch {}
  }

  const requestGroupInfo = async ({
    request,
    requestID,
    topicID,
    deadline,
  }: RequestGroupInfoParams): Promise<RendezvousOutcome> => {
    const remaining = deadline - monotonicNow()
    const wait = Math.max(0, Math.min(recoveryTimeoutMs, remaining))
    const atDeadline = remaining <= recoveryTimeoutMs
    return await new Promise<RendezvousOutcome>((resolve) => {
      recoveryWaiters.set(requestID, resolve)
      recoveryTimers.set(
        requestID,
        setTimeout(() => {
          recoveryTimers.delete(requestID)
          if (recoveryWaiters.delete(requestID)) resolve({ kind: 'timeout', atDeadline })
        }, wait),
      )
      void Promise.resolve(
        mux.publish({
          topicID,
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.recoveryRequest,
            payload: encodeRecoveryRequest({ requestID, request }),
          }),
        }),
      ).catch((error: unknown) => {
        if (!recoveryWaiters.delete(requestID)) return
        const timer = recoveryTimers.get(requestID)
        if (timer != null) clearTimeout(timer)
        recoveryTimers.delete(requestID)
        resolve({ kind: 'publish-failed', error })
      })
    })
  }

  return {
    confirmationWaiters,
    ledgerWaiters,
    recordCommitOutcome,
    onRendezvousMessage,
    requestGroupInfo,
    closeLog: () => {
      for (const waiter of [...confirmationWaiters.values()]) waiter.dispose('log-closed')
      for (const waiter of recoveryWaiters.values()) waiter({ kind: 'log-closed' })
      recoveryWaiters.clear()
      for (const timer of recoveryTimers.values()) clearTimeout(timer)
      recoveryTimers.clear()
      for (const timer of pendingReplies.values()) clearTimeout(timer)
      pendingReplies.clear()
    },
    closeConfirmations: () => {
      for (const waiter of confirmationWaiters.values()) waiter.dispose()
      commitOutcomes.clear()
      verdictCache.clear()
      for (const timer of verdictTimers) clearTimeout(timer)
      verdictTimers.clear()
    },
    closeRequests: () => {
      for (const waiter of recoveryWaiters.values()) waiter({ kind: 'disposed' })
      recoveryWaiters.clear()
      for (const timer of recoveryTimers.values()) clearTimeout(timer)
      for (const timer of pendingReplies.values()) clearTimeout(timer)
      for (const timer of pendingLedgerReplies) clearTimeout(timer)
      recoveryTimers.clear()
      pendingReplies.clear()
      pendingLedgerReplies.clear()
      ledgerWaiters.clear()
      suppressedRequests.clear()
    },
  }
}
