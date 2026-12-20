import type { HubChainCapability } from '@kumiai/hub-tunnel'

import type { CommitJournal } from './commit.js'
import type { GroupMLS } from './crypto.js'

export const CONTROLLER_KEY_ALGORITHM = 'Ed25519'
export type ControllerKeyAlgorithm = typeof CONTROLLER_KEY_ALGORITHM

export type ControllerKey = { alg: ControllerKeyAlgorithm; bytes: Uint8Array }
export type ControllerSignature = { alg: ControllerKeyAlgorithm; bytes: Uint8Array }
export type AdoptionRecord = {
  publishID: string
  audience: string
  parentNodeID: string
  childNodeID: string
  parentEpoch: number
  signerKey: ControllerKey | null
  signerIndex: number
  handover: { index: number; successorKey: ControllerKey } | null
}
export type AdoptionObligations = {
  put(record: AdoptionRecord): Promise<void>
  list(): Promise<Array<AdoptionRecord>>
  clear(publishID: string): Promise<void>
}
export type ControllerSignRequest = {
  groupID: string
  publishID: string
  genesisKey: ControllerKey
  controllerKey: ControllerKey
  statement: Uint8Array
  signal?: AbortSignal
}
export type ControllerSigner = {
  controllerKey(params: { genesisKey: ControllerKey }): Promise<ControllerKey>
  signController(request: ControllerSignRequest): Promise<ControllerSignature | null>
}
export type SecurityNoticeContext = { groupID: string; chainID: string; audience: string }
export type SecurityNotice = SecurityNoticeContext &
  (
    | {
        kind: 'forkDetected'
        parentNodeID: string
        childNodeID: string
        adoptedChildNodeID: string | null
      }
    | { kind: 'superseded'; nodeID: string }
    | {
        kind: 'controllerMismatch'
        hubIndex: number
        localIndex: number
        hubKey: ControllerKey | null
        localKey: ControllerKey | null
      }
    | { kind: 'epochKeyMismatch'; nodeID: string | null }
    | { kind: 'rollbackSuspected'; nodeID: string; epoch: number }
    | {
        kind: 'controllerAdoptionPending'
        publishID: string
        parentNodeID: string
        childNodeID: string
        controllerKey: ControllerKey | null
        reason: 'noSigner' | 'noController' | 'deferred' | 'failed' | 'otherHub'
      }
  )
export type OnSecurityNotice = (notice: SecurityNotice) => void | Promise<void>
export type ProvedPosition = { audience: string; chainID: string; nodeID: string; epoch: number }
export type AdoptionTrigger = 'startup' | 'reconnect' | 'adoptedRotation' | 'hostRequest' | 'timer'
export type AdoptionState = 'reconciling' | 'ready' | 'blocked' | 'stranded' | 'disposed'
export type AdoptionResult = { state: AdoptionState; pending: number }
export type CreateAdoptionCoordinatorParams = {
  groupID: string
  genesisKey: ControllerKey
  obligations: AdoptionObligations
  journal: CommitJournal
  mls: Pick<GroupMLS, 'hubController'>
  chain: () => HubChainCapability | undefined
  runInLane: <T>(work: () => Promise<T>) => Promise<T>
  replayJournal: (params: { signal: AbortSignal }) => Promise<void>
  catchUp: (params: { signal: AbortSignal }) => Promise<'complete' | 'stranded'>
  readProved: () => Promise<ProvedPosition | null>
  signer?: ControllerSigner
  onSecurityNotice?: OnSecurityNotice
  onError?: (params: { error: unknown; trigger: AdoptionTrigger }) => void
  signal?: AbortSignal
}
export type AdoptionCoordinator = {
  reconcile(params: { trigger: AdoptionTrigger }): Promise<AdoptionResult>
  checkInLane(params: { trigger: AdoptionTrigger }): Promise<AdoptionResult>
  state(): AdoptionState
  dispose(): void
  drained(): Promise<void>
}
