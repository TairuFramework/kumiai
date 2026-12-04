import { createMemoryRecordStore } from './records.js'

export type KeyPackageRecord = {
  kind: 'ordinary'
  ref: string
  keyPackage: string
  privatePackage: string
  notAfter: number
}

export type KeyPackagePoolStorePutParams = {
  ownerDID: string
  record: KeyPackageRecord
}

export type KeyPackagePoolStoreDeleteParams = {
  ownerDID: string
  ref: string
}

export type KeyPackagePoolStore = {
  list(ownerDID: string): Promise<Array<KeyPackageRecord>>
  put(params: KeyPackagePoolStorePutParams): Promise<void>
  delete(params: KeyPackagePoolStoreDeleteParams): Promise<void>
}

export function createMemoryKeyPackagePoolStore(): KeyPackagePoolStore {
  return createMemoryRecordStore<KeyPackageRecord>()
}
