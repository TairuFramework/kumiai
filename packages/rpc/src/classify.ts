import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'

import type { CommitHeader } from './crypto.js'

export type CommitDisposition =
  | { row: 'apply' }
  | { row: 'ahead' }
  | { row: 'history' }
  | { row: 'fork'; appliedSequenceID: string; branch: 'winning' | 'losing' }
  | { row: 'own-unmerged' }
  | { row: 'poison' }

export const UNKNOWN_FRAME_VERSION = 'unknown-frame-version'

export type CommitFrameEvidence = CommitHeader | null | typeof UNKNOWN_FRAME_VERSION

export type AppliedCommit = {
  sequenceID: string
  digest: string
}

export function digestAppliedCommit(commit: Uint8Array): string {
  return toB64U(sha256(commit))
}

export type CommitClassifierState = {
  localDID: string
  epoch: number
  appliedByEpoch: ReadonlyMap<number, AppliedCommit>
}

export type ClassifyCommitParams = {
  header: CommitFrameEvidence
  sequenceID: string
  commitDigest: string | null
  state: CommitClassifierState
}

export function classifyCommit({
  header,
  sequenceID,
  commitDigest,
  state,
}: ClassifyCommitParams): CommitDisposition {
  if (header === UNKNOWN_FRAME_VERSION) return { row: 'ahead' }

  if (header == null) return { row: 'poison' }

  if (header.epoch > state.epoch) return { row: 'ahead' }

  if (header.epoch < state.epoch) {
    const applied = state.appliedByEpoch.get(header.epoch)
    if (applied == null) return { row: 'history' }
    if (commitDigest != null && commitDigest === applied.digest) return { row: 'history' }
    if (commitDigest == null) return { row: 'history' }
    return {
      row: 'fork',
      appliedSequenceID: applied.sequenceID,
      branch: sequenceID < applied.sequenceID ? 'losing' : 'winning',
    }
  }

  if (header.committerDID == null) return { row: 'poison' }

  if (header.committerDID === state.localDID) return { row: 'own-unmerged' }

  return { row: 'apply' }
}
