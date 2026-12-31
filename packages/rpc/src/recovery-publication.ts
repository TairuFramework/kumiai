import { getHubErrorReason } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { CodedError } from '@sozai/error'

import { PeerErrors } from './error-registry.js'
import type { OpenRecoveryRecord } from './recovery-record.js'

export type PublishDelegatedAttemptParams = {
  record: OpenRecoveryRecord
  chain: HubChainCapability
  publish: () => Promise<{ sequenceID: string }>
}

export type DelegatedPublication = { kind: 'accepted'; position: string } | { kind: 'refused' }

export type RecoveryConsistencyErrorParams = { publishID: string; child: string; cause: unknown }

export class RecoveryConsistencyError extends CodedError {
  #publishID: string
  #child: string

  constructor({ publishID, child, cause }: RecoveryConsistencyErrorParams) {
    super(
      PeerErrors.params('RECOVERY_PUBLICATION_INCONSISTENT', {
        message: `Inconsistent recovery publication ${publishID} for child ${child}`,
        cause,
      }),
    )
    this.name = 'RecoveryConsistencyError'
    this.#publishID = publishID
    this.#child = child
  }

  get publishID(): string {
    return this.#publishID
  }

  get child(): string {
    return this.#child
  }
}

export async function publishDelegatedAttempt({
  record,
  chain,
  publish,
}: PublishDelegatedAttemptParams): Promise<DelegatedPublication> {
  const delegated = record.attempt.delegated
  if (delegated == null) throw new Error('Missing delegated recovery attempt')
  try {
    return { kind: 'accepted', position: (await publish()).sequenceID }
  } catch (error) {
    const reason = getHubErrorReason(error)
    if (reason === 'HEAD_MISMATCH' || reason === 'SUPERSEDED') return { kind: 'refused' }
    if (reason !== 'INVALID_STATEMENT') throw error
  }
  const info = await chain.info({
    chainID: delegated.chainID,
    nodes: [delegated.parent, delegated.child],
  })
  const child = info.nodes?.find((node) => node.nodeID === delegated.child)
  if (child == null) throw new Error('Missing delegated child in chain info')
  if (child.state === null) return { kind: 'refused' }
  try {
    return { kind: 'accepted', position: (await publish()).sequenceID }
  } catch (cause) {
    if (getHubErrorReason(cause) === 'INVALID_STATEMENT') {
      const error = new RecoveryConsistencyError({
        publishID: record.publishID,
        child: delegated.child,
        cause,
      })
      throw error
    }
    throw cause
  }
}
