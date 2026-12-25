import type {
  ConformanceGroupState,
  ConformancePendingAppFrame,
  ConformanceStoredGroupState,
} from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'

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

export type GroupStateWriter = {
  kind: 'base' | 'transaction'
  active: boolean
  values: Map<string, StoredValue>
  opened: Map<string, Map<string, ConformancePendingAppFrame>>
  locks: Set<string>
}

type GroupLock = { owner: GroupStateWriter; released: Promise<void>; release(): void }

export type GroupStateCells = {
  values: Map<string, StoredValue>
  opened: Map<string, Map<string, ConformancePendingAppFrame>>
  locks: Map<string, GroupLock>
  lockTimeoutMs: number
}

export class MemoryLockTimeoutError extends Error {}

export function createGroupStateWriter(kind: 'base' | 'transaction'): GroupStateWriter {
  return { kind, active: true, values: new Map(), opened: new Map(), locks: new Set() }
}

export function createGroupStateCells(lockTimeoutMs = 1000): GroupStateCells {
  return { values: new Map(), opened: new Map(), locks: new Map(), lockTimeoutMs }
}

export function settleGroupStateWriter(params: {
  cells: GroupStateCells
  writer: GroupStateWriter
  commit: boolean
}): void {
  const { cells, writer, commit } = params
  if (commit) {
    for (const [key, value] of writer.values) cells.values.set(key, value)
    for (const [key, records] of writer.opened) cells.opened.set(key, records)
  }
  writer.active = false
  for (const groupID of writer.locks) {
    const lock = cells.locks.get(groupID)
    if (lock?.owner === writer) {
      cells.locks.delete(groupID)
      lock.release()
    }
  }
  writer.locks.clear()
}

export function cellsStore({
  cells,
  writer,
}: {
  cells: GroupStateCells
  writer: GroupStateWriter
}): MemoryGroupStateStore {
  const assertActive = () => {
    if (!writer.active) throw new Error('Transaction has settled')
  }
  const values = {
    get: (groupID: string) => {
      assertActive()
      return writer.values.get(groupID) ?? cells.values.get(groupID)
    },
    set: (groupID: string, value: StoredValue) => {
      ;(writer.kind === 'base' ? cells.values : writer.values).set(groupID, value)
    },
  }
  const opened = {
    get: (groupID: string) => {
      assertActive()
      return writer.opened.get(groupID) ?? cells.opened.get(groupID)
    },
    set: (groupID: string, records: Map<string, ConformancePendingAppFrame>) => {
      ;(writer.kind === 'base' ? cells.opened : writer.opened).set(groupID, records)
    },
  }
  const write = async <TResult>(groupID: string, fn: () => TResult): Promise<TResult> => {
    assertActive()
    const deadline = Date.now() + cells.lockTimeoutMs
    for (;;) {
      const locked = cells.locks.get(groupID)
      if (locked == null || locked.owner === writer) break
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new MemoryLockTimeoutError('Group write lock timed out')),
          Math.max(0, deadline - Date.now()),
        )
        void locked.released.then(() => {
          clearTimeout(timer)
          resolve()
        })
      })
      assertActive()
    }
    if (!cells.locks.has(groupID)) {
      const released = defer<void>()
      cells.locks.set(groupID, {
        owner: writer,
        released: released.promise,
        release: () => released.resolve(),
      })
      writer.locks.add(groupID)
    }
    try {
      return fn()
    } finally {
      if (writer.kind === 'base') {
        const lock = cells.locks.get(groupID)
        cells.locks.delete(groupID)
        writer.locks.delete(groupID)
        lock?.release()
      }
    }
  }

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
    JSON.parse(serialized.capabilityTokens)
    JSON.parse(serialized.capabilityTokenHistory)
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
    save: async (params) => write(params.groupID, () => save(params)),
    saveOpened: async (params) => {
      return write(params.groupID, () => {
        if (!save(params)) return false
        const records = new Map(opened.get(params.groupID))
        opened.set(params.groupID, records)
        if (!records.has(params.record.frame.id)) {
          records.set(params.record.frame.id, copyRecord(params.record))
        }
        return true
      })
    },
    listOpened: async (groupID) => [...(opened.get(groupID)?.values() ?? [])].map(copyRecord),
    completeOpened: async (groupID, frameID) => {
      await write(groupID, () => {
        const records = new Map(opened.get(groupID))
        records.delete(frameID)
        opened.set(groupID, records)
      })
    },
    delete: async ({ groupID, expected }) => {
      return write(groupID, () => {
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
      })
    },
    listGroupIDs: async () => {
      assertActive()
      return [...new Map([...cells.values, ...writer.values])]
        .filter(([, value]) => !value.deleted)
        .map(([groupID]) => groupID)
    },
    reserveSenderGenerations: async ({
      groupID,
      epoch,
      current,
      size,
      expectedHWM,
      senderState,
    }) => {
      return write(groupID, () => {
        if (
          !Number.isSafeInteger(current) ||
          current < 0 ||
          !Number.isSafeInteger(size) ||
          size < 1
        )
          throw new Error('Invalid sender generation reservation')
        const value = values.get(groupID)
        if (value == null || value.deleted || value.serialized.epoch !== epoch) {
          throw new Error(`Sender generation reservation has stale epoch for group ${groupID}`)
        }
        if (value.senderGenerationHWM !== expectedHWM) return null
        const reserved = Math.max(value.senderGenerationHWM, current + size)
        if (!Number.isSafeInteger(reserved))
          throw new Error('Sender generation reservation overflow')
        const updated = { ...value, senderGenerationHWM: reserved }
        if (senderState != null && value.stateVersion === senderState.stateVersion) {
          updated.serialized = { ...value.serialized, mlsState: senderState.mlsState.slice() }
        }
        values.set(groupID, updated)
        return reserved
      })
    },
  }
}
