import {
  type LaneResult,
  type LostCommit,
  type PendingCommit,
  RecoveryRequiredError,
} from './commit.js'
import type { GroupPeer } from './peer-types.js'
import type { GroupProtocolDefinition } from './protocol.js'

export type CommitDriverPeer = Pick<GroupPeer<Record<string, GroupProtocolDefinition>>, 'commit'>
export type RecoveryDriverPeer = Pick<
  GroupPeer<Record<string, GroupProtocolDefinition>>,
  'commit' | 'recover'
>
export type PeerRecoveryResult = { advanced: boolean; reenact: Array<string> }
export type CommitBuildRetry = (params: { error: unknown }) => Promise<boolean>
export type ReissueLedgerTokensParams = {
  peer: CommitDriverPeer
  tokens: Array<string>
  readLedger: () => Promise<Array<string>>
  tokenID: (token: string) => string
  build: (tokens: Array<string>) => () => Promise<PendingCommit>
  retryBuild?: CommitBuildRetry
}
export type LaneResultHandlers = {
  onLostMembership: (lost: Extract<LostCommit, { kind: 'invite' | 'remove' }>) => Promise<void>
  onLostLedger: (lost: Extract<LostCommit, { kind: 'ledger' }>) => Promise<void>
  onReenact: (tokens: Array<string>) => Promise<unknown>
  onHousekeepingError?: (error: unknown) => void
}
export type SettleLaneResultParams = { result: LaneResult; handlers: LaneResultHandlers }
export type CommitThroughPeerParams = {
  peer: CommitDriverPeer
  build: () => Promise<PendingCommit>
  handlers: LaneResultHandlers
  retryBuild?: CommitBuildRetry
}
export type CommitWithRecoveryParams = Omit<CommitThroughPeerParams, 'peer'> & {
  peer: RecoveryDriverPeer
  loadAnchor: () => Promise<{ pending?: unknown } | null | undefined>
  gatherLedger: () => Promise<unknown>
  recoveryHeld?: () => boolean
  onRecoveryError?: (error: unknown) => void
}
export type RecoverThroughPeerParams = { peer: RecoveryDriverPeer; handlers: LaneResultHandlers }

type CommitRebuildingParams = {
  peer: CommitDriverPeer
  build: () => Promise<PendingCommit>
  retryBuild?: CommitBuildRetry
}

async function commitRebuilding(params: CommitRebuildingParams): Promise<LaneResult> {
  for (;;) {
    try {
      return await params.peer.commit({ build: params.build })
    } catch (error) {
      if (params.retryBuild == null) throw error
      if ((await params.retryBuild({ error })) !== true) throw error
    }
  }
}

export function isRecoveryRequired(error: unknown): boolean {
  return (
    error instanceof RecoveryRequiredError ||
    (typeof error === 'object' &&
      error != null &&
      (error as { name?: unknown }).name === 'RecoveryRequiredError')
  )
}

export async function reissueLedgerTokens(params: ReissueLedgerTokensParams): Promise<boolean> {
  const held = await params.readLedger()
  const heldIDs = new Set(held.map((token) => params.tokenID(token)))
  const surviving = params.tokens.filter((token) => !heldIDs.has(params.tokenID(token)))
  if (surviving.length === 0) return false
  const build = params.build(surviving)
  await commitRebuilding({ peer: params.peer, build, retryBuild: params.retryBuild })
  return true
}

export async function settleLaneResult({
  result,
  handlers,
}: SettleLaneResultParams): Promise<void> {
  try {
    const lost = result.lost
    if (lost != null) {
      if (lost.kind === 'invite' || lost.kind === 'remove') {
        await handlers.onLostMembership(lost)
      } else if (lost.kind === 'ledger') {
        await handlers.onLostLedger(lost)
      }
    }
    const reenact = result.reenact
    if (reenact != null && reenact.length > 0) {
      await handlers.onReenact(reenact)
    }
  } catch (error) {
    handlers.onHousekeepingError?.(error)
  }
}

export async function commitThroughPeer(params: CommitThroughPeerParams): Promise<LaneResult> {
  const result = await commitRebuilding(params)
  await settleLaneResult({ result, handlers: params.handlers })
  return result
}

export async function commitWithRecovery(params: CommitWithRecoveryParams): Promise<LaneResult> {
  const {
    peer,
    build,
    handlers,
    retryBuild,
    loadAnchor,
    gatherLedger,
    recoveryHeld,
    onRecoveryError,
  } = params
  const commitParams = { peer, build, handlers, retryBuild }
  try {
    return await commitThroughPeer(commitParams)
  } catch (error) {
    if (!isRecoveryRequired(error)) throw error
    const anchor = await loadAnchor()
    if (anchor?.pending == null) {
      await gatherLedger()
      try {
        return await commitThroughPeer(commitParams)
      } catch (afterGather) {
        if (!isRecoveryRequired(afterGather)) throw afterGather
      }
    }
    if (recoveryHeld?.() === true) throw error
    const recovery = await peer.recover().catch((recoveryError: unknown) => {
      onRecoveryError?.(recoveryError)
      throw error
    })
    await settleLaneResult({ result: { reenact: recovery.reenact }, handlers })
    if (!recovery.advanced) throw error
    return await commitThroughPeer(commitParams)
  }
}

export async function recoverThroughPeer(
  params: RecoverThroughPeerParams,
): Promise<PeerRecoveryResult> {
  const result = await params.peer.recover()
  await settleLaneResult({ result: { reenact: result.reenact }, handlers: params.handlers })
  return result
}
