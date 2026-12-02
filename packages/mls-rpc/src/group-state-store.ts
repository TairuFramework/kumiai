import type { SerializedGroupState } from '@kumiai/mls'

/** The row a compare-and-swap write expects to replace. */
export type GroupStateVersion = { epoch: number; stateVersion: number }

export type StoredGroupState =
  | {
      deleted: false
      serialized: SerializedGroupState
      /** Orders secret-tree mutations within one epoch. */
      stateVersion: number
      /** Highest sender generation reserved in this epoch; 0 after an epoch change. */
      senderGenerationHWM: number
    }
  | { deleted: true; epoch: number; stateVersion: number }

export type SaveGroupStateParams = {
  groupID: string
  serialized: SerializedGroupState
  stateVersion: number
  /** `null` inserts only when no row exists, a tombstone included. */
  expected: GroupStateVersion | null
}

export type DeleteGroupStateParams = {
  groupID: string
  expected: GroupStateVersion
}

export type ReserveSenderGenerationsParams = {
  groupID: string
  epoch: number
  /** The sender generation encryption has reached. */
  current: number
  /** How many generations past `current` to reserve. */
  size: number
  /** The high-water mark the caller last saw; a different stored mark returns `null`. */
  expectedHWM: number
  /**
   * Stored in place, without moving the version, when the row is still at `stateVersion` and
   * this reservation is still the latest. Its sender generation must not exceed `current`.
   */
  senderState?: { mlsState: Uint8Array; stateVersion: number }
}

/**
 * One device's persisted MLS group state, one row per group. The host binds the device and the
 * clock. Writes are compare-and-swap: a `false` answer means another writer won.
 *
 * The port owns no transaction. A host may bind an instance to one of its own, so the row write
 * commits or rolls back with the host's other writes.
 */
export type GroupStateStore = {
  /** Tombstones are hidden unless `includeDeleted` is set. */
  get(
    groupID: string,
    options?: { includeDeleted?: boolean },
  ): Promise<StoredGroupState | undefined>
  /**
   * With `expected`, replaces the row at exactly that epoch and version, a tombstone included.
   * Returns false when the row moved or `serialized.epoch` is below `expected.epoch`, and throws
   * when `stateVersion` does not advance past `expected.stateVersion`.
   */
  save(params: SaveGroupStateParams): Promise<boolean>
  /** Tombstones the row at exactly `expected`, advancing its version by one. */
  delete(params: DeleteGroupStateParams): Promise<boolean>
  /** Groups with a live row; tombstones excluded. */
  listGroupIDs(): Promise<Array<string>>
  /**
   * Raises the sender high-water mark to at least `current + size` and returns it, or `null`
   * when the stored mark is not `expectedHWM`. Throws when no live row is at `epoch`.
   */
  reserveSenderGenerations(params: ReserveSenderGenerationsParams): Promise<number | null>
}
