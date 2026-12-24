import type { ProtocolDefinition } from '@enkaku/protocol'

import type { GroupMLS } from './crypto.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from './handshake.js'
import type { HubMux } from './hub-mux.js'
import type { PeerLane } from './peer-lane.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { PeerRendezvous } from './peer-rendezvous.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerParams, RecoveryTrigger } from './peer-types.js'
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
  repairRejoin: () => Promise<void>
  isLogClosed: () => boolean
  assertLive: () => void
  requestAppPull: () => void
  owePass: () => void
}

export type BootstrapAttempt = { attemptID: string; trigger: RecoveryTrigger }
export type SettleBootstrapParams = BootstrapAttempt & { port: GroupMLS; entries: Array<string> }

export type LedgerBootstrap = {
  inFlightBootstraps: Set<Promise<void>>
  settleBootstrap: (params: SettleBootstrapParams) => Promise<void>
  bootstrapReported: () => void
  finalizeBootstrap: (port: GroupMLS) => Promise<void>
  finishBootstrap: (port: GroupMLS) => Promise<void>
  ensureLedger: (deadline: number) => Promise<boolean>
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
    repairRejoin,
    isLogClosed,
    assertLive,
    requestAppPull,
    owePass,
  } = params
  const { mls } = params.host
  const inFlightBootstraps = new Set<Promise<void>>()
  const ledgerGatherFinishes = new Set<() => void>()

  let owedEvent: BootstrapAttempt | undefined

  const settleBootstrap = async ({
    port,
    entries,
    ...attempt
  }: SettleBootstrapParams): Promise<void> => {
    owedEvent = attempt
    try {
      await owed.settleHeldEntries({ port, bootstrapEntries: entries })
    } catch (error) {
      owePass()
      throw error
    }
  }

  const finalizeBootstrap = async (port: GroupMLS): Promise<void> => {
    assertLive()
    if (!isLogClosed()) await finishBootstrap(port)
  }

  const finishBootstrap = async (port: GroupMLS): Promise<void> => {
    const awaiting = state.awaitingBootstrap
    if (awaiting != null) {
      if (
        awaiting.publishID != null &&
        (state.unresolvedRecoveryPublication ||
          state.recordBlock != null ||
          state.consistencyBlock != null ||
          state.pendingRecovery?.record.publishID === awaiting.publishID ||
          state.openRecoveryRecord?.publishID === awaiting.publishID)
      )
        return
      const { attemptID, trigger, entries } = awaiting
      await repairRejoin()
      assertLive()
      await settleBootstrap({ port, attemptID, trigger, entries })
    }
    if (owedEvent == null) return
    const attempt = owedEvent
    owedEvent = undefined
    if (state.bootstrapHealRequested) {
      state.healRequested = false
      state.bootstrapHealRequested = false
    }
    state.recoveryGeneration += 1
    lane.closeEpisode()
    requestAppPull()
    if (state.commitTopicID != null) {
      lane.emitRecovery({ phase: 'bootstrapped', groupID: state.commitTopicID, ...attempt })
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
    else if (!state.disposed) owePass()
    return bootstrapped
  }

  return {
    inFlightBootstraps,
    settleBootstrap,
    bootstrapReported: () => {
      owedEvent = undefined
    },
    finalizeBootstrap,
    finishBootstrap,
    ensureLedger,
    finishGathers: () => {
      for (const finish of [...ledgerGatherFinishes]) finish()
    },
  }
}
