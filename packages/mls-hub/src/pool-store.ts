import { createMemoryRecordStore } from './records.js'

/**
 * One retained ordinary key package.
 *
 * Unlike a last-resort record this carries no `uploadedAt`, and the omission is deliberate. The
 * last-resort slot is replaced in place, so re-uploading a record whose upload may or may not have
 * landed is harmless. The ordinary pool APPENDS — re-uploading such a record would put two copies
 * of one init key in the pool and both would be served, which is exactly the init-key reuse this
 * feature exists to remove. So a record whose upload was interrupted is never resumed, and nothing
 * needs to remember whether it was uploaded.
 */
export type KeyPackageRecord = {
  /**
   * Marks this as an ordinary-pool record. Persist it and return it unchanged: it is what stops a
   * last-resort store being wired here, and the pool refuses a record carrying anything else.
   */
  kind: 'ordinary'
  /** `keyPackageRef` from `@kumiai/mls` — this record's ID, and what a Welcome names. */
  ref: string
  /** `encodeKeyPackage` output: the exact string uploaded to the hub. */
  keyPackage: string
  /** `encodePrivateKeyPackage` output. SECRET key material. */
  privatePackage: string
  /**
   * The package's MLS lifetime `notAfter`, in seconds. Denormalized so a SQL store can index pruning
   * without decoding MLS, and sent to the hub so it can stop serving and stop counting the entry.
   */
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

/**
 * Durable storage for retained ordinary key packages, implemented by the host.
 *
 * **Everything a store persists here is secret** — treat it as private key storage, not a cache.
 *
 * A store MUST:
 *
 * - scope `list` to `ownerDID`. Omitting the owner predicate leaks private key material across
 *   identities.
 * - scope `delete` to `ownerDID`, and no-op for a `ref` that owner does not hold.
 * - persist `kind` and return it unchanged. An adapter with its own columns that reconstructs
 *   records without it is refused on the next read, loudly — the field is what keeps this port and
 *   `LastResortStore` apart, and a dropped one puts single-use packages where reusable ones belong.
 * - treat `put` as replace-by-`ref`, never append.
 * - return records that do not alias its own state.
 * - tolerate concurrent `put` and concurrent `delete` calls for DISTINCT refs. The pool mints and
 *   prunes a batch concurrently, so a store that reads its whole record set, edits it, and writes it
 *   back will lose writes here — per-`ref` writes are the contract, not a whole-collection swap.
 *
 * Give each source its own store namespace for `consume` and `receipt`.
 * An adapter rejects ambiguous writes with `StorageOutcomeUnknownError`.
 * Receipts outlive package pruning and must not alias stored state.
 * Deletion atomically removes private material and retains the owner and ref until consumption writes a receipt.
 * This deletion metadata survives restarts.
 * `consume` accepts such deleted refs, still requiring exactly one owner in the source.
 *
 * `list` need not order: the pool sorts what it gets.
 */
export type KeyPackagePoolStore = {
  list(ownerDID: string): Promise<Array<KeyPackageRecord>>
  put(params: KeyPackagePoolStorePutParams): Promise<void>
  /** Remove private material, retaining owner/ref metadata for a saved join's later consume. */
  delete(params: KeyPackagePoolStoreDeleteParams): Promise<void>
  /** Source-scoped transaction: package deletion and receipt, all or nothing. */
  consume(ref: string, groupID: string): Promise<void>
  receipt(ref: string): Promise<{ groupID: string } | null>
}

/**
 * An in-memory {@link KeyPackagePoolStore}, and the strict reference for the rules above.
 *
 * **Loses every record on restart.** The hub keeps serving packages whose private halves are gone,
 * so every Welcome built from them fails at the joiner. Tests and throwaway processes only.
 */
export function createMemoryKeyPackagePoolStore(): KeyPackagePoolStore {
  return createMemoryRecordStore<KeyPackageRecord>()
}
