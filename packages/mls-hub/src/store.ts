import { createMemoryRecordStore } from './records.js'

export type LastResortRecord = {
  kind: 'last-resort'
  ref: string
  keyPackage: string
  privatePackage: string
  notAfter: number
  uploadedAt: number | null
}

export type LastResortStorePutParams = {
  ownerDID: string
  record: LastResortRecord
}

export type LastResortStoreDeleteParams = {
  ownerDID: string
  ref: string
}

export type LastResortStore = {
  list(ownerDID: string): Promise<Array<LastResortRecord>>
  put(params: LastResortStorePutParams): Promise<void>
  delete(params: LastResortStoreDeleteParams): Promise<void>
}

export function createMemoryLastResortStore(): LastResortStore {
  return createMemoryRecordStore<LastResortRecord>()
}
