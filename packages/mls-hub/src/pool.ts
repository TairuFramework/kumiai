import type { OwnIdentity } from '@kokuin/token'
import type { HubClient } from '@kumiai/hub-client'
import { MAX_KEY_PACKAGES_PER_UPLOAD, MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import {
  createKeyPackageBundle,
  type GroupOptions,
  type KeyPackageBundle,
  keyPackageRef,
  readKeyPackageInfo,
} from '@kumiai/mls'
import { toB64 } from '@sozai/codec'
import { AsyncResult, Result } from '@sozai/result'
import type { Now } from '@sozai/runtime'

import { attempt, type HubRetryableError } from './errors.js'
import type { KeyPackagePoolStore, KeyPackageRecord } from './pool-store.js'
import { assertKind, toBundles } from './records.js'
import { toUploadBatches } from './upload-batches.js'

const DAY_SECONDS = 86_400
const DEFAULT_TARGET = 20
const DEFAULT_LOW_WATER = 10
const DEFAULT_RETAIN_AFTER_EXPIRY_DAYS = 7

export type KeyPackagePoolParams = {
  now: Now
  identity: OwnIdentity
  client: Pick<HubClient, 'uploadKeyPackages' | 'keyPackageStatus'>
  store: KeyPackagePoolStore
  options?: GroupOptions
  target?: number
  lowWater?: number
  retainAfterExpiryDays?: number
}

export type StockResult = Result<{ minted: number; depth: number }, HubRetryableError>

export type KeyPackagePool = {
  ensureStocked(): AsyncResult<{ minted: number; depth: number }, HubRetryableError>
  bundles(): Promise<Array<KeyPackageBundle>>
  release(ref: string): Promise<void>
}

export function createKeyPackagePool(params: KeyPackagePoolParams): KeyPackagePool {
  const {
    identity,
    now,
    client,
    store,
    options,
    target = DEFAULT_TARGET,
    lowWater = DEFAULT_LOW_WATER,
    retainAfterExpiryDays = DEFAULT_RETAIN_AFTER_EXPIRY_DAYS,
  } = params

  if (!Number.isInteger(target) || target <= 0) {
    throw new Error(`mls-hub: target must be an integer greater than 0, got ${target}`)
  }
  if (!Number.isInteger(lowWater) || lowWater < 1 || lowWater > target) {
    throw new Error(
      `mls-hub: lowWater must be an integer between 1 and the target of ${target}, got ${lowWater}`,
    )
  }
  if (!Number.isFinite(retainAfterExpiryDays) || retainAfterExpiryDays < 0) {
    throw new Error(
      `mls-hub: retainAfterExpiryDays must be a finite number of 0 or more, got ${retainAfterExpiryDays}`,
    )
  }

  const ownerDID = identity.id
  let inFlight: Promise<StockResult> | null = null

  const listRecords = async (): Promise<Array<KeyPackageRecord>> =>
    assertKind(await store.list(ownerDID), 'ordinary')

  const mint = async (): Promise<KeyPackageRecord> => {
    const bundle = await createKeyPackageBundle({
      identity,
      ...options,
      now,
    })
    const record: KeyPackageRecord = {
      kind: 'ordinary',
      ref: await keyPackageRef({ keyPackage: bundle.publicPackage, ...options }),
      keyPackage: toB64(bundle.publicPackage),
      privatePackage: toB64(bundle.privatePackage),
      notAfter: Number(readKeyPackageInfo(bundle.publicPackage).notAfter),
    }
    await store.put({ ownerDID, record })
    return record
  }

  const prune = async (
    records: Array<KeyPackageRecord>,
    keepRefs: ReadonlySet<string>,
  ): Promise<void> => {
    const cutoff = Math.floor(now() / 1000) - retainAfterExpiryDays * DAY_SECONDS
    await Promise.all(
      records
        .filter((record) => !keepRefs.has(record.ref) && record.notAfter < cutoff)
        .map((record) => store.delete({ ownerDID, ref: record.ref })),
    )
  }

  const run = async (): Promise<StockResult> => {
    const status = await attempt({
      stage: 'status',
      call: () => client.keyPackageStatus(),
      pruneNow: async () => prune(await listRecords(), new Set()),
    })
    if (status.isError()) return Result.error(status.error)
    const { count } = status.value

    let minted: Array<KeyPackageRecord> = []
    if (count < lowWater) {
      const wanted = target - count
      const records = await Promise.all(Array.from({ length: wanted }, () => mint()))
      const keepRefs = new Set(records.map((record) => record.ref))
      for (const batch of toUploadBatches({
        records,
        maxCount: MAX_KEY_PACKAGES_PER_UPLOAD,
        maxLength: MAX_PAYLOAD_LENGTH,
      })) {
        const uploaded = await attempt({
          stage: 'upload',
          call: () => {
            return client.uploadKeyPackages({
              keyPackages: batch.map((record) => record.keyPackage),
              notAfter: Math.min(...batch.map((record) => record.notAfter)),
            })
          },
          pruneNow: async () => prune(await listRecords(), keepRefs),
        })
        if (uploaded.isError()) return Result.error(uploaded.error)
      }
      minted = records
    }
    await prune(await listRecords(), new Set(minted.map((record) => record.ref)))
    return Result.ok({ minted: minted.length, depth: count + minted.length })
  }

  return {
    ensureStocked(): AsyncResult<{ minted: number; depth: number }, HubRetryableError> {
      if (inFlight == null) {
        const started = run().finally(() => {
          inFlight = null
        })
        inFlight = started
        started.catch(() => {})
      }
      return new AsyncResult(inFlight)
    },
    async bundles(): Promise<Array<KeyPackageBundle>> {
      return toBundles({ records: await listRecords(), ownerDID, label: 'key package' })
    },
    async release(ref: string): Promise<void> {
      await store.delete({ ownerDID, ref })
    },
  }
}
