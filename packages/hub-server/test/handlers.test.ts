// biome-ignore-all lint/suspicious/noExplicitAny: handlers are dispatched through a loosely-typed map in these tests
import type { RequestHandler } from '@enkaku/server'
import type { HubProtocol, HubStore } from '@kumiai/hub-protocol'
import {
  KeyPackageQuotaExceededError,
  keyPackageDigest,
  NotSubscribedError,
} from '@kumiai/hub-protocol'
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'

import type { AuthorizeRequest } from '../src/authorize.js'
import type { CreateHandlersParams } from '../src/handlers.js'
import { createHandlers } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'
import { publicHubError } from './public-hub-error.js'

const REQUESTER = 'did:key:requester'
const TARGET = 'did:key:target'

type ReqCtxParams = {
  prc: string
  param: Record<string, unknown>
  did?: string
}

function reqCtx({ prc, param, did = REQUESTER }: ReqCtxParams) {
  return {
    message: { header: {}, payload: { typ: 'request', prc, rid: '1', iss: did } },
    param,
  } as never
}

function setup(overrides: Partial<CreateHandlersParams> = {}) {
  const store = createMemoryStore()
  const registry = new HubClientRegistry()
  const handlers = createHandlers({ serverDID: 'did:key:hub', store, registry, ...overrides })
  return { store, registry, handlers }
}

describe('authorize dispatch on newly-gated actions', () => {
  test('keypackage/fetch refusal throws with the authorization-denied wire code', async () => {
    const seen: Array<AuthorizeRequest> = []
    const { handlers } = setup({
      authorize: (req) => {
        seen.push(req)
        return req.action !== 'keypackage/fetch'
      },
    })
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 2 } }),
      ),
    ).rejects.toSatisfy(publicHubError({ code: 'KM04', reason: 'AUTHORIZATION_DENIED' }))
    expect(seen[0]).toMatchObject({ action: 'keypackage/fetch', did: REQUESTER, targetDID: TARGET })
  })

  test('keypackage/upload refusal throws with the authorization-denied wire code', async () => {
    const { handlers } = setup({ authorize: (req) => req.action !== 'keypackage/upload' })
    await expect(
      (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['kp'] } }),
      ),
    ).rejects.toSatisfy(publicHubError({ code: 'KM04', reason: 'AUTHORIZATION_DENIED' }))
  })

  test('topic/fetch refusal throws with the topic-denied wire code', async () => {
    const { handlers } = setup({ authorize: (req) => req.action !== 'topic/fetch' })
    await expect(
      (handlers['hub/v1/topic/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/topic/fetch', param: { topicID: 't' } }),
      ),
    ).rejects.toSatisfy(publicHubError({ code: 'KM04', reason: 'TOPIC_DENIED' }))
  })

  test('subscribe refusal uses the topic-denied reason', async () => {
    const { handlers } = setup({ authorize: (req) => req.action !== 'subscribe' })
    await expect(
      (handlers['hub/v1/subscribe'] as any)(
        reqCtx({ prc: 'hub/v1/subscribe', param: { topicID: 't' } }),
      ),
    ).rejects.toSatisfy(publicHubError({ code: 'KM04', reason: 'TOPIC_DENIED' }))
  })
})

describe('per-target-DID key-package consumption quota', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })
  afterEach(() => vi.useRealTimers())

  test('many requesters collectively cannot drain one target past the per-target budget', async () => {
    const { store, handlers } = setup({
      keyPackageFetchLimits: { maxPerTargetConsumed: 4, maxRequests: 1000 },
    })
    for (let i = 0; i < 20; i++)
      await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: `kp-${i}` })

    for (let i = 0; i < 4; i++) {
      await (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/fetch',
          param: { did: TARGET, count: 1 },
          did: `did:key:r${i}`,
        }),
      )
    }
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/fetch',
          param: { did: TARGET, count: 1 },
          did: 'did:key:r5',
        }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'KEYPACKAGE_FETCH_LIMIT' } })
  })

  test('the per-target budget refills after the window', async () => {
    const { store, handlers } = setup({
      keyPackageFetchLimits: { maxPerTargetConsumed: 1, maxRequests: 1000, windowMs: 1000 },
    })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-1' })
    await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    )
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'KEYPACKAGE_FETCH_LIMIT' } })
    vi.advanceTimersByTime(1000)
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).resolves.toMatchObject({ keyPackages: ['kp-1'] })
  })
})

describe('rate limits on mutating operations', () => {
  test('upload is throttled by the per-DID limiter', async () => {
    const { handlers } = setup({ rateLimits: { perDID: { rate: 0, burst: 2 } } })
    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['a'] } }),
    )
    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['b'] } }),
    )
    await expect(
      (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['c'] } }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'RATE_LIMITED' } })
  })

  test('subscribe is throttled by the per-DID limiter', async () => {
    const { handlers } = setup({
      authorize: () => true,
      rateLimits: { perDID: { rate: 0, burst: 1 } },
    })
    await (handlers['hub/v1/subscribe'] as any)(
      reqCtx({ prc: 'hub/v1/subscribe', param: { topicID: 't1' } }),
    )
    await expect(
      (handlers['hub/v1/subscribe'] as any)(
        reqCtx({ prc: 'hub/v1/subscribe', param: { topicID: 't2' } }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'RATE_LIMITED' } })
  })
})

describe('keypackage/fetch ordering: authorize -> per-requester -> per-target', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })
  afterEach(() => vi.useRealTimers())

  test('an authz-refused fetch does not charge the per-target consumption window', async () => {
    const deniedDID = 'did:key:denied'
    const { store, handlers } = setup({
      keyPackageFetchLimits: { maxPerTargetConsumed: 1, maxRequests: 1000 },
      authorize: (req) => !(req.action === 'keypackage/fetch' && req.did === deniedDID),
    })
    for (let i = 0; i < 5; i++)
      await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: `kp-${i}` })

    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/fetch',
          param: { did: TARGET, count: 1 },
          did: deniedDID,
        }),
      ),
    ).rejects.toMatchObject({ code: 'KM04', data: { reason: 'AUTHORIZATION_DENIED' } })

    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).resolves.toMatchObject({ keyPackages: ['kp-0'] })
  })

  test('a per-requester-throttled fetch does not charge the per-target consumption window', async () => {
    const { store, handlers } = setup({
      keyPackageFetchLimits: { maxPerTargetConsumed: 2, maxRequests: 1 },
    })
    for (let i = 0; i < 5; i++)
      await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: `kp-${i}` })

    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/fetch',
          param: { did: TARGET, count: 1 },
          did: 'did:key:r1',
        }),
      ),
    ).resolves.toMatchObject({ keyPackages: ['kp-0'] })

    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/fetch',
          param: { did: TARGET, count: 1 },
          did: 'did:key:r1',
        }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'KEYPACKAGE_FETCH_LIMIT' } })

    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/fetch',
          param: { did: TARGET, count: 1 },
          did: 'did:key:r2',
        }),
      ),
    ).resolves.toMatchObject({ keyPackages: ['kp-1'] })

    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/fetch',
          param: { did: TARGET, count: 1 },
          did: 'did:key:r3',
        }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'KEYPACKAGE_FETCH_LIMIT' } })
  })
})

describe('key-package fetch capping and unknown targets (previously untested)', () => {
  test('count is capped at maxCount', async () => {
    const { store, handlers } = setup({ keyPackageFetchLimits: { maxCount: 2 } })
    for (let i = 0; i < 5; i++)
      await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: `kp-${i}` })
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 5 } }),
    )
    expect(result.keyPackages).toEqual(['kp-0', 'kp-1'])
  })

  test('fetching for a DID with no stored packages returns an empty list', async () => {
    const { handlers } = setup()
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: 'did:key:nobody', count: 3 } }),
    )
    expect(result.keyPackages).toEqual([])
  })
})

describe('last-resort key package upload', () => {
  test('a last-resort upload lands in the slot, not the ordinary pool', async () => {
    const { store, handlers } = setup()
    const result = await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({
        prc: 'hub/v1/keypackage/upload',
        param: { keyPackages: ['kp-lr'], lastResort: true },
        did: TARGET,
      }),
    )
    expect(result.stored).toBe(1)
    expect(await store.fetchLastResortKeyPackage({ ownerDID: TARGET })).toBe('kp-lr')
    expect(await store.fetchKeyPackages({ ownerDID: TARGET, count: 1 })).toEqual([])
  })

  test('an upload without the flag still goes to the ordinary pool', async () => {
    const { store, handlers } = setup()
    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({
        prc: 'hub/v1/keypackage/upload',
        param: { keyPackages: ['kp-0', 'kp-1'] },
        did: TARGET,
      }),
    )
    expect(await store.fetchLastResortKeyPackage({ ownerDID: TARGET })).toBeNull()
    expect(await store.fetchKeyPackages({ ownerDID: TARGET, count: 2 })).toEqual(['kp-0', 'kp-1'])
  })

  test('a last-resort upload carrying more than one package is refused before charging anyone', async () => {
    const seen: Array<AuthorizeRequest> = []
    const { store, handlers } = setup({
      authorize: (req) => {
        seen.push(req)
        return true
      },
      rateLimits: { perDID: { rate: 0, burst: 1 } },
    })
    await expect(
      (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/upload',
          param: { keyPackages: ['a', 'b'], lastResort: true },
          did: TARGET,
        }),
      ),
    ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'INVALID_PAYLOAD' } })
    expect(await store.fetchLastResortKeyPackage({ ownerDID: TARGET })).toBeNull()
    expect(await store.fetchKeyPackages({ ownerDID: TARGET, count: 2 })).toEqual([])
    expect(seen).toEqual([])
    await expect(
      (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['ok'] }, did: TARGET }),
      ),
    ).resolves.toMatchObject({ stored: 1 })
  })

  test('the authorize hook sees the flag, so a host can refuse the slot alone', async () => {
    const seen: Array<AuthorizeRequest> = []
    const { store, handlers } = setup({
      authorize: (req) => {
        seen.push(req)
        return !(req.action === 'keypackage/upload' && req.lastResort === true)
      },
    })
    await expect(
      (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/upload',
          param: { keyPackages: ['kp-lr'], lastResort: true },
          did: TARGET,
        }),
      ),
    ).rejects.toMatchObject({ code: 'KM04', data: { reason: 'AUTHORIZATION_DENIED' } })
    expect(seen[0]).toMatchObject({ action: 'keypackage/upload', lastResort: true, count: 1 })

    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['kp-0'] }, did: TARGET }),
    )
    expect(await store.fetchKeyPackages({ ownerDID: TARGET, count: 1 })).toEqual(['kp-0'])
    expect(seen[1]).not.toHaveProperty('lastResort')
  })

  test('an explicit lastResort: false behaves exactly like an absent flag', async () => {
    const seen: Array<AuthorizeRequest> = []
    const { store, handlers } = setup({
      authorize: (req) => {
        seen.push(req)
        return true
      },
    })
    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({
        prc: 'hub/v1/keypackage/upload',
        param: { keyPackages: ['kp-explicit-false'], lastResort: false },
        did: TARGET,
      }),
    )
    expect(await store.fetchLastResortKeyPackage({ ownerDID: TARGET })).toBeNull()
    expect(await store.fetchKeyPackages({ ownerDID: TARGET, count: 1 })).toEqual([
      'kp-explicit-false',
    ])
    expect(seen[0]).not.toHaveProperty('lastResort')
  })
})

describe('last-resort key package fetch', () => {
  test('the slot tops up a short response, exactly once', async () => {
    const { store, handlers } = setup()
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-lr' })

    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 5 } }),
    )
    expect(result.keyPackages).toEqual(['kp-0', 'kp-lr'])

    const second = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 5 } }),
    )
    expect(second.keyPackages).toEqual(['kp-lr'])
  })

  test('a response that already satisfies count is not topped up', async () => {
    const { store, handlers } = setup()
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-lr' })

    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    )
    expect(result.keyPackages).toEqual(['kp-0'])
  })

  test('a target with no slot is unchanged: a short response stays short', async () => {
    const { store, handlers } = setup()
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 5 } }),
    )
    expect(result.keyPackages).toEqual(['kp-0'])
  })

  test('a spent per-target drain budget still yields the last-resort package', async () => {
    const { store, handlers } = setup({
      keyPackageFetchLimits: { maxPerTargetConsumed: 1, maxRequests: 1000 },
    })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-1' })
    await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-lr' })

    await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    )
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    )
    expect(result.keyPackages).toEqual(['kp-lr'])
    expect(await store.fetchKeyPackages({ ownerDID: TARGET, count: 1 })).toEqual(['kp-1'])
  })

  test('a spent budget is still refused when the target has no last-resort package', async () => {
    const { store, handlers } = setup({
      keyPackageFetchLimits: { maxPerTargetConsumed: 1, maxRequests: 1000 },
    })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-1' })

    await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    )
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'KEYPACKAGE_FETCH_LIMIT' } })
  })

  test('the per-requester rate limit is not bypassed by a last-resort package', async () => {
    const { store, handlers } = setup({ keyPackageFetchLimits: { maxRequests: 1 } })
    await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-lr' })

    await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    )
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'KEYPACKAGE_FETCH_LIMIT' } })
  })

  test('an authorize refusal is not bypassed by a last-resort package', async () => {
    const { store, handlers } = setup({ authorize: (req) => req.action !== 'keypackage/fetch' })
    await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-lr' })
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).rejects.toMatchObject({ code: 'KM04', data: { reason: 'AUTHORIZATION_DENIED' } })
  })
})

describe('store errors on the key-package fetch path keep their wire code', () => {
  function storeThatFailsOn(
    method: 'fetchKeyPackages' | 'fetchLastResortKeyPackage',
    error: Error,
  ) {
    return {
      ...createMemoryStore(),
      [method]: async () => {
        throw error
      },
    }
  }

  test('a named store error from fetchKeyPackages reaches the client coded, not bare', async () => {
    const { handlers } = setup({
      store: storeThatFailsOn(
        'fetchKeyPackages',
        new KeyPackageQuotaExceededError('store unavailable'),
      ) as never,
    })
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).rejects.toSatisfy(publicHubError({ code: 'KM07', reason: 'KEYPACKAGE_QUOTA' }))
  })

  test('a named store error from the top-up read reaches the client coded when nothing was consumed', async () => {
    const store = storeThatFailsOn(
      'fetchLastResortKeyPackage',
      new KeyPackageQuotaExceededError('store unavailable'),
    )
    const { handlers } = setup({ store: store as never })
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 5 } }),
      ),
    ).rejects.toSatisfy(publicHubError({ code: 'KM07', reason: 'KEYPACKAGE_QUOTA' }))
  })

  test('a broken slot read does not discard packages the pool already gave up', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => {
      const calls = diagnostic.mock.calls
      diagnostic.mockRestore()
      expect(calls.length).toBeGreaterThan(0)
    })
    const store = {
      ...createMemoryStore(),
      fetchLastResortKeyPackage: undefined as never,
    }
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    const { handlers } = setup({ store: store as never })
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 5 } }),
    )
    expect(result.keyPackages).toEqual(['kp-0'])
  })

  test('a named store error from the top-up read is swallowed once the pool has answered', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => {
      const calls = diagnostic.mock.calls
      diagnostic.mockRestore()
      expect(calls.length).toBeGreaterThan(0)
    })
    const store = storeThatFailsOn(
      'fetchLastResortKeyPackage',
      new KeyPackageQuotaExceededError('store unavailable'),
    )
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    const { handlers } = setup({ store: store as never })
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 5 } }),
    )
    expect(result.keyPackages).toEqual(['kp-0'])
  })

  test('an unnamed store error still passes through untouched', async () => {
    const { handlers } = setup({
      store: storeThatFailsOn('fetchKeyPackages', new Error('disk on fire')) as never,
    })
    await expect(
      (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
      ),
    ).rejects.toThrow('disk on fire')
  })

  test('a store failure on the spent-budget fallback still refuses with the quota code', async () => {
    const store = storeThatFailsOn('fetchLastResortKeyPackage', new Error('store unavailable'))
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-1' })
    const { handlers } = setup({
      store: store as never,
      keyPackageFetchLimits: { maxPerTargetConsumed: 1, maxRequests: 1000 },
    })
    await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    )
    const refusal = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }),
    ).catch((error: unknown) => error)
    expect(refusal).toSatisfy(publicHubError({ code: 'KM07', reason: 'KEYPACKAGE_FETCH_LIMIT' }))
    expect((refusal as { cause?: unknown }).cause).toBeInstanceOf(Error)
    expect(((refusal as { cause?: Error }).cause as Error).message).toBe('store unavailable')
  })
})

describe('hub/v1/keypackage/status', () => {
  test('answers for the caller, counting live packages only', async () => {
    const { store, handlers } = setup()
    const future = Math.floor(Date.now() / 1000) + 3600
    const past = Math.floor(Date.now() / 1000) - 60
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-live', notAfter: future })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-dead', notAfter: past })
    await store.storeKeyPackage({
      ownerDID: 'did:key:someone-else',
      keyPackage: 'kp-other',
      notAfter: future,
    })

    const result = await (handlers['hub/v1/keypackage/status'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/status', param: {}, did: TARGET }),
    )

    expect(result.count).toBe(1)
    expect(result.lastResort).toBeNull()
  })

  test("reports the digest of the caller's own last-resort package", async () => {
    const { store, handlers } = setup()
    await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-last-resort' })

    const result = await (handlers['hub/v1/keypackage/status'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/status', param: {}, did: TARGET }),
    )

    expect(result.lastResort).toBe(keyPackageDigest('kp-last-resort'))
  })

  test('consults the authorize hook and can be refused', async () => {
    const { handlers } = setup({ authorize: (req) => req.action !== 'keypackage/status' })
    await expect(
      (handlers['hub/v1/keypackage/status'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/status', param: {}, did: TARGET }),
      ),
    ).rejects.toMatchObject({ code: 'KM04', data: { reason: 'AUTHORIZATION_DENIED' } })
  })

  test('a did in the param is ignored: the answer is always about the authenticated caller', async () => {
    const { store, handlers } = setup()
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-target' })
    await store.storeKeyPackage({ ownerDID: REQUESTER, keyPackage: 'kp-requester' })
    await store.storeKeyPackage({ ownerDID: REQUESTER, keyPackage: 'kp-requester-2' })

    const result = await (handlers['hub/v1/keypackage/status'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/status', param: { did: TARGET } }),
    )

    expect(result.count).toBe(2)
  })
})

describe('hub/v1/keypackage/upload notAfter', () => {
  test('carries the batch expiry into the store', async () => {
    const { store, handlers } = setup()
    const past = Math.floor(Date.now() / 1000) - 60
    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({
        prc: 'hub/v1/keypackage/upload',
        param: { keyPackages: ['kp-a'], notAfter: past },
        did: TARGET,
      }),
    )

    expect(await store.countKeyPackages({ ownerDID: TARGET })).toBe(0)
  })

  test('rejects an expiry on a last-resort upload', async () => {
    const { handlers } = setup()
    await expect(
      (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({
          prc: 'hub/v1/keypackage/upload',
          param: { keyPackages: ['kp'], lastResort: true, notAfter: 1 },
          did: TARGET,
        }),
      ),
    ).rejects.toThrow(/last-resort upload carries no expiry/)
  })
})

describe('a store failure during unsubscribe crosses the wire coded', () => {
  function unsubscribeFails(error: Error): HubStore {
    const store = createMemoryStore()
    return new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'unsubscribe') {
          return () => Promise.reject(error)
        }
        return Reflect.get(target, property, receiver)
      },
    })
  }

  test('a named store error carries its hub error code', async () => {
    const store = unsubscribeFails(new NotSubscribedError('not a subscriber of topic-1'))
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      store,
      registry: new HubClientRegistry(),
    })

    await expect(
      (handlers['hub/v1/unsubscribe'] as any)(
        reqCtx({ prc: 'hub/v1/unsubscribe', param: { topicID: 'topic-1' } }),
      ),
    ).rejects.toSatisfy(publicHubError({ code: 'KM02', reason: 'NOT_SUBSCRIBED' }))
  })

  test('anything else passes through untouched', async () => {
    const boom = new Error('subscription table is gone')
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      store: unsubscribeFails(boom),
      registry: new HubClientRegistry(),
    })

    await expect(
      (handlers['hub/v1/unsubscribe'] as any)(
        reqCtx({ prc: 'hub/v1/unsubscribe', param: { topicID: 'topic-1' } }),
      ),
    ).rejects.toBe(boom)
  })
})

describe('shared key package limits', () => {
  test.each([
    { maxRequests: 1, maxPerTargetConsumed: 100, secondDID: REQUESTER },
    { maxRequests: 100, maxPerTargetConsumed: 1, secondDID: 'did:key:other' },
  ])(
    'key package limits hold across handlers sharing a store: %o',
    async ({ secondDID, ...keyPackageFetchLimits }) => {
      const store = createMemoryStore()
      const first = setup({ store, keyPackageFetchLimits }).handlers
      const second = setup({ store, keyPackageFetchLimits }).handlers
      await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-0' })
      await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'kp-1' })
      await (
        first['hub/v1/keypackage/fetch'] as RequestHandler<HubProtocol, 'hub/v1/keypackage/fetch'>
      )(reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } }))
      await expect(
        (
          second['hub/v1/keypackage/fetch'] as RequestHandler<
            HubProtocol,
            'hub/v1/keypackage/fetch'
          >
        )(
          reqCtx({
            prc: 'hub/v1/keypackage/fetch',
            param: { did: TARGET, count: 1 },
            did: secondDID,
          }),
        ),
      ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'KEYPACKAGE_FETCH_LIMIT' } })
      expect(await store.countKeyPackages({ ownerDID: TARGET })).toBe(1)
    },
  )

  test('a zero target budget always serves the last-resort package', async () => {
    const { store, handlers } = setup({ keyPackageFetchLimits: { maxPerTargetConsumed: 0 } })
    await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'ordinary' })
    await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'last-resort' })
    for (let i = 0; i < 2; i++) {
      await expect(
        (
          handlers['hub/v1/keypackage/fetch'] as RequestHandler<
            HubProtocol,
            'hub/v1/keypackage/fetch'
          >
        )(reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } })),
      ).resolves.toEqual({ keyPackages: ['last-resort'] })
      expect(await store.countKeyPackages({ ownerDID: TARGET })).toBe(1)
    }
  })

  test.each([
    { windowMs: 3_600_001 },
    { windowMs: 0 },
    { maxRequests: 1.5 },
    { maxRequests: -1 },
    { maxPerTargetConsumed: Number.POSITIVE_INFINITY },
    { maxCount: 0 },
  ])('invalid key package limits fail when handlers are created: %o', (keyPackageFetchLimits) => {
    expect(() => setup({ keyPackageFetchLimits })).toThrow(TypeError)
    expect(() => setup({ keyPackageFetchLimits })).toThrow(Object.keys(keyPackageFetchLimits)[0])
  })
})
