import { getBackoffDelay } from '@sozai/async'

import type { AdoptionRecord } from './adoption-types.js'

export type AdoptionScheduleParams = { run: () => Promise<unknown> }
export type UpdateAdoptionScheduleParams = {
  records: Array<AdoptionRecord>
  unresolved: boolean
  enabled: boolean
  retry?: boolean
}
export type AdoptionSchedule = {
  cancel(): void
  update(params: UpdateAdoptionScheduleParams): void
}
export function createAdoptionSchedule({ run }: AdoptionScheduleParams): AdoptionSchedule {
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let unknownAttempt = 0
  let previous = new Set<string>()
  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }
  return {
    cancel,
    update({ records, unresolved, enabled, retry = false }: UpdateAdoptionScheduleParams) {
      const current = new Set(records.map((record) => record.publishID))
      if (current.size !== previous.size || [...current].some((id) => !previous.has(id))) {
        attempt = 0
        unknownAttempt = 0
        cancel()
      }
      previous = current
      if (!enabled || (records.length === 0 && !unresolved && !retry)) {
        cancel()
        return
      }
      if (timer != null) return
      const delay =
        unresolved && unknownAttempt < 4
          ? getBackoffDelay({ initialMs: 2_000, maxMs: 16_000 }, unknownAttempt + 1)
          : getBackoffDelay({ initialMs: 60_000, maxMs: 3_600_000 }, attempt + 1)
      timer = setTimeout(() => {
        timer = undefined
        if (unresolved && unknownAttempt < 4) unknownAttempt++
        else attempt++
        void run()
      }, delay)
      const handle: unknown = timer
      if (
        typeof handle === 'object' &&
        handle !== null &&
        'unref' in handle &&
        typeof handle.unref === 'function'
      ) {
        handle.unref()
      }
    },
  }
}
