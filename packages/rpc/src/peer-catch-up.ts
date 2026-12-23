import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'

import type { GroupMLS } from './crypto.js'
import { HubActivationError } from './errors.js'
import type { CommitCursorStore } from './peer-commit-cursor.js'
import type { CommitWalk } from './peer-commit-walk.js'
import type { PeerLane } from './peer-lane.js'
import type { LedgerBootstrap } from './peer-ledger-bootstrap.js'
import type { PeerState } from './peer-state.js'
import type { CommitCatchUp, GroupPeerParams } from './peer-types.js'

export type CatchUpParams = {
  state: PeerState
  host: Pick<GroupPeerParams<Record<string, ProtocolDefinition>>, 'mls'>
  lane: PeerLane
  commitCursor: CommitCursorStore
  commitWalk: CommitWalk
  ledgerBootstrap: LedgerBootstrap
  localDID: string
  monotonicNow: () => number
  recoveryTimeoutMs: number
  configured: () => Promise<void>
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  recoveryBlock: () => PeerState['recordBlock'] | PeerState['consistencyBlock']
  healIfRequested: () => Promise<void>
  isLogClosed: () => boolean
  assertLive: () => void
}

export function createCatchUpCommits(params: CatchUpParams): () => Promise<CommitCatchUp> {
  const {
    state,
    lane,
    commitCursor,
    commitWalk,
    ledgerBootstrap,
    localDID,
    monotonicNow,
    recoveryTimeoutMs,
    configured,
    ready,
    replayJournal,
    rebuildEpoch,
    recoveryBlock,
    healIfRequested,
    isLogClosed,
    assertLive,
  } = params
  const { mls } = params.host

  const isRecovering = (): boolean =>
    recoveryBlock() != null ||
    state.activeRecovery != null ||
    state.pendingRecovery != null ||
    state.openRecoveryRecord != null ||
    state.unresolvedRecoveryPublication ||
    state.anchorRecoveryPending ||
    state.awaitingBootstrap != null

  const isMember = async (port: GroupMLS): Promise<boolean> => {
    const entries = await port.rosterEntries()
    return entries.some((entry) => normalizeDID(entry.did) === localDID)
  }

  const catchUp = async (port: GroupMLS): Promise<CommitCatchUp> => {
    assertLive()
    if (isLogClosed()) return 'closed'
    await commitCursor.qualifyCommitCursor()
    assertLive()
    if (await replayJournal()) await rebuildEpoch()
    assertLive()
    if (!(await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
      assertLive()
      return isLogClosed() ? 'closed' : 'stranded'
    }
    await ledgerBootstrap.finalizeBootstrap(port)
    const reachedHead = await commitWalk.reconcileToHead()
    assertLive()
    const member = await isMember(port)
    assertLive()
    if (isLogClosed()) return 'closed'
    const proven = reachedHead && member && !state.stranded && !state.commitsUnproven
    return proven && !isRecovering() ? 'current' : 'stranded'
  }

  return async () => {
    await configured()
    assertLive()
    if (mls == null)
      throw new Error('catchUpCommits: this peer has no MLS port, so it has no commit log')
    if (state.hubIdentity != null)
      throw new HubActivationError({
        phase: 'configuration',
        cause: 'Anchored peers do not support catchUpCommits',
      })
    await ready()
    assertLive()
    const op = lane.runSerial(() => catchUp(mls))
    void op.catch(() => {}).then(() => healIfRequested())
    return op
  }
}
