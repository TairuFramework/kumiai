import type {
  ConformanceGroupState,
  ConformanceGroupStateStore,
  ConformanceStoredGroupState,
} from './group-state-store.js'

type Row = {
  serialized: ConformanceGroupState
  stateVersion: number
  senderGenerationHWM: number
  deleted: boolean
}

const copyState = (state: ConformanceGroupState): ConformanceGroupState => ({
  ...state,
  mlsState: state.mlsState.slice(),
})

export type MemoryGroupStateStore = ConformanceGroupStateStore

export function createMemoryGroupStateStore(): MemoryGroupStateStore {
  const rows = new Map<string, Row>()

  const read = (row: Row): ConformanceStoredGroupState => {
    if (row.deleted) {
      return { deleted: true, epoch: row.serialized.epoch, stateVersion: row.stateVersion }
    }
    return {
      deleted: false,
      serialized: copyState(row.serialized),
      stateVersion: row.stateVersion,
      senderGenerationHWM: row.senderGenerationHWM,
    }
  }

  return {
    get: async (groupID, options) => {
      const row = rows.get(groupID)
      if (row == null || (row.deleted && options?.includeDeleted !== true)) return undefined
      return read(row)
    },
    save: async ({ groupID, serialized, stateVersion, expected }) => {
      // A SQL store parses both columns into JSON, so the double refuses what it would.
      JSON.parse(serialized.credential)
      JSON.parse(serialized.ledgerEntries)
      const row = rows.get(groupID)
      if (expected === null) {
        if (row != null) return false
        rows.set(groupID, {
          serialized: copyState(serialized),
          stateVersion,
          senderGenerationHWM: 0,
          deleted: false,
        })
        return true
      }
      if (serialized.epoch < expected.epoch) return false
      if (stateVersion <= expected.stateVersion) {
        throw new Error(`Group state version must advance for group ${groupID}`)
      }
      if (
        row == null ||
        row.serialized.epoch !== expected.epoch ||
        row.stateVersion !== expected.stateVersion
      ) {
        return false
      }
      rows.set(groupID, {
        serialized: copyState(serialized),
        stateVersion,
        senderGenerationHWM:
          serialized.epoch === row.serialized.epoch ? row.senderGenerationHWM : 0,
        deleted: false,
      })
      return true
    },
    delete: async ({ groupID, expected }) => {
      const row = rows.get(groupID)
      if (
        row == null ||
        row.deleted ||
        row.serialized.epoch !== expected.epoch ||
        row.stateVersion !== expected.stateVersion
      ) {
        return false
      }
      rows.set(groupID, {
        serialized: { ...row.serialized, mlsState: new Uint8Array(), credential: '' },
        stateVersion: row.stateVersion + 1,
        senderGenerationHWM: 0,
        deleted: true,
      })
      return true
    },
    listGroupIDs: async () => {
      return [...rows].filter(([, row]) => !row.deleted).map(([groupID]) => groupID)
    },
    reserveSenderGenerations: async ({
      groupID,
      epoch,
      current,
      size,
      expectedHWM,
      senderState,
    }) => {
      if (!Number.isSafeInteger(current) || current < 0 || !Number.isSafeInteger(size) || size < 1)
        throw new Error('Invalid sender generation reservation')
      const row = rows.get(groupID)
      if (row == null || row.deleted || row.serialized.epoch !== epoch) {
        throw new Error(`Sender generation reservation has stale epoch for group ${groupID}`)
      }
      if (row.senderGenerationHWM !== expectedHWM) return null
      const reserved = Math.max(row.senderGenerationHWM, current + size)
      if (!Number.isSafeInteger(reserved)) throw new Error('Sender generation reservation overflow')
      row.senderGenerationHWM = reserved
      if (senderState != null && row.stateVersion === senderState.stateVersion) {
        row.serialized = { ...row.serialized, mlsState: senderState.mlsState.slice() }
      }
      return reserved
    },
  }
}
