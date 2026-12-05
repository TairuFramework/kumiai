import type {
  ConformanceGroupStateStore,
  ConformancePendingAppFrame,
} from '@kumiai/rpc-conformance'

import {
  cellsStore,
  createGroupStateCells,
  createGroupStateWriter,
} from './memory-group-state-cells.js'

export type MemoryGroupStateStore = ConformanceGroupStateStore & {
  listOpened(groupID: string): Promise<Array<ConformancePendingAppFrame>>
  completeOpened(groupID: string, frameID: string): Promise<void>
}

export function createMemoryGroupStateStore(): MemoryGroupStateStore {
  return cellsStore({ cells: createGroupStateCells(), writer: createGroupStateWriter('base') })
}
