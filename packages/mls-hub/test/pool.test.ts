import { EnkakuErrors } from '@enkaku/protocol'
import type { UploadKeyPackagesParams } from '@kumiai/hub-client'
import {
  HubErrors,
  MAX_KEY_PACKAGE_LENGTH,
  MAX_KEY_PACKAGES_PER_UPLOAD,
  MAX_PAYLOAD_LENGTH,
} from '@kumiai/hub-protocol'
import { ORDINARY_KEY_PACKAGE_LIFETIME_DAYS, readKeyPackageInfo } from '@kumiai/mls'
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest'

import { HubRefusedError, HubRetryableError } from '../src/errors.js'
import { createKeyPackagePool } from '../src/pool.js'
import { createMemoryKeyPackagePoolStore, type KeyPackagePoolStore } from '../src/pool-store.js'
import { createTestHub, type TestHub } from './fixtures/hub.js'

let hub: TestHub

beforeEach(async () => {
  hub = await createTestHub()
})

afterEach(async () => {
  await hub.dispose()
})

describe('option validation', () => {
  test.each([
    ['target', { target: 0 }],
    ['target', { target: Number.NaN }],
    ['lowWater', { lowWater: -1 }],
    ['lowWater', { lowWater: 0 }],
    ['lowWater', { lowWater: 21 }],
    ['retainAfterExpiryDays', { retainAfterExpiryDays: -1 }],
  ])('rejects an out-of-range %s', (_name, overrides) => {
    expect(() =>
      createKeyPackagePool({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryKeyPackagePoolStore(),
        ...overrides,
      }),
    ).toThrow(/mls-hub:/)
  })
})

describe('ensureStocked', () => {
  test('an empty pool mints up to target in one upload', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages')
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 3,
      lowWater: 2,
    })

    const result = await pool.ensureStocked().orThrow()

    expect(result).toEqual({ minted: 3, depth: 3 })
    expect(upload).toHaveBeenCalledTimes(1)
    expect(await hub.hubStore.countKeyPackages({ ownerDID: hub.identity.id })).toBe(3)

    const records = await store.list(hub.identity.id)
    expect(records).toHaveLength(3)

    const expected = Math.floor(Date.now() / 1000) + ORDINARY_KEY_PACKAGE_LIFETIME_DAYS * 86_400
    for (const stored of records) {
      expect(stored.notAfter).toBeGreaterThan(expected - 86_400)
      expect(stored.notAfter).toBeLessThan(expected + 86_400)
    }
  })

  test('the uploaded bytes are the records own, and carry the expiry', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages')
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })

    await pool.ensureStocked().orThrow()

    const records = await store.list(hub.identity.id)
    expect(await hub.hubStore.fetchKeyPackages({ ownerDID: hub.identity.id, count: 1 })).toEqual([
      records[0]?.keyPackage,
    ])

    const uploadedNotAfter = upload.mock.calls[0]?.[0]?.notAfter
    expect(uploadedNotAfter).toBe(Math.min(...records.map((record) => record.notAfter)))
    const expected = Math.floor(Date.now() / 1000) + ORDINARY_KEY_PACKAGE_LIFETIME_DAYS * 86_400
    expect(uploadedNotAfter).toBeGreaterThan(expected - 86_400)
    expect(uploadedNotAfter).toBeLessThan(expected + 86_400)
  })

  test('does nothing while depth is at or above lowWater', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 4,
      lowWater: 2,
    })
    await pool.ensureStocked().orThrow()
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages')

    const result = await pool.ensureStocked().orThrow()

    expect(result).toEqual({ minted: 0, depth: 4 })
    expect(upload).not.toHaveBeenCalled()
  })

  test('does nothing while depth sits between lowWater and target', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 4,
      lowWater: 2,
    })
    await pool.ensureStocked().orThrow()
    await hub.hubStore.fetchKeyPackages({ ownerDID: hub.identity.id, count: 1 })
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages')

    const result = await pool.ensureStocked().orThrow()

    expect(result).toEqual({ minted: 0, depth: 3 })
    expect(upload).not.toHaveBeenCalled()
  })

  test('tops up only the deficit once consumption drops depth below lowWater', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 4,
      lowWater: 3,
    })
    await pool.ensureStocked().orThrow()
    await hub.hubStore.fetchKeyPackages({ ownerDID: hub.identity.id, count: 2 })

    const result = await pool.ensureStocked().orThrow()

    expect(result).toEqual({ minted: 2, depth: 4 })
  })

  test('persists a record before uploading it', async () => {
    const inner = createMemoryKeyPackagePoolStore()
    const store = { ...inner, put: vi.fn(inner.put) }
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages')
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })

    await pool.ensureStocked().orThrow()

    expect(store.put.mock.invocationCallOrder[0]).toBeLessThan(
      upload.mock.invocationCallOrder[0] as number,
    )
  })

  test('abandons an un-uploaded record instead of re-uploading it', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'orphan',
        keyPackage: 'kp-orphan',
        privatePackage: 'priv-orphan',
        notAfter: Math.floor(Date.now() / 1000) + 86_400,
      },
    })

    await pool.ensureStocked().orThrow()

    expect(
      await hub.hubStore.fetchKeyPackages({ ownerDID: hub.identity.id, count: 5 }),
    ).not.toContain('kp-orphan')
    expect((await store.list(hub.identity.id)).map((entry) => entry.ref)).toContain('orphan')
  })

  test('prunes a record past its expiry plus the grace, including on the no-op path', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
      retainAfterExpiryDays: 7,
    })
    await pool.ensureStocked().orThrow()
    const nowSeconds = Math.floor(Date.now() / 1000)
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'stale',
        keyPackage: 'kp-stale',
        privatePackage: 'priv-stale',
        notAfter: nowSeconds - 8 * 86_400,
      },
    })
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'within-grace',
        keyPackage: 'kp-grace',
        privatePackage: 'priv-grace',
        notAfter: nowSeconds - 6 * 86_400,
      },
    })

    await pool.ensureStocked().orThrow()

    const refs = (await store.list(hub.identity.id)).map((entry) => entry.ref)
    expect(refs).not.toContain('stale')
    expect(refs).toContain('within-grace')
  })

  test('a just-minted record survives its own prune when the clock advances during the upload', async () => {
    const store = createMemoryKeyPackagePoolStore()

    let offsetMs = 0
    const realNow = Date.now.bind(Date)
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs)

    const realUpload = hub.client.uploadKeyPackages.bind(hub.client)
    const uploadSpy = vi
      .spyOn(hub.client, 'uploadKeyPackages')
      .mockImplementation((params: UploadKeyPackagesParams) => {
        const call = realUpload(params)
        void call.then(() => {
          offsetMs += 40 * 86_400 * 1000
        })
        return call
      })

    try {
      const pool = createKeyPackagePool({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store,
        target: 1,
        lowWater: 1,
      })

      const result = await pool.ensureStocked().orThrow()

      expect(result.minted).toBe(1)
      const refs = (await store.list(hub.identity.id)).map((entry) => entry.ref)
      expect(refs).toHaveLength(1)
    } finally {
      uploadSpy.mockRestore()
      dateSpy.mockRestore()
    }
  })

  test('splits a large top-up into sequential uploads within the size and count caps', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const realUpload = hub.client.uploadKeyPackages.bind(hub.client)
    let active = 0
    let maxActive = 0
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages').mockImplementation((params) => {
      active++
      maxActive = Math.max(maxActive, active)
      const call = realUpload(params)
      void call.finally(() => {
        active--
      })
      return call
    })
    const target = MAX_KEY_PACKAGES_PER_UPLOAD + 10
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target,
    })

    expect(await pool.ensureStocked().orThrow()).toEqual({ minted: target, depth: target })

    const batches = upload.mock.calls.map(([params]) => params)
    expect(batches.length).toBeGreaterThan(1)
    expect(maxActive).toBe(1)
    for (const { keyPackages } of batches) {
      expect(keyPackages.length).toBeLessThanOrEqual(MAX_KEY_PACKAGES_PER_UPLOAD)
      expect(keyPackages.join('').length).toBeLessThanOrEqual(MAX_PAYLOAD_LENGTH)
    }
    const records = await store.list(hub.identity.id)
    expect(batches.flatMap(({ keyPackages }) => keyPackages).sort()).toEqual(
      records.map((record) => record.keyPackage).sort(),
    )
    expect(await hub.hubStore.countKeyPackages({ ownerDID: hub.identity.id })).toBe(target)
  })

  test('a failed later upload keeps every record and the next call tops up the landed depth', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const target = MAX_KEY_PACKAGES_PER_UPLOAD + 10
    const realUpload = hub.client.uploadKeyPackages.bind(hub.client)
    let calls = 0
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages').mockImplementation((params) => {
      calls++
      if (calls === 2) throw new Error('socket closed')
      return realUpload(params)
    })
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target,
      lowWater: target,
    })

    const failed = await pool.ensureStocked()

    expect(failed.ok).toBe(false)
    expect(upload).toHaveBeenCalledTimes(2)
    const landed = upload.mock.calls[0]?.[0].keyPackages.length as number
    expect(await hub.hubStore.countKeyPackages({ ownerDID: hub.identity.id })).toBe(landed)
    expect(await store.list(hub.identity.id)).toHaveLength(target)

    expect(await pool.ensureStocked().orThrow()).toEqual({ minted: target - landed, depth: target })
    expect(await hub.hubStore.countKeyPackages({ ownerDID: hub.identity.id })).toBe(target)
  })

  test('is single-flight', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const upload = vi.spyOn(hub.client, 'uploadKeyPackages')
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 2,
      lowWater: 2,
    })

    const [first, second] = await Promise.all([
      pool.ensureStocked().orThrow(),
      pool.ensureStocked().orThrow(),
    ])

    expect(first).toEqual(second)
    expect(upload).toHaveBeenCalledTimes(1)
  })
})

describe('bundles', () => {
  test('returns every retained bundle, newest first', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 2,
      lowWater: 2,
    })
    await pool.ensureStocked().orThrow()

    const bundles = await pool.bundles()

    expect(bundles).toHaveLength(2)
    for (const bundle of bundles) {
      expect(bundle.ownerDID).toBe(hub.identity.id)
    }
    const notAfters = bundles.map((bundle) =>
      Number(readKeyPackageInfo(bundle.publicPackage).notAfter),
    )
    expect(notAfters).toEqual([...notAfters].sort((a, b) => b - a))
  })

  test('throws on a record that does not round-trip, rather than skipping it', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })
    await pool.ensureStocked().orThrow()
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'corrupt',
        keyPackage: 'not-a-key-package',
        privatePackage: 'not-a-private-package',
        notAfter: Math.floor(Date.now() / 1000) + 86_400,
      },
    })

    await expect(pool.bundles()).rejects.toThrow(/key package record corrupt did not decode/)
  })
})

describe('a store failure minting a record', () => {
  test('propagates the raw store error rather than resolving as a retryable Result', async () => {
    const inner = createMemoryKeyPackagePoolStore()
    const storeError = new Error('disk full')
    const store: KeyPackagePoolStore = {
      list: (ownerDID) => inner.list(ownerDID),
      delete: ({ ownerDID, ref }) => inner.delete({ ownerDID, ref }),
      put: () => Promise.reject(storeError),
    }
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })

    await expect(pool.ensureStocked()).rejects.toBe(storeError)
  })
})

describe('ensureStocked failure paths', () => {
  test('a transport failure at the status stage returns a retryable error and prunes', async () => {
    const store = createMemoryKeyPackagePoolStore()
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'dead',
        keyPackage: 'a',
        privatePackage: 'b',
        notAfter: Math.floor(Date.now() / 1000) - 30 * 86_400,
      },
    })
    vi.spyOn(hub.client, 'keyPackageStatus').mockRejectedValue(new Error('socket closed'))
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const result = await pool.ensureStocked()

    assert(!result.ok)
    expect(result.error).toBeInstanceOf(HubRetryableError)
    expect(result.error.stage).toBe('status')
    expect(await store.list(hub.identity.id)).toHaveLength(0)
  })

  test('a transport failure at the upload stage returns a retryable error and keeps the records', async () => {
    const store = createMemoryKeyPackagePoolStore()

    let offsetMs = 0
    const realNow = Date.now.bind(Date)
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs)
    vi.spyOn(hub.client, 'uploadKeyPackages').mockImplementation(() => {
      offsetMs += 40 * 86_400 * 1000
      return Promise.reject(new Error('socket closed')) as unknown as ReturnType<
        typeof hub.client.uploadKeyPackages
      >
    })

    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 3,
      lowWater: 2,
    })

    try {
      const result = await pool.ensureStocked()

      assert(!result.ok)
      expect(result.error.stage).toBe('upload')
      expect(await store.list(hub.identity.id)).toHaveLength(3)
    } finally {
      dateSpy.mockRestore()
    }
  })

  test('a real hub refusal throws instead of returning', async () => {
    const denying = await createTestHub(hub.identity, (req) => req.action !== 'keypackage/status')
    try {
      const pool = createKeyPackagePool({
        now: Date.now,
        identity: denying.identity,
        client: denying.client,
        store: createMemoryKeyPackagePoolStore(),
      })

      await expect(pool.ensureStocked()).rejects.toThrow(HubRefusedError)
    } finally {
      await denying.dispose()
    }
  })

  test('a refusal at the status stage still prunes an expired record', async () => {
    const store = createMemoryKeyPackagePoolStore()
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'ordinary',
        ref: 'dead',
        keyPackage: 'a',
        privatePackage: 'b',
        notAfter: Math.floor(Date.now() / 1000) - 30 * 86_400,
      },
    })
    vi.spyOn(hub.client, 'keyPackageStatus').mockRejectedValue(
      HubErrors.create('AUTHORIZATION_DENIED', { message: 'denied' }),
    )
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await expect(pool.ensureStocked()).rejects.toThrow(HubRefusedError)

    expect(await store.list(hub.identity.id)).toHaveLength(0)
  })

  test('a refused call reports its code and stage', async () => {
    const denying = await createTestHub(hub.identity, (req) => req.action !== 'keypackage/status')
    try {
      const pool = createKeyPackagePool({
        now: Date.now,
        identity: denying.identity,
        client: denying.client,
        store: createMemoryKeyPackagePoolStore(),
      })

      await pool.ensureStocked()
      expect.unreachable('expected a throw')
    } catch (error) {
      expect(HubErrors.is(error, 'AUTHORIZATION_DENIED')).toBe(true)
      expect((error as HubRefusedError).stage).toBe('status')
    } finally {
      await denying.dispose()
    }
  })

  test('a package over the wire schema limit is refused', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const realUpload = hub.client.uploadKeyPackages.bind(hub.client)
    vi.spyOn(hub.client, 'uploadKeyPackages').mockImplementation(() => {
      return realUpload({ keyPackages: ['A'.repeat(MAX_KEY_PACKAGE_LENGTH + 1)] })
    })
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 1,
      lowWater: 1,
    })

    try {
      await pool.ensureStocked()
      expect.unreachable('expected a throw')
    } catch (error) {
      expect(error).toBeInstanceOf(HubRefusedError)
      expect(EnkakuErrors.is(error, 'INVALID_MESSAGE')).toBe(true)
    }
  })

  test('a quota refusal from the real hub is retryable, not a throw', async () => {
    await hub.client.uploadKeyPackages({
      keyPackages: Array.from({ length: 50 }, (_, index) => `a-${index}`),
    })
    await hub.client.uploadKeyPackages({
      keyPackages: Array.from({ length: 50 }, (_, index) => `b-${index}`),
    })
    const store = createMemoryKeyPackagePoolStore()
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 110,
      lowWater: 105,
    })

    const result = await pool.ensureStocked()

    assert(!result.ok)
    expect(result.error).toBeInstanceOf(HubRetryableError)
    expect(HubErrors.is(result.error, 'KEYPACKAGE_QUOTA')).toBe(true)
  })

  test('the next call mints against the hub count rather than re-uploading a failed batch', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const upload = vi
      .spyOn(hub.client, 'uploadKeyPackages')
      .mockRejectedValueOnce(new Error('socket closed'))
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      target: 3,
      lowWater: 2,
    })

    expect((await pool.ensureStocked()).ok).toBe(false)
    const stranded = (await store.list(hub.identity.id)).map((record) => record.ref)

    const second = await pool.ensureStocked().orThrow()

    expect(second).toEqual({ minted: 3, depth: 3 })
    const secondUploadParams = upload.mock.calls[1]?.[0] as UploadKeyPackagesParams
    const secondUpload = secondUploadParams.keyPackages
    const strandedPackages = new Set(
      (await store.list(hub.identity.id))
        .filter((record) => stranded.includes(record.ref))
        .map((record) => record.keyPackage),
    )
    expect(secondUpload.some((keyPackage) => strandedPackages.has(keyPackage))).toBe(false)
    expect(await store.list(hub.identity.id)).toHaveLength(6)
  })

  test('concurrent callers share one failing run and one error instance', async () => {
    const store = createMemoryKeyPackagePoolStore()
    const status = vi
      .spyOn(hub.client, 'keyPackageStatus')
      .mockRejectedValue(new Error('socket closed'))
    const pool = createKeyPackagePool({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const [first, second] = await Promise.all([pool.ensureStocked(), pool.ensureStocked()])

    expect(status).toHaveBeenCalledTimes(1)
    assert(!first.ok && !second.ok)
    expect(first.error).toBe(second.error)
  })
})
