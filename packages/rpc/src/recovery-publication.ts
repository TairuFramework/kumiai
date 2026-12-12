import { HUB_ERROR_CODES, hubErrorCodeOf } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'

import type { OpenRecoveryRecord } from './recovery-record.js'

export type PublishDelegatedAttemptParams = {
  record: OpenRecoveryRecord
  chain: HubChainCapability
  publish: () => Promise<{ sequenceID: string }>
}

export type DelegatedPublication = { kind: 'accepted'; position: string } | { kind: 'refused' }

export type RecoveryConsistencyErrorParams = { publishID: string; child: string; cause: unknown }

export class RecoveryConsistencyError extends Error {
  #publishID: string
  #child: string

  constructor({ publishID, child, cause }: RecoveryConsistencyErrorParams) {
    super(`Inconsistent recovery publication ${publishID} for child ${child}`, { cause })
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
    const code = hubErrorCodeOf(error)
    if (code === HUB_ERROR_CODES.headMismatch || code === HUB_ERROR_CODES.superseded)
      return { kind: 'refused' }
    if (code !== HUB_ERROR_CODES.invalidStatement) throw error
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
    if (hubErrorCodeOf(cause) === HUB_ERROR_CODES.invalidStatement) {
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
