import type { ProtocolDefinition } from '@enkaku/protocol'

import type { GroupMLS } from './crypto.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from './handshake.js'
import type { HubMux } from './hub-mux.js'
import type { PeerLane } from './peer-lane.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { PeerRendezvous } from './peer-rendezvous.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerParams } from './peer-types.js'
import { encodeLedgerRequest } from './recovery.js'

export type LedgerBootstrapHost = Pick<GroupPeerParams<Record<string, ProtocolDefinition>>, 'mls'>

export type LedgerBootstrapParams = {
  state: PeerState
  host: LedgerBootstrapHost
  lane: PeerLane
  mux: HubMux
  handshakes: PeerRendezvous
  owed: OwedIntent
  newPublishID: () => string
  monotonicNow: () => number
  recoveryTimeoutMs: number
  recoveryDeadlineMs: number
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  healIfRequested: () => Promise<void>
  pullCommits: () => Promise<boolean>
  repairRejoin: () => Promise<void>
  isLogClosed: () => boolean
  assertLive: () => void
  requestAppPull: () => void
  passFailed: (error: unknown) => void
}

export type LedgerBootstrap = {
  inFlightBootstraps: Set<Promise<void>>
  armLedgerRetry: () => void
  finalizeBootstrap: (port: GroupMLS) => Promise<void>
  finishBootstrap: (port: GroupMLS) => Promise<void>
  ensureLedger: (deadline: number) => Promise<boolean>
  clearRetry: () => void
  finishGathers: () => void
}

export function createLedgerBootstrap(params: LedgerBootstrapParams): LedgerBootstrap {
  const {
    state,
    lane,
    mux,
    handshakes,
    owed,
    newPublishID,
    monotonicNow,
    recoveryTimeoutMs,
    recoveryDeadlineMs,
    ready,
    replayJournal,
    rebuildEpoch,
    healIfRequested,
    pullCommits,
    repairRejoin,
    isLogClosed,
    assertLive,
    requestAppPull,
    passFailed,
  } = params
  const { mls } = params.host
  const inFlightBootstraps = new Set<Promise<void>>()
  const ledgerGatherFinishes = new Set<() => void>()

  let ledgerRetryTimer: ReturnType<typeof setTimeout> | undefined
  const armLedgerRetry = (): void => {
    if (state.disposed || isLogClosed() || ledgerRetryTimer != null) return
    ledgerRetryTimer = setTimeout(() => {
      ledgerRetryTimer = undefined
      if (state.disposed) return
      let ledgerReady = false
      void ready()
        .then(() => {
          if (state.disposed) return
          return lane.runSerial(async () => {
            if (state.disposed || isLogClosed()) return
            const replayed = await replayJournal()
            if (mls != null && (await ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
              ledgerReady = true
              await finalizeBootstrap(mls)
            }
            if (state.disposed) return
            const pulled = await pullCommits()
            if (!state.disposed && (replayed || pulled)) await rebuildEpoch()
          })
        })
        .catch(passFailed)
        .then(() => (ledgerReady ? healIfRequested() : undefined))
    }, state.ledgerRetryBackoff)
    state.ledgerRetryBackoff = Math.min(state.ledgerRetryBackoff * 2, 60_000)
  }

  const finalizeBootstrap = async (port: GroupMLS): Promise<void> => {
    assertLive()
    if (!isLogClosed()) await finishBootstrap(port)
  }

  const finishBootstrap = async (port: GroupMLS): Promise<void> => {
    if (state.awaitingBootstrap == null) return
    if (
      state.awaitingBootstrap.publishID != null &&
      (state.unresolvedRecoveryPublication ||
        state.recordBlock != null ||
        state.consistencyBlock != null ||
        state.pendingRecovery?.record.publishID === state.awaitingBootstrap.publishID ||
        state.openRecoveryRecord?.publishID === state.awaitingBootstrap.publishID)
    )
      return
    const { attemptID, trigger, entries } = state.awaitingBootstrap
    await repairRejoin()
    assertLive()
    await owed.settleHeldEntries({ port, bootstrapEntries: entries })
    if (state.bootstrapHealRequested) {
      state.healRequested = false
      state.bootstrapHealRequested = false
    }
    state.recoveryGeneration += 1
    lane.closeEpisode()
    requestAppPull()
    if (state.commitTopicID != null) {
      lane.emitRecovery({ phase: 'bootstrapped', groupID: state.commitTopicID, attemptID, trigger })
    }
  }

  const ensureLedger = async (deadline: number): Promise<boolean> => {
    if (mls == null || state.rendezvousTopicID == null) return true
    await repairRejoin()
    if (state.disposed) return false
    const port = mls
    const topicID = state.rendezvousTopicID
    const complete = await port.isLedgerComplete()
    if (state.disposed) return false
    if (complete) return true
    if (isLogClosed()) return false

    const requestID = newPublishID()
    const request = await port.createRecoveryRequest({
      purpose: 'ledger',
      requestID,
      deadlineMs: Math.max(recoveryTimeoutMs, recoveryDeadlineMs),
    })
    if (state.disposed) return false
    const bootstrapped = await new Promise<boolean>((resolve) => {
      let settled = false
      const bootstraps = new Set<Promise<void>>()
      const finish = (complete: boolean): void => {
        if (settled) return
        settled = true
        handshakes.ledgerWaiters.delete(requestID)
        ledgerGatherFinishes.delete(finishOnDispose)
        clearTimeout(timer)
        if (bootstraps.size === 0) resolve(complete && !state.disposed)
        else
          void Promise.allSettled([...bootstraps]).then((results) => {
            resolve(
              !state.disposed &&
                (complete || results.some((result) => result.status === 'fulfilled')),
            )
          })
      }
      const finishOnDispose = () => finish(false)
      const timer = setTimeout(() => finish(false), Math.max(0, deadline - monotonicNow()))
      ledgerGatherFinishes.add(finishOnDispose)
      handshakes.ledgerWaiters.set(requestID, (sealed) => {
        void (async () => {
          if (settled || state.disposed) return
          try {
            const tokens = await port.openSealedLedger({ sealed, requestID })
            if (tokens == null) return
            if (settled || state.disposed) return
            const bootstrap = port.bootstrapLedger(tokens)
            bootstraps.add(bootstrap)
            inFlightBootstraps.add(bootstrap)
            try {
              await bootstrap
            } finally {
              bootstraps.delete(bootstrap)
              inFlightBootstraps.delete(bootstrap)
            }
            finish(true)
          } catch {}
        })()
      })
      void mux
        .publish({
          topicID,
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.ledgerRequest,
            payload: encodeLedgerRequest({ requestID, request }),
          }),
        })
        .catch(() => {})
    })
    if (bootstrapped) await owed.settleHeldEntries({ port })
    return bootstrapped
  }

  return {
    inFlightBootstraps,
    armLedgerRetry,
    finalizeBootstrap,
    finishBootstrap,
    ensureLedger,
    clearRetry: () => {
      if (ledgerRetryTimer != null) clearTimeout(ledgerRetryTimer)
      ledgerRetryTimer = undefined
    },
    finishGathers: () => {
      for (const finish of [...ledgerGatherFinishes]) finish()
    },
  }
}
