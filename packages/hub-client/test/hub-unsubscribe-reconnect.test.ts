import { createHash } from 'node:crypto'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { decodeMessage } from '@enkaku/transport'
import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { randomIdentity } from '@kokuin/token'
import { createHubServer } from '@kumiai/hub-http'
import {
  AuthorizationDeniedError,
  type HubProtocol,
  NotSubscribedError,
  RetentionExceededError,
} from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { getHubStore } from '@kumiai/hub-store'
import { getLogger } from '@sozai/log'
import { createRuntime as createClockRuntime, type Fetch } from '@sozai/runtime'
import { describe, expect, test, vi } from 'vitest'

import { createHubLike } from '../src/hub-like.js'
import { createRequestPacer, HUB_REQUEST_PACE } from '../src/request-pacer.js'
import { TopicSubscriptions } from '../src/topic-subscriptions.js'
import { startTestRelay } from './support/relay.js'

type Gate = { promise: Promise<void>; release: () => void }

function gate(): Gate {
  let release = () => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function setup(backoffBaseMs = 5, authorize?: AuthorizeHook) {
  const relay = await startTestRelay({ authorize })
  const identity = randomIdentity()
  const topicID = createHash('sha256').update('released-topic').digest('base64url')
  const topic = { subscriberDID: identity.id, topicID }
  const clients: Array<Client<HubProtocol>> = []
  const requests: Array<string> = []
  const subscribeRequests: Array<{ topicID?: string; retention?: number }> = []
  const logger = getLogger('unsubscribe-regression')
  const warnings = vi.spyOn(logger, 'warn')
  const removalGates = new Map<string, Gate>()
  const responseGates = new Map<string, Gate>()
  let dialGate: Gate | undefined
  let paceGate: Gate | undefined
  let dials = 0
  let pacing = 0
  let unsubscribeGate: Gate | undefined
  const transportFetch: Fetch = async (input, init) => {
    if (typeof init?.body === 'string') {
      const message = decodeMessage<{
        payload?: { prc?: string; prm?: { topicID?: string; retention?: number } }
      }>(JSON.parse(init.body))
      const procedure = message.payload?.prc
      if (procedure != null) requests.push(procedure)
      if (procedure === 'hub/v1/subscribe') subscribeRequests.push(message.payload?.prm ?? {})
      if (procedure === 'hub/v1/unsubscribe') {
        await unsubscribeGate?.promise
        const id = message.payload?.prm?.topicID
        if (id != null) {
          const held = removalGates.get(id)
          removalGates.delete(id)
          await held?.promise
        }
      }
    }
    const response = await fetch(input, init)
    if (typeof init?.body === 'string') {
      const message = decodeMessage<{ payload?: { prc?: string; prm?: { topicID?: string } } }>(
        JSON.parse(init.body),
      )
      const id = message.payload?.prm?.topicID
      if (message.payload?.prc === 'hub/v1/unsubscribe' && id != null) {
        const held = responseGates.get(id)
        responseGates.delete(id)
        await held?.promise
      }
    }
    return response
  }
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: identity.id,
    logger,
    createClient: async () => {
      dials++
      await dialGate?.promise
      const client = new Client<HubProtocol>({
        transport: new ClientTransport<HubProtocol>({ url: relay.url, fetch: transportFetch }),
        identity,
        serverID: relay.identity.id,
      })
      clients.push(client)
      return client
    },
    pacer: {
      acquire: async () => {
        pacing++
        await paceGate?.promise
      },
    },
    backoffBaseMs,
    backoffMaxMs: Math.max(20, backoffBaseMs),
    backoffJitter: 0,
  })
  await adapter.subscribe(topic)
  await adapter.fetchTopic(topic)

  return {
    adapter,
    topic,
    requests,
    subscribeRequests,
    dialCount: () => dials,
    warnings,
    store: relay.store,
    otherTopic: (name: string) => ({
      subscriberDID: identity.id,
      topicID: createHash('sha256').update(name).digest('base64url'),
    }),
    holdRemoval: (id: string) => {
      const held = gate()
      removalGates.set(id, held)
      return held
    },
    holdRemovalResponse: (id: string) => {
      const held = gate()
      responseGates.set(id, held)
      return held
    },
    createClient: (transportFetch: Fetch = fetch, clientIdentity = identity) =>
      new Client<HubProtocol>({
        transport: new ClientTransport<HubProtocol>({ url: relay.url, fetch: transportFetch }),
        identity: clientIdentity,
        serverID: relay.identity.id,
      }),
    probe: async () => {
      const client = new Client<HubProtocol>({
        transport: new ClientTransport<HubProtocol>({ url: relay.url }),
        identity,
        serverID: relay.identity.id,
      })
      try {
        return await client.request('hub/v1/topic/fetch', { param: { topicID } })
      } finally {
        await client.dispose()
      }
    },
    holdPacing: () => {
      paceGate = gate()
      return { gate: paceGate, before: pacing, count: () => pacing }
    },
    holdUnsubscribe: () => {
      unsubscribeGate = gate()
      return unsubscribeGate
    },
    reconnect: async (race?: () => void | Promise<void>) => {
      dialGate = gate()
      const before = dials
      const racing =
        race == null
          ? undefined
          : Promise.resolve(race()).then(
              () => ({ error: undefined }),
              (error: unknown) => ({ error }),
            )
      const client = clients.at(-1)
      if (client == null) throw new Error('no connected client')
      await client.dispose()
      await vi.waitFor(() => expect(dials).toBeGreaterThan(before))
      return { recover: dialGate.release, racing }
    },
    close: async () => {
      dialGate?.release()
      paceGate?.release()
      unsubscribeGate?.release()
      for (const held of removalGates.values()) held.release()
      for (const held of responseGates.values()) held.release()
      await adapter.dispose()
      await relay.close()
      warnings.mockRestore()
    },
  }
}

describe('durable hub unsubscribe across reconnect', () => {
  test('permanently rejected subscribe preserves the working options across reconnect', async () => {
    const fixture = await setup(5, () => true)
    const topic = fixture.otherTopic('rejected-retention-with-holder')
    const subscribe = fixture.store.subscribe.bind(fixture.store)
    vi.spyOn(fixture.store, 'subscribe').mockImplementation(async (params) => {
      if (params.retention === 7200) throw new RetentionExceededError('retention refused')
      return await subscribe(params)
    })
    try {
      await fixture.adapter.subscribe({ ...topic, retention: 3600 })
      await expect(fixture.adapter.subscribe({ ...topic, retention: 7200 })).rejects.toMatchObject({
        name: 'RequestError',
        code: 'KM02',
        data: { reason: 'RETENTION_EXCEEDED' },
      })
      for (let attempt = 0; attempt < 2; attempt++) {
        const outage = await fixture.reconnect()
        outage.recover()
        await fixture.adapter.fetchTopic(topic)
        expect(
          fixture.subscribeRequests.filter((request) => request.topicID === topic.topicID),
        ).toEqual([
          { topicID: topic.topicID, retention: 3600 },
          { topicID: topic.topicID, retention: 7200 },
          ...Array.from({ length: attempt + 1 }, () => ({
            topicID: topic.topicID,
            retention: 3600,
          })),
        ])
      }
    } finally {
      await fixture.close()
    }
  })

  test('permanently rejected subscribe leaves no stale options after release during the request', async () => {
    const fixture = await setup(5, () => true)
    const topic = fixture.otherTopic('rejected-retention-without-holder')
    const client = fixture.createClient()
    const subscriptions = new TopicSubscriptions({
      getConnection: () => 0,
      pacer: createRequestPacer({ ...HUB_REQUEST_PACE, monotonicNow: () => performance.now() }),
      signal: new AbortController().signal,
      getClient: () => client,
      isDisposed: () => false,
    })
    const entered = gate()
    const held = gate()
    const retentions: Array<number | undefined> = []
    const subscribe = fixture.store.subscribe.bind(fixture.store)
    vi.spyOn(fixture.store, 'subscribe').mockImplementation(async (params) => {
      retentions.push(params.retention)
      if (params.retention === 7200 && retentions.length === 1) {
        entered.release()
        await held.promise
        throw new RetentionExceededError('retention refused')
      }
      return await subscribe(params)
    })
    try {
      const pending = expect(
        subscriptions.subscribe(topic.topicID, { retention: 7200 }),
      ).rejects.toMatchObject({
        name: 'RequestError',
        code: 'KM02',
        data: { reason: 'RETENTION_EXCEEDED' },
      })
      await entered.promise
      expect(subscriptions.release(topic.topicID)).toBe(false)
      held.release()
      await pending
      subscriptions.retain(topic.topicID)
      await subscriptions.resubscribe(topic.topicID)
      expect(retentions).toEqual([7200, undefined])
      await expect(
        client.request('hub/v1/topic/fetch', { param: { topicID: topic.topicID } }),
      ).resolves.toMatchObject({ messages: [] })
    } finally {
      held.release()
      await client.dispose()
      await fixture.close()
    }
  })

  test('reconnect resubscribe preserves the original subscribe options', async () => {
    const fixture = await setup(5, () => true)
    const topic = fixture.otherTopic('retained-on-reconnect')
    try {
      await fixture.adapter.subscribe({ ...topic, retention: 3600 })
      const original = fixture.subscribeRequests.filter(
        (request) => request.topicID === topic.topicID,
      )
      expect(original).toEqual([{ topicID: topic.topicID, retention: 3600 }])
      const outage = await fixture.reconnect()
      outage.recover()
      await vi.waitFor(() => {
        expect(
          fixture.subscribeRequests.filter((request) => request.topicID === topic.topicID),
        ).toHaveLength(2)
      })
      expect(
        fixture.subscribeRequests.filter((request) => request.topicID === topic.topicID),
      ).toEqual([original[0], original[0]])
    } finally {
      await fixture.close()
    }
  })

  test('same-connection recovery resubscribe preserves subscribe options', async () => {
    const fixture = await setup(5, () => true)
    const topic = fixture.otherTopic('retained-on-recovery')
    const subscribe = fixture.store.subscribe.bind(fixture.store)
    let refused = false
    try {
      await fixture.adapter.subscribe({ ...topic, retention: 3600 })
      vi.spyOn(fixture.store, 'subscribe').mockImplementation(async (params) => {
        if (params.topicID === topic.topicID && !refused) {
          refused = true
          throw new NotSubscribedError('temporary subscription failure')
        }
        return await subscribe(params)
      })
      const outage = await fixture.reconnect()
      outage.recover()
      await vi.waitFor(() => {
        expect(
          fixture.subscribeRequests.filter((request) => request.topicID === topic.topicID),
        ).toHaveLength(3)
      })
      expect(
        fixture.subscribeRequests.filter((request) => request.topicID === topic.topicID),
      ).toEqual([
        { topicID: topic.topicID, retention: 3600 },
        { topicID: topic.topicID, retention: 3600 },
        { topicID: topic.topicID, retention: 3600 },
      ])
      expect(fixture.dialCount()).toBe(2)
    } finally {
      await fixture.close()
    }
  })

  test.each(['online', 'outage'] as const)(
    'reconnect resubscribe uses the latest options from a second %s subscriber',
    async (mode) => {
      const fixture = await setup(5, () => true)
      const topic = fixture.otherTopic('latest-retention')
      try {
        await fixture.adapter.subscribe({ ...topic, retention: 3600 })
        const outage = mode === 'outage' ? await fixture.reconnect() : undefined
        await fixture.adapter.subscribe({ ...topic, retention: 7200 })
        await fixture.adapter.unsubscribe?.(topic)
        const reconnect = outage ?? (await fixture.reconnect())
        const before = fixture.subscribeRequests.filter(
          (request) => request.topicID === topic.topicID,
        )
        reconnect.recover()
        await vi.waitFor(() => {
          expect(
            fixture.subscribeRequests.filter((request) => request.topicID === topic.topicID),
          ).toHaveLength(before.length + 1)
        })
        expect(fixture.subscribeRequests.at(-1)).toEqual({
          topicID: topic.topicID,
          retention: 7200,
        })
      } finally {
        await fixture.close()
      }
    },
  )

  test('default pacing removes 40 inherited subscriptions concurrently within real hub rate limits', async () => {
    const identity = randomIdentity()
    const serverIdentity = randomIdentity()
    const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) })
    const server = await createHubServer({
      authorize: () => true,
      db,
      identity: serverIdentity,
      path: '/relay',
      accessRules: { 'hub/*': { allow: true } },
    })
    const createClient = () =>
      new Client<HubProtocol>({
        identity,
        serverID: serverIdentity.id,
        transport: new ClientTransport<HubProtocol>({
          url: 'http://relay.invalid/relay',
          fetch: async (input, init) => server.app.fetch(new Request(input, init)),
        }),
      })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      localDID: identity.id,
      createClient: async () => createClient(),
    })
    const probe = createClient()
    const topics = Array.from({ length: 40 }, (_, index) => ({
      subscriberDID: identity.id,
      topicID: createHash('sha256').update(`inherited-batch-${index}`).digest('base64url'),
    }))
    try {
      const store = await getHubStore(db)
      for (const topic of topics) await store.subscribe(topic)
      const results = await Promise.allSettled(topics.map((topic) => adapter.unsubscribe?.(topic)))
      const memberships = await Promise.allSettled(
        topics.map(({ topicID }) => probe.request('hub/v1/topic/fetch', { param: { topicID } })),
      )
      expect.soft(results.filter((result) => result.status === 'rejected')).toEqual([])
      expect(memberships).toEqual(
        topics.map(() => ({
          status: 'rejected',
          reason: expect.objectContaining({
            code: 'KM02',
            data: { reason: 'NOT_SUBSCRIBED' },
          }),
        })),
      )
    } finally {
      await adapter.dispose()
      await probe.dispose()
      await server.close()
    }
  }, 15000)

  test('a server removal from a dead connection cannot delete recovered membership or deliveries', async () => {
    const fixture = await setup(5, () => true)
    const held = gate()
    const entered = gate()
    const completed = gate()
    const unsubscribe = fixture.store.unsubscribe.bind(fixture.store)
    vi.spyOn(fixture.store, 'unsubscribe').mockImplementationOnce(async (params) => {
      entered.release()
      await held.promise
      const removed = await unsubscribe(params)
      completed.release()
      return removed
    })
    const publisher = fixture.createClient(fetch, randomIdentity())
    try {
      const removing = Promise.resolve(fixture.adapter.unsubscribe?.(fixture.topic)).catch(
        (error: unknown) => error,
      )
      await entered.promise
      let subscribed = false
      const subscribing = Promise.resolve(fixture.adapter.subscribe(fixture.topic)).then(() => {
        subscribed = true
      })
      const outage = await fixture.reconnect()
      expect(await removing).toBeInstanceOf(Error)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect.soft(subscribed).toBe(false)
      outage.recover()
      await subscribing
      await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
      await publisher.request('hub/v1/publish', {
        param: { topicID: fixture.topic.topicID, payload: 'AQ', publishID: 'after-detected-death' },
      })
      const pending = () => fixture.store.fetch({ recipientDID: fixture.topic.subscriberDID })
      expect((await pending()).messages).toHaveLength(1)
      held.release()
      await completed.promise
      expect.soft((await pending()).messages).toHaveLength(1)
      await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
    } finally {
      held.release()
      await publisher.dispose()
      await fixture.close()
    }
  })

  test('a replacement release cannot hide an older removal and delete a new delivery', async () => {
    const fixture = await setup(5, () => true)
    const held = fixture.holdRemoval(fixture.topic.topicID)
    const publisher = fixture.createClient(fetch, randomIdentity())
    let completed = 0
    let newerReturned = false
    const unsubscribe = fixture.store.unsubscribe.bind(fixture.store)
    vi.spyOn(fixture.store, 'unsubscribe').mockImplementation(async (params) => {
      const removed = await unsubscribe(params)
      completed++
      return removed
    })
    try {
      const older = Promise.resolve(fixture.adapter.unsubscribe?.(fixture.topic))
      await vi.waitFor(() => expect(fixture.requests).toContain('hub/v1/unsubscribe'))
      const newer = Promise.resolve(fixture.adapter.unsubscribe?.(fixture.topic)).then(() => {
        newerReturned = true
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      if (!newerReturned) held.release()
      await newer
      await fixture.adapter.subscribe(fixture.topic)
      await publisher.request('hub/v1/publish', {
        param: { topicID: fixture.topic.topicID, payload: 'AQ', publishID: 'replacement-release' },
      })
      const pending = () => fixture.store.fetch({ recipientDID: fixture.topic.subscriberDID })
      expect((await pending()).messages).toHaveLength(1)
      held.release()
      await older
      expect(completed).toBeGreaterThan(0)
      expect((await pending()).messages).toHaveLength(1)
    } finally {
      held.release()
      await publisher.dispose()
      await fixture.close()
    }
  })

  test.each(['delivery', 'response'] as const)(
    'a stalled removal %s blocks only its topic until detected connection death',
    async (stage) => {
      const fixture = await setup(200, () => true)
      const held =
        stage === 'delivery'
          ? fixture.holdRemoval(fixture.topic.topicID)
          : fixture.holdRemovalResponse(fixture.topic.topicID)
      let subscribed = false
      try {
        const removing = Promise.resolve(fixture.adapter.unsubscribe?.(fixture.topic)).catch(
          (error: unknown) => error,
        )
        await vi.waitFor(() => expect(fixture.requests).toContain('hub/v1/unsubscribe'))
        const subscribing = Promise.resolve(fixture.adapter.subscribe(fixture.topic)).then(() => {
          subscribed = true
        })
        const unrelated = fixture.otherTopic('usable-during-stall')
        await fixture.adapter.subscribe(unrelated)
        await fixture.adapter.fetchTopic(unrelated)
        await new Promise((resolve) => setTimeout(resolve, 5300))
        expect.soft(fixture.dialCount()).toBe(1)
        expect.soft(subscribed).toBe(false)
        await expect(fixture.adapter.fetchTopic(unrelated)).resolves.toMatchObject({ messages: [] })
        const outage = await fixture.reconnect()
        expect(await removing).toBeInstanceOf(Error)
        outage.recover()
        await subscribing
        await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
        held.release()
        await new Promise((resolve) => setTimeout(resolve, 50))
        await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
      } finally {
        held.release()
        await fixture.close()
      }
    },
    15000,
  )

  test('an explicit unknown-generation release removes inherited membership and pending deliveries', async () => {
    const fixture = await setup(5, () => true)
    const fresh = createHubLike({
      runtime: createClockRuntime(),
      localDID: fixture.topic.subscriberDID,
      createClient: async () => fixture.createClient(),
      pacer: { acquire: async () => {} },
    })
    const unsubscribe = vi.spyOn(fixture.store, 'unsubscribe')
    const publisher = fixture.createClient(fetch, randomIdentity())
    try {
      await fixture.adapter.dispose()
      await publisher.request('hub/v1/publish', {
        param: { topicID: fixture.topic.topicID, payload: 'AQ', publishID: 'inherited-delivery' },
      })
      expect(
        (await fixture.store.fetch({ recipientDID: fixture.topic.subscriberDID })).messages,
      ).toHaveLength(1)
      await fresh.unsubscribe?.(fixture.topic)
      await expect(fixture.probe()).rejects.toBeInstanceOf(Error)
      expect(
        (await fixture.store.fetch({ recipientDID: fixture.topic.subscriberDID })).messages,
      ).toHaveLength(0)
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          expectedGeneration: expect.any(String),
        }),
      )
    } finally {
      await publisher.dispose()
      await fresh.dispose()
      await fixture.close()
    }
  })

  test('another client subscribing after an unknown-generation refresh keeps its newer membership', async () => {
    const fixture = await setup(5, () => true)
    const topic = fixture.otherTopic('unknown-refreshed')
    const held = fixture.holdRemoval(topic.topicID)
    const other = fixture.createClient()
    const publisher = fixture.createClient(fetch, randomIdentity())
    const probe = fixture.createClient()
    const subscribe = vi.spyOn(fixture.store, 'subscribe')
    try {
      await other.request('hub/v1/subscribe', { param: { topicID: topic.topicID } })
      await other.dispose()
      const removing = fixture.adapter.unsubscribe?.(topic)
      await vi.waitFor(() => expect(fixture.requests).toContain('hub/v1/unsubscribe'))
      expect(
        subscribe.mock.calls.filter(([params]) => params.topicID === topic.topicID),
      ).toHaveLength(2)
      const newer = fixture.createClient()
      try {
        await newer.request('hub/v1/subscribe', { param: { topicID: topic.topicID } })
        await publisher.request('hub/v1/publish', {
          param: { topicID: topic.topicID, payload: 'AQ', publishID: 'newer-than-refresh' },
        })
        held.release()
        await removing
        await expect(
          probe.request('hub/v1/topic/fetch', { param: { topicID: topic.topicID } }),
        ).resolves.toMatchObject({ messages: [] })
        expect(
          (await fixture.store.fetch({ recipientDID: topic.subscriberDID })).messages,
        ).toHaveLength(1)
      } finally {
        await newer.dispose()
      }
    } finally {
      held.release()
      await other.dispose()
      await probe.dispose()
      await publisher.dispose()
      await fixture.close()
    }
  })

  test.each(['online', 'outage-deferred'] as const)(
    'a failed %s unknown-generation fenced removal retains its refresh generation for recovery',
    async (mode) => {
      const fixture = await setup(5, () => true)
      const topic = fixture.otherTopic('unknown-failed-removal')
      const external = fixture.createClient()
      const subscribe = vi.spyOn(fixture.store, 'subscribe')
      const unsubscribe = fixture.store.unsubscribe.bind(fixture.store)
      const fences: Array<string | undefined> = []
      vi.spyOn(fixture.store, 'unsubscribe').mockImplementation(async (params) => {
        fences.push(params.expectedGeneration)
        if (fences.length === 1) throw new AuthorizationDeniedError('refresh cleanup refused')
        return await unsubscribe(params)
      })
      try {
        await external.request('hub/v1/subscribe', { param: { topicID: topic.topicID } })
        if (mode === 'online') {
          await expect(fixture.adapter.unsubscribe?.(topic)).rejects.toMatchObject({
            name: 'RequestError',
            code: 'KM04',
            data: { reason: 'AUTHORIZATION_DENIED' },
          })
        } else {
          const outage = await fixture.reconnect()
          await fixture.adapter.unsubscribe?.(topic)
          expect(fences).toHaveLength(0)
          outage.recover()
          await vi.waitFor(() =>
            expect(fixture.warnings).toHaveBeenCalledWith(
              'hub-like deferred unsubscribe failed',
              expect.objectContaining({
                topicID: topic.topicID,
                error: expect.objectContaining({
                  name: 'RequestError',
                  code: 'KM04',
                  data: { reason: 'AUTHORIZATION_DENIED' },
                }),
              }),
            ),
          )
        }
        expect(fences).toEqual([expect.any(String)])
        await expect(
          external.request('hub/v1/topic/fetch', { param: { topicID: topic.topicID } }),
        ).resolves.toMatchObject({ messages: [] })
        const next = await fixture.reconnect()
        next.recover()
        await vi.waitFor(async () => {
          await expect(
            external.request('hub/v1/topic/fetch', { param: { topicID: topic.topicID } }),
          ).rejects.toBeInstanceOf(Error)
        })
        expect(fences).toEqual([fences[0], fences[0]])
        expect(
          subscribe.mock.calls.filter(([params]) => params.topicID === topic.topicID),
        ).toHaveLength(2)
      } finally {
        await external.dispose()
        await fixture.close()
      }
    },
  )

  test('a subscribe queued before an unknown-generation release gets its turn cancels cleanup', async () => {
    const fixture = await setup(5, () => true)
    const topic = fixture.otherTopic('unknown-cancelled-before-turn')
    const pacing = fixture.holdPacing()
    const subscribe = vi.spyOn(fixture.store, 'subscribe')
    const unsubscribe = vi.spyOn(fixture.store, 'unsubscribe')
    const probe = fixture.createClient()
    try {
      const removing = fixture.adapter.unsubscribe?.(topic)
      await vi.waitFor(() => expect(pacing.count()).toBeGreaterThan(pacing.before))
      const subscribing = fixture.adapter.subscribe(topic)
      pacing.gate.release()
      await removing
      await subscribing
      await expect(
        probe.request('hub/v1/topic/fetch', { param: { topicID: topic.topicID } }),
      ).resolves.toMatchObject({ messages: [] })
      expect(
        subscribe.mock.calls.filter(([params]) => params.topicID === topic.topicID),
      ).toHaveLength(1)
      expect(unsubscribe).not.toHaveBeenCalled()
    } finally {
      pacing.gate.release()
      await probe.dispose()
      await fixture.close()
    }
  })

  test('release during an in-flight recovery subscribe removes its accepted generation', async () => {
    const fixture = await setup(5, () => true)
    const entered = gate()
    const held = gate()
    const subscribe = fixture.store.subscribe.bind(fixture.store)
    vi.spyOn(fixture.store, 'subscribe').mockImplementationOnce(async (params) => {
      entered.release()
      await held.promise
      return await subscribe(params)
    })
    try {
      const outage = await fixture.reconnect()
      outage.recover()
      await entered.promise
      await fixture.adapter.unsubscribe?.(fixture.topic)
      held.release()
      await vi.waitFor(async () => {
        await expect(fixture.probe()).rejects.toBeInstanceOf(Error)
      })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toHaveLength(1)
    } finally {
      held.release()
      await fixture.close()
    }
  })

  test('re-subscribe after an outage release cannot lose deliveries to an already claimed removal', async () => {
    const fixture = await setup(5, () => true)
    const publisher = fixture.createClient(fetch, randomIdentity())
    const held = fixture.holdRemoval(fixture.topic.topicID)
    const unsubscribe = fixture.store.unsubscribe.bind(fixture.store)
    let completed = false
    let subscribed = false
    vi.spyOn(fixture.store, 'unsubscribe').mockImplementation(async (params) => {
      const removed = await unsubscribe(params)
      completed = true
      return removed
    })
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      outage.recover()
      await vi.waitFor(() => expect(fixture.requests).toContain('hub/v1/unsubscribe'))
      const subscribing = Promise.resolve(fixture.adapter.subscribe(fixture.topic)).then(() => {
        subscribed = true
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      if (!subscribed) held.release()
      await subscribing
      await publisher.request('hub/v1/publish', {
        param: { topicID: fixture.topic.topicID, payload: 'AQ', publishID: 'after-outage-release' },
      })
      const pending = () => fixture.store.fetch({ recipientDID: fixture.topic.subscriberDID })
      expect((await pending()).messages).toHaveLength(1)
      held.release()
      await vi.waitFor(() => expect(completed).toBe(true))
      expect((await pending()).messages).toHaveLength(1)
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toHaveLength(1)
    } finally {
      held.release()
      await publisher.dispose()
      await fixture.close()
    }
  })

  test('recovery subscribes a topic skipped before pacing then re-declared in the first batch', async () => {
    const fixture = await setup(5, () => true)
    const topic = fixture.otherTopic('released-and-redeclared')
    const held = gate()
    const subscribe = fixture.store.subscribe.bind(fixture.store)
    let entered = false
    let topicSubscribes = 0
    vi.spyOn(fixture.store, 'subscribe').mockImplementation(async (params) => {
      if (params.topicID === fixture.topic.topicID) {
        entered = true
        await held.promise
      }
      if (params.topicID === topic.topicID) topicSubscribes++
      return await subscribe(params)
    })
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.subscribe(topic)
      const pacing = fixture.holdPacing()
      outage.recover()
      await vi.waitFor(() => expect(pacing.count()).toBeGreaterThanOrEqual(pacing.before + 2))
      await fixture.adapter.unsubscribe?.(topic)
      pacing.gate.release()
      await vi.waitFor(() => expect(entered).toBe(true))
      await fixture.adapter.subscribe(topic)
      held.release()
      await expect(fixture.adapter.fetchTopic(topic)).resolves.toMatchObject({ messages: [] })
      expect(topicSubscribes).toBe(1)
    } finally {
      held.release()
      await fixture.close()
    }
  })

  test('last holder released during reconnect is eventually removed after recovery', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      outage.recover()
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(fixture.topic)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
    } finally {
      await fixture.close()
    }
  })

  test('re-subscribe during the outage cancels the pending removal', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      await fixture.adapter.subscribe(fixture.topic)
      outage.recover()
      await expect(fixture.adapter.fetchTopic(fixture.topic)).resolves.toMatchObject({
        messages: [],
      })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toEqual([])
      await fixture.adapter.unsubscribe?.(fixture.topic)
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(fixture.topic)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
    } finally {
      await fixture.close()
    }
  })

  test('unsubscribe racing transport disposal retains the failed removal', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect(() => fixture.adapter.unsubscribe?.(fixture.topic))
      outage.recover()
      expect((await outage.racing)?.error).toBeInstanceOf(Error)
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(fixture.topic)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
    } finally {
      await fixture.close()
    }
  })

  test('unsubscribe awaiting first-open readiness survives a reconnect starting during that open', async () => {
    const fixture = await setup(5, () => true)
    const firstDial = gate()
    const nextDial = gate()
    let client: Client<HubProtocol> | undefined
    let dials = 0
    let disconnected = false
    let firstConnected = true
    const fresh = createHubLike({
      runtime: createClockRuntime(),
      localDID: fixture.topic.subscriberDID,
      createClient: async () => {
        dials++
        await (dials === 1 ? firstDial.promise : nextDial.promise)
        client = fixture.createClient()
        return client
      },
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    fresh.events?.on('status', async (event) => {
      if (event.type === 'disconnected') disconnected = true
      if (event.type === 'connected' && firstConnected) {
        firstConnected = false
        await client?.dispose()
        await vi.waitFor(() => expect(disconnected).toBe(true))
      }
    })
    try {
      await fixture.adapter.dispose()
      fresh.receive({ subscriberDID: fixture.topic.subscriberDID })
      const removing = fresh.unsubscribe?.(fixture.topic)
      const observed = Promise.resolve(removing).then(
        () => ({ error: undefined }),
        (error: unknown) => ({ error }),
      )
      firstDial.release()
      await vi.waitFor(() => expect(dials).toBe(2))
      nextDial.release()
      expect((await observed).error).toBeUndefined()
      await expect(fixture.probe()).rejects.toBeInstanceOf(Error)
    } finally {
      firstDial.release()
      nextDial.release()
      await fresh.dispose()
      await fixture.close()
    }
  })

  test('a new holder cancels a removal already waiting for a pacing token', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      const pacing = fixture.holdPacing()
      outage.recover()
      await vi.waitFor(() => expect(pacing.count()).toBeGreaterThan(pacing.before))
      const subscribing = fixture.adapter.subscribe(fixture.topic)
      pacing.gate.release()
      await subscribing
      await expect(fixture.adapter.fetchTopic(fixture.topic)).resolves.toMatchObject({
        messages: [],
      })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toEqual([])
    } finally {
      await fixture.close()
    }
  })

  test('only the final holder released during an outage removes the durable subscription', async () => {
    const fixture = await setup(5, () => true)
    try {
      await fixture.adapter.subscribe(fixture.topic)
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      outage.recover()
      await expect(fixture.adapter.fetchTopic(fixture.topic)).resolves.toMatchObject({
        messages: [],
      })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toEqual([])
      const finalOutage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      await fixture.adapter.unsubscribe?.(fixture.topic)
      finalOutage.recover()
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(fixture.topic)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toHaveLength(1)
    } finally {
      await fixture.close()
    }
  })

  test('release while recovery subscribe waits for pacing cannot resurrect the topic', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect()
      const pacing = fixture.holdPacing()
      outage.recover()
      await vi.waitFor(() => expect(pacing.count()).toBeGreaterThan(pacing.before))
      await fixture.adapter.unsubscribe?.(fixture.topic)
      pacing.gate.release()
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(fixture.topic)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
    } finally {
      await fixture.close()
    }
  })

  test('a removal paced across recovery rejects while fresh cleanup is attempted once after refusal', async () => {
    const fixture = await setup(5, () => true)
    const held = fixture.holdPacing()
    let attempts = 0
    vi.spyOn(fixture.store, 'unsubscribe').mockImplementation(async () => {
      attempts++
      throw new AuthorizationDeniedError('cleanup refused')
    })
    try {
      const removing = Promise.resolve(fixture.adapter.unsubscribe?.(fixture.topic)).catch(
        (error: unknown) => error,
      )
      await vi.waitFor(() => expect(held.count()).toBeGreaterThan(held.before))
      const outage = await fixture.reconnect()
      let connected = false
      fixture.adapter.events?.on('status', (event) => {
        if (event.type === 'connected') connected = true
      })
      outage.recover()
      await vi.waitFor(() => expect(connected).toBe(true))
      held.gate.release()
      expect(await removing).toMatchObject({
        reason: 'HUB_CONNECTION_REPLACED',
        message: 'hub-like connection replaced during subscribe',
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(attempts).toBe(1)
      const next = await fixture.reconnect()
      next.recover()
      await fixture.adapter.fetchTopic(fixture.topic)
      await vi.waitFor(() => expect(attempts).toBe(2))
    } finally {
      held.gate.release()
      await fixture.close()
    }
  })

  test('failed recovery removal is retained for the next connection', async () => {
    const fixture = await setup(5, () => true)
    const unsubscribe = fixture.store.unsubscribe.bind(fixture.store)
    let attempts = 0
    vi.spyOn(fixture.store, 'unsubscribe').mockImplementation(async (params) => {
      if (attempts++ === 0) throw new AuthorizationDeniedError('try later')
      return await unsubscribe(params)
    })
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      outage.recover()
      await vi.waitFor(() => expect(attempts).toBe(1))
      await expect(fixture.adapter.fetchTopic(fixture.topic)).resolves.toMatchObject({
        messages: [],
      })
      const next = await fixture.reconnect()
      next.recover()
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(fixture.topic)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
      expect(attempts).toBe(2)
    } finally {
      await fixture.close()
    }
  })

  test('a connected listener releasing a topic is included in recovery cleanup', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect()
      fixture.adapter.events?.on('status', async (event) => {
        if (event.type === 'connected') await fixture.adapter.unsubscribe?.(fixture.topic)
      })
      outage.recover()
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(fixture.topic)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
    } finally {
      await fixture.close()
    }
  })

  test('a holder acquired after a recovery removal was sent is restored', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      const removing = fixture.holdUnsubscribe()
      outage.recover()
      await vi.waitFor(() => expect(fixture.requests).toContain('hub/v1/unsubscribe'))
      const subscribing = fixture.adapter.subscribe(fixture.topic)
      removing.release()
      await subscribing
      await expect(fixture.adapter.fetchTopic(fixture.topic)).resolves.toMatchObject({
        messages: [],
      })
    } finally {
      await fixture.close()
    }
  })

  test('persistent removal rejection leaves unrelated traffic usable and retries on the next recovery', async () => {
    const fixture = await setup(5, () => true)
    const unsubscribe = fixture.store.unsubscribe.bind(fixture.store)
    let refused = 0
    vi.spyOn(fixture.store, 'unsubscribe').mockImplementation(async (params) => {
      if (params.topicID === fixture.topic.topicID) {
        refused++
        throw new AuthorizationDeniedError('cleanup refused')
      }
      return await unsubscribe(params)
    })
    try {
      const other = fixture.otherTopic('unrelated')
      const removed = fixture.otherTopic('also-removed')
      await fixture.adapter.subscribe(other)
      await fixture.adapter.subscribe(removed)
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      await fixture.adapter.unsubscribe?.(removed)
      outage.recover()
      let usable = false
      const fetching = fixture.adapter.fetchTopic(other).then(
        () => {
          usable = true
        },
        () => {},
      )
      await vi.waitFor(() => expect(usable).toBe(true))
      await fetching
      await fixture.adapter.publish({
        senderDID: other.subscriberDID,
        topicID: other.topicID,
        payload: new Uint8Array([1]),
      })
      const fresh = fixture.otherTopic('fresh-online')
      await fixture.adapter.subscribe(fresh)
      await expect(fixture.adapter.fetchTopic(fresh)).resolves.toMatchObject({ messages: [] })
      await vi.waitFor(() => expect(refused).toBe(1))
      await vi.waitFor(async () => {
        await expect(fixture.adapter.fetchTopic(removed)).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM02',
          data: { reason: 'NOT_SUBSCRIBED' },
        })
      })
      expect(fixture.warnings).toHaveBeenCalledWith(
        'hub-like deferred unsubscribe failed',
        expect.objectContaining({
          topicID: fixture.topic.topicID,
          error: expect.objectContaining({
            name: 'RequestError',
            code: 'KM04',
            data: { reason: 'AUTHORIZATION_DENIED' },
          }),
        }),
      )
      const next = await fixture.reconnect()
      next.recover()
      await fixture.adapter.fetchTopic(other)
      await vi.waitFor(() => expect(refused).toBe(2))
    } finally {
      await fixture.close()
    }
  }, 10000)

  test('re-subscribe and a new declaration during another recovery removal reach the hub', async () => {
    const fixture = await setup(5, () => true)
    const other = fixture.otherTopic('blocked-removal')
    const fresh = fixture.otherTopic('new-during-cleanup')
    try {
      await fixture.adapter.subscribe(other)
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      await fixture.adapter.unsubscribe?.(other)
      const held = fixture.holdRemoval(other.topicID)
      outage.recover()
      await vi.waitFor(async () => {
        await expect(fixture.probe()).rejects.toBeInstanceOf(Error)
      })
      await vi.waitFor(() =>
        expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toHaveLength(
          2,
        ),
      )
      await fixture.adapter.subscribe(fixture.topic)
      await fixture.adapter.subscribe(fresh)
      held.release()
      await expect(fixture.adapter.fetchTopic(fixture.topic)).resolves.toMatchObject({
        messages: [],
      })
      await expect(fixture.adapter.fetchTopic(fresh)).resolves.toMatchObject({ messages: [] })
    } finally {
      await fixture.close()
    }
  })

  test('a declaration during recovery is accepted before recovery reports connected', async () => {
    const fixture = await setup(5, () => true)
    const first = gate()
    const late = gate()
    const fresh = fixture.otherTopic('declared-during-recovery-subscribe')
    const subscribe = fixture.store.subscribe.bind(fixture.store)
    let firstEntered = false
    let lateEntered = false
    let connected = false
    vi.spyOn(fixture.store, 'subscribe').mockImplementation(async (params) => {
      if (params.topicID === fixture.topic.topicID) {
        firstEntered = true
        await first.promise
      } else if (params.topicID === fresh.topicID) {
        lateEntered = true
        await late.promise
      }
      return await subscribe(params)
    })
    try {
      const outage = await fixture.reconnect()
      fixture.adapter.events?.on('status', (event) => {
        if (event.type === 'connected') connected = true
      })
      outage.recover()
      await vi.waitFor(() => expect(firstEntered).toBe(true))
      await fixture.adapter.subscribe(fresh)
      first.release()
      await vi.waitFor(() => expect(lateEntered).toBe(true))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(connected).toBe(false)
      late.release()
      await expect(fixture.adapter.fetchTopic(fresh)).resolves.toMatchObject({ messages: [] })
      expect(connected).toBe(true)
    } finally {
      first.release()
      late.release()
      await fixture.close()
    }
  })

  test('an older removal response cannot consume a newer release', async () => {
    const fixture = await setup(5, () => true)
    const held = fixture.holdRemovalResponse(fixture.topic.topicID)
    try {
      const older = fixture.adapter.unsubscribe?.(fixture.topic)
      await vi.waitFor(async () => {
        await expect(fixture.probe()).rejects.toBeInstanceOf(Error)
      })
      const external = fixture.createClient()
      try {
        await external.request('hub/v1/subscribe', { param: { topicID: fixture.topic.topicID } })
      } finally {
        await external.dispose()
      }
      const pacing = fixture.holdPacing()
      const newer = fixture.adapter.unsubscribe?.(fixture.topic)
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(pacing.count()).toBe(pacing.before)
      held.release()
      await older
      await vi.waitFor(() => expect(pacing.count()).toBeGreaterThan(pacing.before))
      pacing.gate.release()
      await newer
      await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toHaveLength(2)
    } finally {
      held.release()
      await fixture.close()
    }
  })

  test('online unsubscribe awaits the hub and preserves a real wire refusal', async () => {
    const fixture = await setup(5, () => true)
    const held = fixture.holdUnsubscribe()
    vi.spyOn(fixture.store, 'unsubscribe').mockRejectedValue(
      new AuthorizationDeniedError('cleanup refused'),
    )
    try {
      let settled = false
      const removing = Promise.resolve(fixture.adapter.unsubscribe?.(fixture.topic))
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true
        })
      await vi.waitFor(() => expect(fixture.requests).toContain('hub/v1/unsubscribe'))
      expect(settled).toBe(false)
      held.release()
      expect(await removing).toMatchObject({
        name: 'RequestError',
        code: 'KM04',
        data: { reason: 'AUTHORIZATION_DENIED' },
      })
      await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
    } finally {
      await fixture.close()
    }
  })

  test('disposal abandons pending cleanup without deleting durable subscriptions', async () => {
    const fixture = await setup(5, () => true)
    try {
      const outage = await fixture.reconnect()
      await fixture.adapter.unsubscribe?.(fixture.topic)
      const disposing = fixture.adapter.dispose()
      outage.recover()
      await disposing
      await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toHaveLength(0)
    } finally {
      await fixture.close()
    }
  })

  test('adapter disposal preserves the durable subscription for a subsequent connection', async () => {
    const fixture = await setup(5, () => true)
    try {
      await fixture.adapter.dispose()
      await expect(fixture.probe()).resolves.toMatchObject({ messages: [] })
      expect(fixture.requests.filter((request) => request === 'hub/v1/unsubscribe')).toEqual([])
    } finally {
      await fixture.close()
    }
  })
})
