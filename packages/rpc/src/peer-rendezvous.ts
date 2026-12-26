import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { getReporter } from '@sozai/log'

import type { AppliedCommit } from './classify.js'
import type { GroupMLS, RecoveryVerdict } from './crypto.js'
import { FrameTooLargeError } from './frame-size.js'
import {
  type DecodedHandshakeFrame,
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_VERSION,
} from './handshake.js'
import type { HubMux } from './hub-mux.js'
import type { CatchUp } from './peer-catch-up.js'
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

const ANSWERED_REQUESTS_MAX = 1024

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

function reportOversizedReply(reply: 'recovery' | 'ledger', error: unknown): void {
  if (!(error instanceof FrameTooLargeError)) return
  report(`A ${reply} reply was not sent: the group ledger no longer fits in one hub message`, error)
}

export type RendezvousOutcome =
  | { kind: 'reply'; sealed: Uint8Array }
  | { kind: 'timeout'; atDeadline: boolean }
  | { kind: 'log-closed' }
  | { kind: 'disposed' }
  | { kind: 'publish-failed'; error: unknown }

export type RecoveryReplies = {
  next: () => Promise<RendezvousOutcome>
  close: () => void
}

type ReplyWaiter = {
  receive: (senderDID: string, sealed: Uint8Array) => void
  end: (outcome: RendezvousOutcome) => void
}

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
  whenCurrent: CatchUp['whenCurrent']
  isStranded: () => boolean
  isLogClosed: () => boolean
}

export type PeerRendezvous = {
  confirmationWaiters: Map<string, ConfirmationWaiter>
  ledgerWaiters: Map<string, (sealed: Uint8Array) => void>
  recordCommitOutcome: (position: string, outcome: RecoveryCommitOutcome) => void
  onRendezvousMessage: (message: StoredMessage, ack: () => void) => void
  requestGroupInfo: (params: RequestGroupInfoParams) => RecoveryReplies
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
    whenCurrent,
    isStranded,
    isLogClosed,
  } = params
  const { mls } = params.host
  const recoveryWaiters = new Map<string, ReplyWaiter>()
  const pendingReplies = new Map<string, ReturnType<typeof setTimeout>>()
  const answeredRequests = new Map<string, Set<string>>()
  const publishedReplies = new Set<string>()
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

  const readTrustedResponders = async (port: GroupMLS): Promise<Array<string> | null> =>
    state.hubIdentity != null ? null : ((await port.trustedResponders?.()) ?? null)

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
      const deriveOutcome = async (): Promise<void> => {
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
      }
      const mustBeCurrent = (await readTrustedResponders(port)) != null
      if (mustBeCurrent) {
        const current = await whenCurrent(async () => {
          await deriveOutcome()
          return true
        })
        if (current !== true || state.disposed || blocked()) return
      }
      let record = commitOutcomes.get(request.position)
      if (record == null && !mustBeCurrent) {
        await ready()
        if (state.disposed) return
        await lane.runSerial(async () => {
          if (state.disposed) return
          if (await replayJournal()) await rebuildEpoch()
          await reconcileCommits()
          await deriveOutcome()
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

  type SealAnswerParams = { port: GroupMLS; requestID: string; request: Uint8Array }

  const sealAnswer = async ({
    port,
    requestID,
    request,
  }: SealAnswerParams): Promise<Uint8Array | undefined> => {
    if (publishedReplies.has(requestID)) return undefined
    let asksEveryone = false
    if (answeredRequests.has(requestID)) {
      const verified = await port.verifyRecoveryRequest(request)
      if (verified?.requestID !== requestID) return undefined
      asksEveryone = verified.asksEveryone === true
    }
    if ((await readTrustedResponders(port)) == null)
      return answeredRequests.has(requestID) && !asksEveryone
        ? undefined
        : await port.sealGroupInfo(request)
    return await whenCurrent(async () => {
      const trusted = await port.trustedResponders?.()
      const answeredBy = answeredRequests.get(requestID)
      if (!asksEveryone && trusted?.some((did) => answeredBy?.has(did))) return undefined
      return await port.sealGroupInfo(request)
    })
  }

  const handleRecoveryRequest = (request: { requestID: string; request: Uint8Array }): void => {
    const { requestID } = request
    if (publishedReplies.has(requestID)) return
    if (mls == null || state.rendezvousTopicID == null || state.pendingRecovery != null) return
    if (isLogClosed()) return
    if (pendingReplies.has(requestID)) return
    const port = mls
    const topicID = state.rendezvousTopicID
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (state.pendingRecovery != null || isLogClosed()) return
          const groupInfo = await sealAnswer({ port, ...request })
          if (groupInfo == null) return
          if (state.disposed || state.pendingRecovery != null || isLogClosed()) return
          await mux.publish({
            topicID,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.recoveryReply,
              payload: encodeRecoveryReply({ requestID, groupInfo }),
            }),
          })
          publishedReplies.add(requestID)
          while (publishedReplies.size > ANSWERED_REQUESTS_MAX) {
            const oldest = publishedReplies.values().next().value
            if (oldest != null) publishedReplies.delete(oldest)
          }
        } catch (error) {
          reportOversizedReply('recovery', error)
        } finally {
          pendingReplies.delete(requestID)
        }
      })()
    }, getReplyDelayMs())
    pendingReplies.set(requestID, timer)
  }

  type HandleRecoveryReplyParams = {
    reply: { requestID: string; groupInfo: Uint8Array }
    senderDID: string
  }

  const handleRecoveryReply = ({ reply, senderDID }: HandleRecoveryReplyParams): void => {
    const sender = normalizeDID(senderDID)
    const answeredBy = answeredRequests.get(reply.requestID)
    if (answeredBy == null) answeredRequests.set(reply.requestID, new Set([sender]))
    else answeredBy.add(sender)
    while (answeredRequests.size > ANSWERED_REQUESTS_MAX) {
      const oldest = answeredRequests.keys().next().value
      if (oldest === undefined) break
      answeredRequests.delete(oldest)
    }
    recoveryWaiters.get(reply.requestID)?.receive(sender, reply.groupInfo)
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
        } catch (error) {
          reportOversizedReply('ledger', error)
        }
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
        handleRecoveryReply({
          reply: decodeRecoveryReply(frame.payload),
          senderDID: message.senderDID,
        })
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

  const requestGroupInfo = ({
    request,
    requestID,
    topicID,
    deadline,
  }: RequestGroupInfoParams): RecoveryReplies => {
    const remaining = deadline - monotonicNow()
    const wait = Math.max(0, Math.min(recoveryTimeoutMs, remaining))
    const atDeadline = remaining <= recoveryTimeoutMs
    const senders = new Set<string>()
    const received: Array<RendezvousOutcome> = []
    let ended: RendezvousOutcome | undefined
    let waiting: ((outcome: RendezvousOutcome) => void) | undefined
    const deliver = (outcome: RendezvousOutcome): boolean => {
      const resolve = waiting
      waiting = undefined
      resolve?.(outcome)
      return resolve != null
    }
    const close = (): void => {
      clearTimeout(timer)
      recoveryWaiters.delete(requestID)
    }
    const end = (outcome: RendezvousOutcome): void => {
      if (ended != null) return
      ended = outcome
      close()
      deliver(outcome)
    }
    const timer = setTimeout(() => end({ kind: 'timeout', atDeadline }), wait)
    recoveryWaiters.set(requestID, {
      receive: (senderDID, sealed) => {
        if (senders.has(senderDID)) return
        senders.add(senderDID)
        const reply: RendezvousOutcome = { kind: 'reply', sealed }
        if (!deliver(reply)) received.push(reply)
      },
      end,
    })
    void Promise.resolve(
      mux.publish({
        topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryRequest,
          payload: encodeRecoveryRequest({ requestID, request }),
        }),
      }),
    ).catch((error: unknown) => end({ kind: 'publish-failed', error }))
    return {
      next: async () => {
        const outcome = received.shift() ?? ended
        if (outcome != null) return outcome
        return await new Promise<RendezvousOutcome>((resolve) => {
          waiting = resolve
        })
      },
      close,
    }
  }

  return {
    confirmationWaiters,
    ledgerWaiters,
    recordCommitOutcome,
    onRendezvousMessage,
    requestGroupInfo,
    closeLog: () => {
      for (const waiter of [...confirmationWaiters.values()]) waiter.dispose('log-closed')
      for (const waiter of [...recoveryWaiters.values()]) waiter.end({ kind: 'log-closed' })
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
      for (const waiter of [...recoveryWaiters.values()]) waiter.end({ kind: 'disposed' })
      for (const timer of pendingReplies.values()) clearTimeout(timer)
      for (const timer of pendingLedgerReplies) clearTimeout(timer)
      pendingReplies.clear()
      pendingLedgerReplies.clear()
      ledgerWaiters.clear()
      answeredRequests.clear()
      publishedReplies.clear()
    },
  }
}
