import type { OwnIdentity } from '@kokuin/token'
import type { HubClient } from '@kumiai/hub-client'
import { keyPackageDigest } from '@kumiai/hub-protocol'
import {
  createLastResortKeyPackageBundle,
  type GroupOptions,
  type KeyPackageBundle,
  keyPackageRef,
  LAST_RESORT_LIFETIME_DAYS,
  readKeyPackageInfo,
} from '@kumiai/mls'
import { toB64 } from '@sozai/codec'
import { AsyncResult, Result } from '@sozai/result'
import type { Now } from '@sozai/runtime'

import { attempt, type HubRetryableError } from './errors.js'
import { assertKind, toBundles } from './records.js'
import type { LastResortRecord, LastResortStore } from './store.js'

const DAY_SECONDS = 86_400
const DEFAULT_ROTATE_WITHIN_DAYS = 30
const DEFAULT_RETAIN_AFTER_EXPIRY_DAYS = 7

export type LastResortProvisionerParams = {
  now: Now
  identity: OwnIdentity
  client: Pick<HubClient, 'uploadLastResortKeyPackage' | 'keyPackageStatus'>
  store: LastResortStore
  options?: GroupOptions
  rotateWithinDays?: number
  retainAfterExpiryDays?: number
}

export type ProvisionResult = Result<{ rotated: boolean; ref: string }, HubRetryableError>

export type LastResortProvisioner = {
  ensureProvisioned(): AsyncResult<{ rotated: boolean; ref: string }, HubRetryableError>
  bundles(): Promise<Array<KeyPackageBundle>>
  release(ref: string): Promise<void>
}

export function createLastResortProvisioner(
  params: LastResortProvisionerParams,
): LastResortProvisioner {
  const {
    identity,
    now,
    client,
    store,
    options,
    rotateWithinDays = DEFAULT_ROTATE_WITHIN_DAYS,
    retainAfterExpiryDays = DEFAULT_RETAIN_AFTER_EXPIRY_DAYS,
  } = params

  if (
    !Number.isFinite(rotateWithinDays) ||
    rotateWithinDays <= 0 ||
    rotateWithinDays >= LAST_RESORT_LIFETIME_DAYS
  ) {
    throw new Error(
      `mls-hub: rotateWithinDays must be a finite number greater than 0 and less than the ${LAST_RESORT_LIFETIME_DAYS}-day last-resort lifetime, got ${rotateWithinDays}`,
    )
  }
  if (!Number.isFinite(retainAfterExpiryDays) || retainAfterExpiryDays < 0) {
    throw new Error(
      `mls-hub: retainAfterExpiryDays must be a finite number of 0 or more, got ${retainAfterExpiryDays}`,
    )
  }

  const ownerDID = identity.id
  let inFlight: Promise<ProvisionResult> | null = null

  const listRecords = async (): Promise<Array<LastResortRecord>> =>
    assertKind(await store.list(ownerDID), 'last-resort')

  const pickCandidate = (records: Array<LastResortRecord>): LastResortRecord | null => {
    let best: LastResortRecord | null = null
    for (const record of records) {
      if (
        best == null ||
        record.notAfter > best.notAfter ||
        (record.notAfter === best.notAfter && record.ref > best.ref)
      ) {
        best = record
      }
    }
    return best
  }

  const mint = async (): Promise<LastResortRecord> => {
    const bundle = await createLastResortKeyPackageBundle({
      identity,
      ...options,
      now,
    })
    const record: LastResortRecord = {
      kind: 'last-resort',
      ref: await keyPackageRef({ keyPackage: bundle.publicPackage, ...options }),
      keyPackage: toB64(bundle.publicPackage),
      privatePackage: toB64(bundle.privatePackage),
      notAfter: Number(readKeyPackageInfo(bundle.publicPackage).notAfter),
      uploadedAt: null,
    }
    await store.put({ ownerDID, record })
    return record
  }

  const uploadToHub = async (record: LastResortRecord): Promise<void> => {
    await client.uploadLastResortKeyPackage({ keyPackage: record.keyPackage })
  }

  const markUploaded = async (record: LastResortRecord): Promise<void> => {
    await store.put({ ownerDID, record: { ...record, uploadedAt: now() } })
  }

  const prune = async (records: Array<LastResortRecord>, keepRef: string): Promise<void> => {
    const cutoff = Math.floor(now() / 1000) - retainAfterExpiryDays * DAY_SECONDS
    for (const record of records) {
      if (record.ref !== keepRef && record.notAfter < cutoff) {
        await store.delete({ ownerDID, ref: record.ref })
      }
    }
  }

  const run = async (): Promise<ProvisionResult> => {
    const records = await listRecords()
    const candidate = pickCandidate(records)
    const nowSeconds = Math.floor(now() / 1000)

    if (
      candidate != null &&
      candidate.uploadedAt == null &&
      candidate.notAfter - nowSeconds > rotateWithinDays * DAY_SECONDS
    ) {
      const uploaded = await attempt({
        stage: 'upload',
        call: () => uploadToHub(candidate),
        pruneNow: () => prune(records, candidate.ref),
      })
      if (uploaded.isError()) return Result.error(uploaded.error)
      await markUploaded(candidate)
      await prune(records, candidate.ref)
      return Result.ok({ rotated: true, ref: candidate.ref })
    }

    if (candidate != null && candidate.notAfter - nowSeconds > rotateWithinDays * DAY_SECONDS) {
      const status = await attempt({
        stage: 'status',
        call: () => client.keyPackageStatus(),
        pruneNow: () => prune(records, candidate.ref),
      })
      if (status.isError()) return Result.error(status.error)
      const { lastResort } = status.value
      if (lastResort !== keyPackageDigest(candidate.keyPackage)) {
        const uploaded = await attempt({
          stage: 'upload',
          call: () => uploadToHub(candidate),
          pruneNow: () => prune(records, candidate.ref),
        })
        if (uploaded.isError()) return Result.error(uploaded.error)
        await markUploaded(candidate)
        await prune(records, candidate.ref)
        return Result.ok({ rotated: true, ref: candidate.ref })
      }
      await prune(records, candidate.ref)
      return Result.ok({ rotated: false, ref: candidate.ref })
    }

    const minted = await mint()
    const uploaded = await attempt({
      stage: 'upload',
      call: () => uploadToHub(minted),
      pruneNow: () => prune([...records, minted], minted.ref),
    })
    if (uploaded.isError()) return Result.error(uploaded.error)
    await markUploaded(minted)
    await prune([...records, minted], minted.ref)
    return Result.ok({ rotated: true, ref: minted.ref })
  }

  return {
    ensureProvisioned(): AsyncResult<{ rotated: boolean; ref: string }, HubRetryableError> {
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
      return toBundles({ records: await listRecords(), ownerDID, label: 'last-resort' })
    },
    async release(_ref: string): Promise<void> {},
  }
}
