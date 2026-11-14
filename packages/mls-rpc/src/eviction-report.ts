import type { GroupHandle } from '@kumiai/mls'
import type { EvictionReport, GroupKey } from '@kumiai/rpc'

type EvictionReportParams = {
  key: GroupKey
  lifecycleGeneration: number
  transition: string
  path: EvictionReport['path']
  before: GroupHandle
  candidate: GroupHandle
  removal: boolean
}

function readable(handle: GroupHandle): Array<number> {
  return [
    ...new Set([
      Number(handle.epoch),
      ...[...handle.state.historicalReceiverData.keys()].map(Number),
    ]),
  ].sort((a, b) => a - b)
}

/** Capture before processing: the persist hook sees the same handle with candidate state. */
export function captureEvictionReport(before: GroupHandle) {
  const fromEpoch = Number(before.epoch)
  const epochs = readable(before)
  return (params: Omit<EvictionReportParams, 'before'>): EvictionReport => {
    const retained = new Set(readable(params.candidate))
    return {
      key: { ...params.key },
      lifecycleGeneration: params.lifecycleGeneration,
      transition: params.transition,
      path: params.path,
      fromEpoch,
      toEpoch: Number(params.candidate.epoch),
      removal: params.removal,
      evicted:
        params.removal || params.path === 'replacement'
          ? epochs.slice()
          : epochs.filter((epoch) => !retained.has(epoch)),
    }
  }
}

export function evictionReport(params: EvictionReportParams): EvictionReport {
  return captureEvictionReport(params.before)(params)
}
