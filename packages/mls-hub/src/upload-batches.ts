import type { KeyPackageRecord } from './pool-store.js'

export type ToUploadBatchesParams = {
  records: Array<KeyPackageRecord>
  maxCount: number
  maxLength: number
}

export function toUploadBatches(params: ToUploadBatchesParams): Array<Array<KeyPackageRecord>> {
  const { records, maxCount, maxLength } = params
  const batches: Array<Array<KeyPackageRecord>> = []
  let batch: Array<KeyPackageRecord> = []
  let length = 0
  for (const record of records) {
    const size = record.keyPackage.length
    if (batch.length > 0 && (batch.length === maxCount || length + size > maxLength)) {
      batches.push(batch)
      batch = []
      length = 0
    }
    batch.push(record)
    length += size
  }
  if (batch.length > 0) batches.push(batch)
  return batches
}
