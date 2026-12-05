import type { SerializedGroupState } from '@kumiai/mls'
import type { PendingAppFrame } from '@kumiai/rpc'

export type GroupStateVersion = { epoch: number; stateVersion: number }

export type StoredGroupState =
  | {
      deleted: false
      serialized: SerializedGroupState
      stateVersion: number
      senderGenerationHWM: number
    }
  | { deleted: true; epoch: number; stateVersion: number }

export type SaveGroupStateParams = {
  groupID: string
  serialized: SerializedGroupState
  stateVersion: number
  expected: GroupStateVersion | null
}

export type SaveOpenedGroupStateParams = {
  groupID: string
  serialized: SerializedGroupState
  stateVersion: number
  expected: GroupStateVersion
  record: PendingAppFrame
}

export type DeleteGroupStateParams = {
  groupID: string
  expected: GroupStateVersion
}

export type ReserveSenderGenerationsParams = {
  groupID: string
  epoch: number
  current: number
  size: number
  expectedHWM: number
  senderState?: { mlsState: Uint8Array; stateVersion: number }
}

export type GroupStateStore = {
  get(
    groupID: string,
    options?: { includeDeleted?: boolean },
  ): Promise<StoredGroupState | undefined>
  save(params: SaveGroupStateParams): Promise<boolean>
  saveOpened(params: SaveOpenedGroupStateParams): Promise<boolean>
  delete(params: DeleteGroupStateParams): Promise<boolean>
  listGroupIDs(): Promise<Array<string>>
  reserveSenderGenerations(params: ReserveSenderGenerationsParams): Promise<number | null>
}
