import type { GroupPeerCommitParams, PendingCommit } from '@kumiai/rpc'
import { assert } from 'vitest'

export async function buildRequiredCommit(
  build: GroupPeerCommitParams['build'],
): Promise<PendingCommit> {
  const pending = await build()
  assert.isNotNull(pending)
  return pending
}
