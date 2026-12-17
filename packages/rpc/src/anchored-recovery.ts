import type { HubMux } from './hub-mux.js'
import type { HubProofManager } from './hub-proof.js'
import type { OpenRecoveryRecord } from './recovery-record.js'

export type FinishAnchoredRecoveryParams = {
  record: OpenRecoveryRecord
  proofs: HubProofManager
  mux: HubMux
  commitTopicID: string
  prepare: () => Promise<void>
  checkLifecycle: () => Promise<void>
  buildRuntime: () => Promise<void>
  clearRecord: () => Promise<void>
  signal: AbortSignal
}

export async function finishAnchoredRecovery(params: FinishAnchoredRecoveryParams): Promise<void> {
  const { signal } = params
  signal.throwIfAborted()
  await params.proofs.proveInstalled()
  signal.throwIfAborted()
  await params.prepare()
  signal.throwIfAborted()
  params.mux.rearmTopic(params.commitTopicID)
  signal.throwIfAborted()
  await params.checkLifecycle()
  signal.throwIfAborted()
  await params.buildRuntime()
  signal.throwIfAborted()
  await params.clearRecord()
}
