import type { UploadLastResortKeyPackageParams } from '@kumiai/hub-client'
import { HubErrors } from '@kumiai/hub-protocol'
import { LAST_RESORT_LIFETIME_DAYS, UnsupportedCiphersuiteError } from '@kumiai/mls'
import { fromB64 } from '@sozai/codec'
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest'

import { HubRefusedError, HubRetryableError } from '../src/errors.js'
import { createLastResortProvisioner } from '../src/provisioner.js'
import { createMemoryLastResortStore, type LastResortStore } from '../src/store.js'
import { createTestHub, type TestHub } from './fixtures/hub.js'

let hub: TestHub

beforeEach(async () => {
  hub = await createTestHub()
})

afterEach(async () => {
  await hub.dispose()
})

describe('ensureProvisioned', () => {
  test('an empty store mints, uploads once, and records the upload', async () => {
    const store = createMemoryLastResortStore()
    const upload = vi.spyOn(hub.client, 'uploadLastResortKeyPackage')
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const result = await provisioner.ensureProvisioned().orThrow()

    expect(result.rotated).toBe(true)
    expect(upload).toHaveBeenCalledTimes(1)

    const records = await store.list(hub.identity.id)
    expect(records).toHaveLength(1)
    expect(records[0]?.ref).toBe(result.ref)
    expect(records[0]?.uploadedAt).toBeTypeOf('number')

    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBe(
      records[0]?.keyPackage,
    )

    const expectedNotAfter = Math.floor(Date.now() / 1000) + LAST_RESORT_LIFETIME_DAYS * 86_400
    expect(records[0]?.notAfter).toBeGreaterThan(expectedNotAfter - 86_400)
    expect(records[0]?.notAfter).toBeLessThan(expectedNotAfter + 86_400)
  })

  test('a second call inside the validity window uploads nothing', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const upload = vi.spyOn(hub.client, 'uploadLastResortKeyPackage')
    const second = await provisioner.ensureProvisioned().orThrow()

    expect(second).toEqual({ rotated: false, ref: first.ref })
    expect(upload).not.toHaveBeenCalled()
    expect(await store.list(hub.identity.id)).toHaveLength(1)
  })

  test('overlapping calls produce one rotation and one upload', async () => {
    const store = createMemoryLastResortStore()
    const upload = vi.spyOn(hub.client, 'uploadLastResortKeyPackage')
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const [a, b] = await Promise.all([
      provisioner.ensureProvisioned().orThrow(),
      provisioner.ensureProvisioned().orThrow(),
    ])

    expect(a).toEqual(b)
    expect(upload).toHaveBeenCalledTimes(1)
    expect(await store.list(hub.identity.id)).toHaveLength(1)
  })

  test('a stale pending record is not resumed; a fresh package is minted instead', async () => {
    const store = createMemoryLastResortStore()
    const staleRef = 'stale-ref'
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'last-resort',
        ref: staleRef,
        keyPackage: 'kp-stale',
        privatePackage: 'priv-stale',
        notAfter: Math.floor(Date.now() / 1000) + 10 * 86_400,
        uploadedAt: null,
      },
    })
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const result = await provisioner.ensureProvisioned().orThrow()

    expect(result.rotated).toBe(true)
    expect(result.ref).not.toBe(staleRef)

    const records = await store.list(hub.identity.id)
    const fresh = records.find((record) => record.ref === result.ref)
    expect(fresh?.uploadedAt).toBeTypeOf('number')

    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBe(
      fresh?.keyPackage,
    )
  })

  test('repairs a slot the hub lost', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })
    const first = await provisioner.ensureProvisioned().orThrow()
    await hub.hubStore.storeLastResortKeyPackage({
      ownerDID: hub.identity.id,
      keyPackage: 'kp-something-else',
    })

    const second = await provisioner.ensureProvisioned().orThrow()

    expect(second.rotated).toBe(true)
    expect(second.ref).toBe(first.ref)
    const records = await store.list(hub.identity.id)
    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBe(
      records[0]?.keyPackage,
    )
  })
})

describe('an interrupted provision', () => {
  test('is resumed by uploading the pending record, not by minting', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const failing = vi
      .spyOn(hub.client, 'uploadLastResortKeyPackage')
      .mockRejectedValueOnce(new Error('offline'))
    const failure = await provisioner.ensureProvisioned()
    assert(!failure.ok)
    expect(failure.error).toBeInstanceOf(HubRetryableError)
    expect(failure.error.stage).toBe('upload')

    const pending = await store.list(hub.identity.id)
    expect(pending).toHaveLength(1)
    expect(pending[0]?.uploadedAt).toBeNull()
    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBeNull()

    failing.mockRestore()
    const result = await provisioner.ensureProvisioned().orThrow()

    expect(result).toEqual({ rotated: true, ref: pending[0]?.ref })
    const settled = await store.list(hub.identity.id)
    expect(settled).toHaveLength(1)
    expect(settled[0]?.uploadedAt).toBeTypeOf('number')
    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBe(
      pending[0]?.keyPackage,
    )
  })

  test('re-uploading an already-served package is a no-op on the slot', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const record = (await store.list(hub.identity.id))[0]
    expect(record).toBeDefined()
    if (record == null) return

    await store.put({ ownerDID: hub.identity.id, record: { ...record, uploadedAt: null } })

    const result = await provisioner.ensureProvisioned().orThrow()

    expect(result).toEqual({ rotated: true, ref: first.ref })
    expect(await store.list(hub.identity.id)).toHaveLength(1)
    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBe(
      record.keyPackage,
    )
  })

  test('an upload failure is returned rather than resolving quietly', async () => {
    const store = createMemoryLastResortStore()
    vi.spyOn(hub.client, 'uploadLastResortKeyPackage').mockRejectedValue(new Error('hub refused'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const result = await provisioner.ensureProvisioned()
    assert(!result.ok)
    expect(result.error).toBeInstanceOf(HubRetryableError)
    expect(result.error.stage).toBe('upload')

    expect((await store.list(hub.identity.id))[0]?.uploadedAt).toBeNull()
    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBeNull()
  })

  test('a failed call does not block the next one', async () => {
    const store = createMemoryLastResortStore()
    const spy = vi
      .spyOn(hub.client, 'uploadLastResortKeyPackage')
      .mockRejectedValueOnce(new Error('offline'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const failure = await provisioner.ensureProvisioned()
    assert(!failure.ok)
    expect(failure.error).toBeInstanceOf(HubRetryableError)
    expect(failure.error.stage).toBe('upload')
    spy.mockRestore()

    await expect(provisioner.ensureProvisioned().orThrow()).resolves.toMatchObject({
      rotated: true,
    })
  })
})

describe('a store failure on the confirming write', () => {
  test('propagates the raw store error rather than resolving as a retryable Result', async () => {
    const inner = createMemoryLastResortStore()
    const storeError = new Error('disk full')
    const store: LastResortStore = {
      list: (ownerDID) => inner.list(ownerDID),
      delete: ({ ownerDID, ref }) => inner.delete({ ownerDID, ref }),
      put: ({ ownerDID, record }) =>
        record.uploadedAt == null ? inner.put({ ownerDID, record }) : Promise.reject(storeError),
    }
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await expect(provisioner.ensureProvisioned()).rejects.toBe(storeError)
  })
})

const DAY = 86_400

function secondsFromNow(days: number): number {
  return Math.floor(Date.now() / 1000) + days * DAY
}

describe('rotation and retention', () => {
  test('a package inside the rotation window is replaced, and the old one is kept', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const original = (await store.list(hub.identity.id))[0]
    expect(original).toBeDefined()
    if (original == null) return

    await store.put({
      ownerDID: hub.identity.id,
      record: { ...original, notAfter: secondsFromNow(10) },
    })

    const second = await provisioner.ensureProvisioned().orThrow()

    expect(second.rotated).toBe(true)
    expect(second.ref).not.toBe(first.ref)
    const records = await store.list(hub.identity.id)
    const refs = records.map((r) => r.ref).sort()
    expect(refs).toEqual([first.ref, second.ref].sort())

    const rotated = records.find((r) => r.ref === second.ref)
    expect(rotated).toBeDefined()
    expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBe(
      rotated?.keyPackage,
    )
    expect(rotated?.keyPackage).not.toBe(original.keyPackage)
  })

  test('a package one day inside the rotation window is rotated', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const original = (await store.list(hub.identity.id))[0]
    expect(original).toBeDefined()
    if (original == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: { ...original, notAfter: secondsFromNow(29) },
    })

    const second = await provisioner.ensureProvisioned().orThrow()

    expect(second.rotated).toBe(true)
    expect(second.ref).not.toBe(first.ref)
  })

  test('a package just outside the rotation window is left alone', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const original = (await store.list(hub.identity.id))[0]
    expect(original).toBeDefined()
    if (original == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: { ...original, notAfter: secondsFromNow(31) },
    })

    const second = await provisioner.ensureProvisioned().orThrow()

    expect(second).toEqual({ rotated: false, ref: first.ref })
  })

  test('rotateWithinDays is honoured when overridden', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      rotateWithinDays: 5,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const original = (await store.list(hub.identity.id))[0]
    expect(original).toBeDefined()
    if (original == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: { ...original, notAfter: secondsFromNow(10) },
    })

    expect(await provisioner.ensureProvisioned().orThrow()).toEqual({
      rotated: false,
      ref: first.ref,
    })
  })

  test('a record past its lifetime plus the grace is pruned', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await provisioner.ensureProvisioned().orThrow()
    const live = (await store.list(hub.identity.id))[0]
    expect(live).toBeDefined()
    if (live == null) return

    await store.put({
      ownerDID: hub.identity.id,
      record: {
        ...live,
        kind: 'last-resort',
        ref: 'stale-ref',
        keyPackage: 'kp-stale',
        notAfter: secondsFromNow(-8),
        uploadedAt: 1,
      },
    })

    const result = await provisioner.ensureProvisioned().orThrow()

    expect(result).toEqual({ rotated: false, ref: live.ref })
    expect((await store.list(hub.identity.id)).map((r) => r.ref)).toEqual([live.ref])
  })

  test('a record six days past its lifetime is kept', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await provisioner.ensureProvisioned().orThrow()
    const live = (await store.list(hub.identity.id))[0]
    expect(live).toBeDefined()
    if (live == null) return

    await store.put({
      ownerDID: hub.identity.id,
      record: {
        ...live,
        kind: 'last-resort',
        ref: 'six-day-ref',
        keyPackage: 'kp-six-day',
        notAfter: secondsFromNow(-6),
        uploadedAt: 1,
      },
    })

    await provisioner.ensureProvisioned().orThrow()

    expect((await store.list(hub.identity.id)).map((r) => r.ref).sort()).toEqual(
      [live.ref, 'six-day-ref'].sort(),
    )
  })

  test('a record inside the retention grace is kept', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await provisioner.ensureProvisioned().orThrow()
    const live = (await store.list(hub.identity.id))[0]
    expect(live).toBeDefined()
    if (live == null) return

    await store.put({
      ownerDID: hub.identity.id,
      record: {
        ...live,
        kind: 'last-resort',
        ref: 'recent-ref',
        keyPackage: 'kp-recent',
        notAfter: secondsFromNow(-3),
        uploadedAt: 1,
      },
    })

    await provisioner.ensureProvisioned().orThrow()

    expect((await store.list(hub.identity.id)).map((r) => r.ref).sort()).toEqual(
      [live.ref, 'recent-ref'].sort(),
    )
  })

  test('retainAfterExpiryDays is honoured when overridden', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      retainAfterExpiryDays: 1,
    })

    await provisioner.ensureProvisioned().orThrow()
    const live = (await store.list(hub.identity.id))[0]
    expect(live).toBeDefined()
    if (live == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        ...live,
        kind: 'last-resort',
        ref: 'stale-ref',
        keyPackage: 'kp-stale',
        notAfter: secondsFromNow(-3),
        uploadedAt: 1,
      },
    })

    await provisioner.ensureProvisioned().orThrow()

    expect((await store.list(hub.identity.id)).map((r) => r.ref)).toEqual([live.ref])
  })

  test('an expired package is rotated rather than reported as fine', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const original = (await store.list(hub.identity.id))[0]
    expect(original).toBeDefined()
    if (original == null) return
    await store.put({
      ownerDID: hub.identity.id,
      record: { ...original, notAfter: secondsFromNow(-1) },
    })

    const second = await provisioner.ensureProvisioned().orThrow()

    expect(second.rotated).toBe(true)
    expect(second.ref).not.toBe(first.ref)
  })

  test('a resumed record survives its own prune when the clock advances during the upload', async () => {
    const store = createMemoryLastResortStore()
    const pendingRef = 'pending-ref'
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'last-resort',
        ref: pendingRef,
        keyPackage: 'kp-pending',
        privatePackage: 'priv-pending',
        notAfter: secondsFromNow(31),
        uploadedAt: null,
      },
    })

    let offsetMs = 0
    const realNow = Date.now.bind(Date)
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs)

    const realUpload = hub.client.uploadLastResortKeyPackage.bind(hub.client)
    const uploadSpy = vi
      .spyOn(hub.client, 'uploadLastResortKeyPackage')
      .mockImplementation((params: UploadLastResortKeyPackageParams) => {
        const call = realUpload(params)
        void call.then(() => {
          offsetMs += 40 * DAY * 1000
        })
        return call
      })

    try {
      const provisioner = createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store,
      })

      const result = await provisioner.ensureProvisioned().orThrow()

      expect(result).toEqual({ rotated: true, ref: pendingRef })
      expect((await store.list(hub.identity.id)).map((r) => r.ref)).toEqual([pendingRef])
      expect(await hub.hubStore.fetchLastResortKeyPackage({ ownerDID: hub.identity.id })).toBe(
        'kp-pending',
      )
    } finally {
      uploadSpy.mockRestore()
      dateSpy.mockRestore()
    }
  })
})

describe('the options passthrough', () => {
  test('provisioner refuses an old suite name', async () => {
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store: createMemoryLastResortStore(),
      options: { ciphersuiteName: 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519' },
    })
    await expect(provisioner.ensureProvisioned().orThrow()).rejects.toBeInstanceOf(
      UnsupportedCiphersuiteError,
    )
  })

  test.each([{ ciphersuiteName: undefined, codepoint: 0xf00d }])(
    'provisioner passes the ciphersuite through',
    async ({ ciphersuiteName, codepoint }) => {
      const store = createMemoryLastResortStore()
      const provisioner = createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store,
        options: { ciphersuiteName },
      })
      const result = await provisioner.ensureProvisioned().orThrow()
      const record = (await store.list(hub.identity.id))[0]
      expect(record).toBeDefined()
      if (record == null) throw new Error('missing stored key package')
      const bytes = fromB64(record.keyPackage)
      expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(2)).toBe(
        codepoint,
      )
      expect(record.ref).toBe(result.ref)
    },
  )
})

describe('option validation', () => {
  test('rotateWithinDays of 0 is rejected', () => {
    expect(() =>
      createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryLastResortStore(),
        rotateWithinDays: 0,
      }),
    ).toThrow(
      `mls-hub: rotateWithinDays must be a finite number greater than 0 and less than the ${LAST_RESORT_LIFETIME_DAYS}-day last-resort lifetime, got 0`,
    )
  })

  test('a negative rotateWithinDays is rejected', () => {
    expect(() =>
      createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryLastResortStore(),
        rotateWithinDays: -1,
      }),
    ).toThrow(
      `mls-hub: rotateWithinDays must be a finite number greater than 0 and less than the ${LAST_RESORT_LIFETIME_DAYS}-day last-resort lifetime, got -1`,
    )
  })

  test('a NaN rotateWithinDays is rejected', () => {
    expect(() =>
      createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryLastResortStore(),
        rotateWithinDays: Number.NaN,
      }),
    ).toThrow(
      `mls-hub: rotateWithinDays must be a finite number greater than 0 and less than the ${LAST_RESORT_LIFETIME_DAYS}-day last-resort lifetime, got NaN`,
    )
  })

  test('a rotateWithinDays equal to the package lifetime is rejected', () => {
    expect(() =>
      createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryLastResortStore(),
        rotateWithinDays: LAST_RESORT_LIFETIME_DAYS,
      }),
    ).toThrow(
      `mls-hub: rotateWithinDays must be a finite number greater than 0 and less than the ${LAST_RESORT_LIFETIME_DAYS}-day last-resort lifetime, got ${LAST_RESORT_LIFETIME_DAYS}`,
    )
  })

  test('a rotateWithinDays beyond the package lifetime is rejected', () => {
    expect(() =>
      createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryLastResortStore(),
        rotateWithinDays: 100,
      }),
    ).toThrow(
      `mls-hub: rotateWithinDays must be a finite number greater than 0 and less than the ${LAST_RESORT_LIFETIME_DAYS}-day last-resort lifetime, got 100`,
    )
  })

  test('a rotateWithinDays one day under the package lifetime is accepted and still no-ops', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      rotateWithinDays: LAST_RESORT_LIFETIME_DAYS - 1,
    })

    const first = await provisioner.ensureProvisioned().orThrow()
    const upload = vi.spyOn(hub.client, 'uploadLastResortKeyPackage')

    expect(await provisioner.ensureProvisioned().orThrow()).toEqual({
      rotated: false,
      ref: first.ref,
    })
    expect(upload).not.toHaveBeenCalled()
    expect(await store.list(hub.identity.id)).toHaveLength(1)
  })

  test('a negative retainAfterExpiryDays is rejected', () => {
    expect(() =>
      createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryLastResortStore(),
        retainAfterExpiryDays: -1,
      }),
    ).toThrow('mls-hub: retainAfterExpiryDays must be a finite number of 0 or more, got -1')
  })

  test('a NaN retainAfterExpiryDays is rejected', () => {
    expect(() =>
      createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store: createMemoryLastResortStore(),
        retainAfterExpiryDays: Number.NaN,
      }),
    ).toThrow('mls-hub: retainAfterExpiryDays must be a finite number of 0 or more, got NaN')
  })

  test('retainAfterExpiryDays of 0 is accepted and prunes at the lifetime boundary', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
      retainAfterExpiryDays: 0,
    })

    await provisioner.ensureProvisioned().orThrow()
    const live = (await store.list(hub.identity.id))[0]
    expect(live).toBeDefined()
    if (live == null) return

    await store.put({
      ownerDID: hub.identity.id,
      record: {
        ...live,
        kind: 'last-resort',
        ref: 'just-expired-ref',
        keyPackage: 'kp-just-expired',
        notAfter: Math.floor(Date.now() / 1000) - 60,
        uploadedAt: 1,
      },
    })
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        ...live,
        kind: 'last-resort',
        ref: 'still-valid-ref',
        keyPackage: 'kp-still-valid',
        notAfter: secondsFromNow(1),
        uploadedAt: 1,
      },
    })

    await provisioner.ensureProvisioned().orThrow()

    expect((await store.list(hub.identity.id)).map((r) => r.ref).sort()).toEqual(
      [live.ref, 'still-valid-ref'].sort(),
    )
  })
})

describe('ensureProvisioned failure paths', () => {
  test('a status failure leaves the local record intact and returns a retryable error', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })
    const { ref } = await provisioner.ensureProvisioned().orThrow()
    vi.spyOn(hub.client, 'keyPackageStatus').mockRejectedValue(new Error('socket closed'))
    const upload = vi.spyOn(hub.client, 'uploadLastResortKeyPackage')

    const result = await provisioner.ensureProvisioned()

    assert(!result.ok)
    expect(result.error).toBeInstanceOf(HubRetryableError)
    expect(result.error.stage).toBe('status')
    expect(upload).not.toHaveBeenCalled()
    const records = await store.list(hub.identity.id)
    expect(records).toHaveLength(1)
    expect(records[0]?.ref).toBe(ref)
    expect(records[0]?.uploadedAt).not.toBeNull()
  })

  test('a status failure in the readback branch still prunes an expired record', async () => {
    const store = createMemoryLastResortStore()
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'last-resort',
        ref: 'live-ref',
        keyPackage: 'kp-live',
        privatePackage: 'priv-live',
        notAfter: secondsFromNow(90),
        uploadedAt: Date.now(),
      },
    })
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'last-resort',
        ref: 'dead',
        keyPackage: 'a',
        privatePackage: 'b',
        notAfter: Math.floor(Date.now() / 1000) - 120 * 86_400,
        uploadedAt: 1,
      },
    })
    vi.spyOn(hub.client, 'keyPackageStatus').mockRejectedValue(new Error('socket closed'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const result = await provisioner.ensureProvisioned()

    assert(!result.ok)
    expect(result.error).toBeInstanceOf(HubRetryableError)
    expect(result.error.stage).toBe('status')
    expect((await store.list(hub.identity.id)).map((r) => r.ref)).toEqual(['live-ref'])
  })

  test('a status failure does not suppress the readback on the next call', async () => {
    const store = createMemoryLastResortStore()
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })
    const { ref } = await provisioner.ensureProvisioned().orThrow()
    await hub.hubStore.storeLastResortKeyPackage({
      ownerDID: hub.identity.id,
      keyPackage: 'something-else',
    })
    const status = vi
      .spyOn(hub.client, 'keyPackageStatus')
      .mockRejectedValueOnce(new Error('socket closed'))

    expect((await provisioner.ensureProvisioned()).ok).toBe(false)
    const repaired = await provisioner.ensureProvisioned().orThrow()

    expect(status).toHaveBeenCalledTimes(2)
    expect(repaired).toEqual({ rotated: true, ref })
  })

  test('an upload failure returns a retryable error and leaves the record resumable', async () => {
    const store = createMemoryLastResortStore()
    vi.spyOn(hub.client, 'uploadLastResortKeyPackage').mockRejectedValue(new Error('socket closed'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const result = await provisioner.ensureProvisioned()

    assert(!result.ok)
    expect(result.error.stage).toBe('upload')
    const records = await store.list(hub.identity.id)
    expect(records).toHaveLength(1)
    expect(records[0]?.uploadedAt).toBeNull()
  })

  test('a transport failure resuming a pending record returns a retryable error and leaves it resumable', async () => {
    const store = createMemoryLastResortStore()
    const pendingRef = 'pending-ref'
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'last-resort',
        ref: pendingRef,
        keyPackage: 'kp-pending',
        privatePackage: 'priv-pending',
        notAfter: secondsFromNow(60),
        uploadedAt: null,
      },
    })
    vi.spyOn(hub.client, 'uploadLastResortKeyPackage').mockRejectedValue(new Error('socket closed'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const result = await provisioner.ensureProvisioned()

    assert(!result.ok)
    expect(result.error).toBeInstanceOf(HubRetryableError)
    expect(result.error.stage).toBe('upload')
    const records = await store.list(hub.identity.id)
    expect(records).toHaveLength(1)
    expect(records[0]?.ref).toBe(pendingRef)
    expect(records[0]?.uploadedAt).toBeNull()
  })

  test('the next call resumes the same package rather than minting', async () => {
    const store = createMemoryLastResortStore()
    const upload = vi
      .spyOn(hub.client, 'uploadLastResortKeyPackage')
      .mockRejectedValueOnce(new Error('socket closed'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    expect((await provisioner.ensureProvisioned()).ok).toBe(false)
    const pending = (await store.list(hub.identity.id))[0]

    const second = await provisioner.ensureProvisioned().orThrow()

    expect(second).toEqual({ rotated: true, ref: pending?.ref })
    expect(upload).toHaveBeenCalledTimes(2)
    expect(await store.list(hub.identity.id)).toHaveLength(1)
  })

  test('a refusal throws instead of returning', async () => {
    const store = createMemoryLastResortStore()
    vi.spyOn(hub.client, 'uploadLastResortKeyPackage').mockRejectedValue(
      HubErrors.create('AUTHORIZATION_DENIED', { message: 'denied' }),
    )
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await expect(provisioner.ensureProvisioned()).rejects.toThrow(HubRefusedError)
  })

  test('a refusal still prunes an expired record', async () => {
    const store = createMemoryLastResortStore()
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'last-resort',
        ref: 'dead',
        keyPackage: 'a',
        privatePackage: 'b',
        notAfter: Math.floor(Date.now() / 1000) - 120 * 86_400,
        uploadedAt: 1,
      },
    })
    vi.spyOn(hub.client, 'uploadLastResortKeyPackage').mockRejectedValue(
      HubErrors.create('AUTHORIZATION_DENIED', { message: 'denied' }),
    )
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    await expect(provisioner.ensureProvisioned()).rejects.toThrow(HubRefusedError)

    const records = await store.list(hub.identity.id)
    expect(records).toHaveLength(1)
    expect(records[0]?.ref).not.toBe('dead')
  })

  test('an expired record is pruned on a failure path', async () => {
    const store = createMemoryLastResortStore()
    await store.put({
      ownerDID: hub.identity.id,
      record: {
        kind: 'last-resort',
        ref: 'dead',
        keyPackage: 'a',
        privatePackage: 'b',
        notAfter: Math.floor(Date.now() / 1000) - 120 * 86_400,
        uploadedAt: 1,
      },
    })
    vi.spyOn(hub.client, 'uploadLastResortKeyPackage').mockRejectedValue(new Error('socket closed'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    expect((await provisioner.ensureProvisioned()).ok).toBe(false)

    const records = await store.list(hub.identity.id)
    expect(records).toHaveLength(1)
    expect(records[0]?.ref).not.toBe('dead')
  })

  test('concurrent callers share one failing run and one error instance', async () => {
    const store = createMemoryLastResortStore()
    const upload = vi
      .spyOn(hub.client, 'uploadLastResortKeyPackage')
      .mockRejectedValue(new Error('socket closed'))
    const provisioner = createLastResortProvisioner({
      now: Date.now,
      identity: hub.identity,
      client: hub.client,
      store,
    })

    const [first, second] = await Promise.all([
      provisioner.ensureProvisioned(),
      provisioner.ensureProvisioned(),
    ])

    expect(upload).toHaveBeenCalledTimes(1)
    assert(!first.ok && !second.ok)
    expect(first.error).toBe(second.error)
  })

  test('a mint survives its own prune when the clock advances during a failed upload', async () => {
    const store = createMemoryLastResortStore()

    let offsetMs = 0
    const realNow = Date.now.bind(Date)
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offsetMs)
    vi.spyOn(hub.client, 'uploadLastResortKeyPackage').mockImplementation(() => {
      offsetMs += 100 * 86_400 * 1000
      return Promise.reject(new Error('socket closed')) as unknown as ReturnType<
        typeof hub.client.uploadLastResortKeyPackage
      >
    })

    try {
      const provisioner = createLastResortProvisioner({
        now: Date.now,
        identity: hub.identity,
        client: hub.client,
        store,
      })

      const result = await provisioner.ensureProvisioned()

      expect(result.ok).toBe(false)
      const records = await store.list(hub.identity.id)
      expect(records).toHaveLength(1)
      expect(records[0]?.uploadedAt).toBeNull()
    } finally {
      dateSpy.mockRestore()
    }
  })
})

test('injected clock records the upload wall timestamp', async () => {
  const store = createMemoryLastResortStore()
  const provisioner = createLastResortProvisioner({
    identity: hub.identity,
    client: hub.client,
    store,
    now: () => 1_700_000_000_000,
  })
  await provisioner.ensureProvisioned().orThrow()
  expect((await store.list(hub.identity.id))[0]?.uploadedAt).toBe(1_700_000_000_000)
})
