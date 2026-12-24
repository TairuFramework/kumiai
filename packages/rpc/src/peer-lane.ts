import type { ProtocolDefinition } from '@enkaku/protocol'

import { notifyHost } from './host-notice.js'
import type { PeerState } from './peer-state.js'
import type {
  GroupPeerParams,
  RecoveryEvent,
  StrandConfidence,
  StrandObservation,
} from './peer-types.js'

const CONFIDENCE_RANK: Record<StrandConfidence, number> = {
  claimed: 0,
  observed: 1,
  authenticated: 2,
}

export type PeerLaneHost = Pick<
  GroupPeerParams<Record<string, ProtocolDefinition>>,
  'onStrand' | 'onRecovery'
>

export type PeerLaneParams = {
  state: PeerState
  host: PeerLaneHost
  recoveryBlock: () => PeerState['recordBlock'] | PeerState['consistencyBlock']
  healIfRequested: () => Promise<void>
  onOperationEnd: () => void
}

export type PeerLane = {
  runSerial: <T>(fn: () => Promise<T>) => Promise<T>
  post: (notice: () => void) => void
  emitRecovery: (event: RecoveryEvent) => void
  observeStrand: (observation: Omit<StrandObservation, 'groupID'>) => void
  closeEpisode: () => void
  flush: () => void
  tail: () => Promise<void>
  inSerial: () => boolean
}

export function createPeerLane(params: PeerLaneParams): PeerLane {
  const { state, host, recoveryBlock, healIfRequested, onOperationEnd } = params
  let appNoticeInSerial = false
  let episode: { strongest: StrandConfidence } | null = null
  let hostOutbox: Array<() => void> = []
  let recoveryNotices: Array<() => void> = []
  const emitStrand = (observation: StrandObservation): void => {
    hostOutbox.push(() => notifyHost((value) => host.onStrand?.(value), observation))
  }
  const emitRecovery = (event: RecoveryEvent): void => {
    recoveryNotices.push(() => notifyHost((value) => host.onRecovery?.(value), event))
  }
  const observeStrand = (observation: Omit<StrandObservation, 'groupID'>): void => {
    state.bootstrapHealRequested = false
    if (state.commitTopicID == null) return
    if (
      episode != null &&
      CONFIDENCE_RANK[observation.confidence] <= CONFIDENCE_RANK[episode.strongest]
    )
      return
    episode = { strongest: observation.confidence }
    emitStrand({ ...observation, groupID: state.commitTopicID })
  }
  const closeEpisode = (): void => {
    episode = null
  }
  const flushHostOutbox = (): void => {
    const batch = hostOutbox
    hostOutbox = []
    for (const notice of batch) notice()
    if (state.activeRecovery == null) {
      const recoveries = recoveryNotices
      recoveryNotices = []
      for (const notice of recoveries) notice()
    }
  }

  const healAfterRepair = (wasBlocked: boolean): void => {
    if (!wasBlocked || recoveryBlock() != null || state.bootstrapHealRequested) return
    queueMicrotask(() => void healIfRequested())
  }

  let commitTail: Promise<void> = Promise.resolve()
  const runSerial = <T>(fn: () => Promise<T>): Promise<T> => {
    let wasBlocked = false
    const op = commitTail.then(async () => {
      wasBlocked = recoveryBlock() != null
      state.journalReplayed = false
      appNoticeInSerial = true
      try {
        if (state.retryRecoveryAdoption != null) await state.retryRecoveryAdoption()
        return await fn()
      } finally {
        onOperationEnd()
        appNoticeInSerial = false
      }
    })
    commitTail = op.then(
      () => {},
      () => {},
    )
    return op.then(
      (value) => {
        flushHostOutbox()
        healAfterRepair(wasBlocked)
        state.logDelivery?.trigger()
        return value
      },
      (error: unknown) => {
        flushHostOutbox()
        healAfterRepair(wasBlocked)
        state.logDelivery?.trigger()
        throw error
      },
    )
  }

  return {
    runSerial,
    post: (notice) => {
      hostOutbox.push(notice)
    },
    emitRecovery,
    observeStrand,
    closeEpisode,
    flush: flushHostOutbox,
    tail: () => commitTail,
    inSerial: () => appNoticeInSerial,
  }
}
