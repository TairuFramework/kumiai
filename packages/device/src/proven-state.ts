import type { AppOutbox, CommitCatchUp, CommitCursor, GroupPeer } from '@kumiai/rpc'

import type { DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import type { DeviceStorage } from './storage.js'

export type ProvingPeer = Pick<GroupPeer<DeviceProtocols>, 'catchUpCommits'>
export type ReadProvenPositionParams = {
  cursor: CommitCursor | null
  epoch: number
  logSource: string
}

export function readProvenPosition({
  cursor,
  epoch,
  logSource,
}: ReadProvenPositionParams): string | undefined {
  if (cursor == null || cursor.unproven === true || cursor.stranded === true) return undefined
  if (cursor.epoch !== epoch || cursor.source !== logSource) return undefined
  return cursor.position ?? undefined
}

export function watchOutbox(outbox: AppOutbox, onUnproven: () => void): AppOutbox {
  return {
    getCommitCursor: () => outbox.getCommitCursor(),
    putCommitCursor: async (cursor) => {
      await outbox.putCommitCursor(cursor)
      if (cursor?.unproven === true) onUnproven()
    },
    put: (entry) => outbox.put(entry),
    list: () => outbox.list(),
    remove: (seq) => outbox.remove(seq),
    clear: () => outbox.clear(),
  }
}

export type MoveCursorParams = {
  cursor: CommitCursor | null
  epoch: number
  logSource: string
}

export function moveCursor({ cursor, epoch, logSource }: MoveCursorParams): CommitCursor | null {
  if (cursor == null) return null
  if (cursor.unproven !== true && cursor.stranded !== true && cursor.epoch === epoch) return null
  return { source: logSource, position: null, epoch, unproven: true }
}

export function createUnprovenError(): Error {
  return DeviceErrors.create('GROUP_STATE_UNPROVEN', {
    message: 'This device cannot prove the state of the group and waits for a recovery',
  })
}

export type ProvenStateParams<TScope> = {
  storage: DeviceStorage<TScope>
  groupID: string
  creatorManaged: boolean
  onProof?(state: CommitCatchUp): void
}
export type ProvenState = {
  check(peer: ProvingPeer): Promise<CommitCatchUp | undefined>
  confirm(): Promise<void>
  assertCurrent(peer: ProvingPeer): Promise<void>
  assertStored(): Promise<void>
  logPosition(params: { epoch: number; logSource: string }): Promise<string | undefined>
}

export function createProvenState<TScope>({
  storage,
  groupID,
  creatorManaged,
  onProof,
}: ProvenStateParams<TScope>): ProvenState {
  const check = async (peer: ProvingPeer): Promise<CommitCatchUp | undefined> => {
    if (!creatorManaged) return undefined
    const state = await peer.catchUpCommits()
    if (state === 'stranded') onProof?.(state)
    return state
  }
  const readCursor = async () =>
    (await storage.group(storage.base, groupID)).appOutbox.getCommitCursor()
  return {
    check,
    confirm: async () => {
      if ((await readCursor())?.unproven !== true) onProof?.('current')
    },
    assertCurrent: async (peer) => {
      if ((await check(peer)) === 'stranded') throw createUnprovenError()
    },
    assertStored: async () => {
      if (!creatorManaged) return
      if ((await readCursor())?.unproven !== true) return
      onProof?.('stranded')
      throw createUnprovenError()
    },
    logPosition: async (params) =>
      creatorManaged ? readProvenPosition({ ...params, cursor: await readCursor() }) : undefined,
  }
}
