import { type KeyPackageBundle, keyPackageBytes, privateKeyPackageBytes } from '@kumiai/mls'
import { fromB64, toB64 } from '@sozai/codec'

export type RecordKind = 'ordinary' | 'last-resort'

export type StoredRecord<Kind extends RecordKind = RecordKind> = {
  kind: Kind
  ref: string
  keyPackage: string
  privatePackage: string
  notAfter: number
}

type MemoryRecordStorePutParams<R extends StoredRecord> = {
  ownerDID: string
  record: R
}

type MemoryRecordStoreDeleteParams = {
  ownerDID: string
  ref: string
}

export function createMemoryRecordStore<R extends StoredRecord>(): {
  list(ownerDID: string): Promise<Array<R>>
  put(params: MemoryRecordStorePutParams<R>): Promise<void>
  delete(params: MemoryRecordStoreDeleteParams): Promise<void>
} {
  const byOwner = new Map<string, Map<string, R>>()
  return {
    async list(ownerDID: string): Promise<Array<R>> {
      const records = byOwner.get(ownerDID)
      return records == null ? [] : [...records.values()].map((record) => ({ ...record }))
    },
    async put({ ownerDID, record }: MemoryRecordStorePutParams<R>): Promise<void> {
      let records = byOwner.get(ownerDID)
      if (records == null) {
        records = new Map()
        byOwner.set(ownerDID, records)
      }
      records.set(record.ref, { ...record })
    },
    async delete({ ownerDID, ref }: MemoryRecordStoreDeleteParams): Promise<void> {
      byOwner.get(ownerDID)?.delete(ref)
    },
  }
}

export function assertKind<Record extends StoredRecord>(
  records: Array<Record>,
  kind: RecordKind,
): Array<Record> {
  for (const record of records) {
    if (record.kind !== kind) {
      throw new Error(
        `mls-hub: stored record ${record.ref} does not belong to this store, which must hold only ${kind} records; this one is ${record.kind}. One store is wired to both ports, or an adapter is dropping the kind.`,
      )
    }
  }
  return records
}

export type ToBundlesParams<R extends StoredRecord> = {
  records: Array<R>
  ownerDID: string
  label: string
}

export function toBundles<R extends StoredRecord>({
  records,
  ownerDID,
  label,
}: ToBundlesParams<R>): Array<KeyPackageBundle> {
  const ordered = [...records].sort((a, b) => {
    if (a.notAfter !== b.notAfter) return b.notAfter - a.notAfter
    return a.ref < b.ref ? 1 : a.ref > b.ref ? -1 : 0
  })
  return ordered.map((record) => {
    try {
      const publicPackage = keyPackageBytes(fromB64(record.keyPackage))
      const privatePackage = privateKeyPackageBytes(fromB64(record.privatePackage))
      if (
        toB64(publicPackage) !== record.keyPackage ||
        toB64(privatePackage) !== record.privatePackage
      )
        throw new Error('Non-canonical stored bytes')
      return { publicPackage, privatePackage, ownerDID }
    } catch (cause) {
      throw new Error(
        `mls-hub: stored ${label} record ${record.ref} did not decode; its stored form is not a round-trip of what this codec writes`,
        { cause },
      )
    }
  })
}
