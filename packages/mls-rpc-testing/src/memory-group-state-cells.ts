import type {
  ConformanceGroupState,
  ConformancePendingAppFrame,
  ConformanceStoredGroupState,
} from '@kumiai/rpc-conformance'

import type { MemoryGroupStateStore } from './memory-group-state-store.js'

type SaveGroupStateParams = {
  groupID: string
  serialized: ConformanceGroupState
  stateVersion: number
  expected: { epoch: number; stateVersion: number } | null
}

type StoredValue = {
  serialized: ConformanceGroupState
  stateVersion: number
  senderGenerationHWM: number
  deleted: boolean
}

const copyState = (state: ConformanceGroupState): ConformanceGroupState => ({
  ...state,
  mlsState: state.mlsState.slice(),
})

const copyRecord = (record: ConformancePendingAppFrame): ConformancePendingAppFrame => ({
  ...record,
  frame: { ...record.frame },
  payload: record.payload.slice(),
})

export function createGroupStateCells(): MemoryGroupStateStore {
  const values = new Map<string, StoredValue>()
  const opened = new Map<string, Map<string, ConformancePendingAppFrame>>()

  const read = (value: StoredValue): ConformanceStoredGroupState => {
    if (value.deleted) {
      return { deleted: true, epoch: value.serialized.epoch, stateVersion: value.stateVersion }
    }
    return {
      deleted: false,
      serialized: copyState(value.serialized),
      stateVersion: value.stateVersion,
      senderGenerationHWM: value.senderGenerationHWM,
    }
  }

  const save = ({ groupID, serialized, stateVersion, expected }: SaveGroupStateParams): boolean => {
    JSON.parse(serialized.credential)
    JSON.parse(serialized.ledgerEntries)
    const value = values.get(groupID)
    if (expected === null) {
      if (value != null) return false
      values.set(groupID, {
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
      value == null ||
      value.serialized.epoch !== expected.epoch ||
      value.stateVersion !== expected.stateVersion
    ) {
      return false
    }
    values.set(groupID, {
      serialized: copyState(serialized),
      stateVersion,
      senderGenerationHWM:
        serialized.epoch === value.serialized.epoch ? value.senderGenerationHWM : 0,
      deleted: false,
    })
    return true
  }

  return {
    get: async (groupID, options) => {
      const value = values.get(groupID)
      if (value == null || (value.deleted && options?.includeDeleted !== true)) return undefined
      return read(value)
    },
    save: async (params) => save(params),
    saveOpened: async (params) => {
      if (!save(params)) return false
      let records = opened.get(params.groupID)
      if (records == null) {
        records = new Map()
        opened.set(params.groupID, records)
      }
      if (!records.has(params.record.frame.id)) {
        records.set(params.record.frame.id, copyRecord(params.record))
      }
      return true
    },
    listOpened: async (groupID) => [...(opened.get(groupID)?.values() ?? [])].map(copyRecord),
    completeOpened: async (groupID, frameID) => {
      opened.get(groupID)?.delete(frameID)
    },
    delete: async ({ groupID, expected }) => {
      const value = values.get(groupID)
      if (
        value == null ||
        value.deleted ||
        value.serialized.epoch !== expected.epoch ||
        value.stateVersion !== expected.stateVersion
      ) {
        return false
      }
      values.set(groupID, {
        serialized: { ...value.serialized, mlsState: new Uint8Array(), credential: '' },
        stateVersion: value.stateVersion + 1,
        senderGenerationHWM: 0,
        deleted: true,
      })
      return true
    },
    listGroupIDs: async () => {
      return [...values].filter(([, value]) => !value.deleted).map(([groupID]) => groupID)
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
      const value = values.get(groupID)
      if (value == null || value.deleted || value.serialized.epoch !== epoch) {
        throw new Error(`Sender generation reservation has stale epoch for group ${groupID}`)
      }
      if (value.senderGenerationHWM !== expectedHWM) return null
      const reserved = Math.max(value.senderGenerationHWM, current + size)
      if (!Number.isSafeInteger(reserved)) throw new Error('Sender generation reservation overflow')
      value.senderGenerationHWM = reserved
      if (senderState != null && value.stateVersion === senderState.stateVersion) {
        value.serialized = { ...value.serialized, mlsState: senderState.mlsState.slice() }
      }
      return reserved
    },
  }
}
