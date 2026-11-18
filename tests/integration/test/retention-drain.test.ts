import type * as Mlsrpc from '@kumiai/mls-rpc'
import { createGroupCrypto } from '@kumiai/mls-rpc'
import { durableClockOf, encodeAppAAD, protocolTopic, RETAINED_EPOCHS_DEFAULT } from '@kumiai/rpc'
import { expect, onTestFinished, test, vi } from 'vitest'

// Built imports share the fixture factories' module instances; registry hooks have no testing export.
import { encodeEventFrame } from '../../../packages/broadcast/lib/index.js'
import { registryRetirement } from '../../../packages/mls-rpc/lib/registry/retirement.js'
import { registrySourceExecutor } from '../../../packages/mls-rpc/lib/registry/source-executor.js'
import { startHttpHub } from './fixtures/http-hub.js'
import { createHttpMember, type HttpMember } from './fixtures/http-member.js'

vi.mock('@kumiai/mls-rpc', async (original) => {
  const module = await original<typeof Mlsrpc>()
  return { ...module, createGroupCrypto: vi.fn(module.createGroupCrypto) }
})

const groupID = 'http-retention-drain'
const timeout = 30_000
const testTimeout = 180_000

async function setup(allowFetch?: (did: string, topicID: string) => boolean) {
  const hub = await startHttpHub()
  if (allowFetch !== undefined) {
    const connect = hub.connect.bind(hub)
    vi.spyOn(hub, 'connect').mockImplementation((identity, options) => {
      const connection = connect(identity, options)
      const fetch = connection.fetchTopic.bind(connection)
      vi.spyOn(connection, 'fetchTopic').mockImplementation((request) => {
        if (!allowFetch(identity.id, request.topicID))
          return Promise.reject(new Error('HTTP app fetch paused'))
        return fetch(request)
      })
      return connection
    })
  }
  const members: Array<HttpMember> = []
  onTestFinished(async () => {
    await Promise.all(members.map((member) => member.dispose()))
    await hub.dispose()
    vi.restoreAllMocks()
  })
  async function member(name: string, previous?: HttpMember) {
    const next = await createHttpMember({
      hub,
      name,
      identity: previous?.identity,
      rows: previous?.rows(),
    })
    members.push(next)
    return next
  }
  const alice = await member('alice')
  const bob = await member('bob')
  await alice.createGroup(groupID)
  await alice.invite(groupID, bob)
  await bob.acceptWelcomes()
  const owner = await bob.start(groupID)
  const peer = owner.peer()
  if (peer === null) throw new Error('Missing source peer')
  await peer.replay()
  const epoch = (await bob.registry.access(groupID)).epoch()
  return { hub, alice, bob, owner, peer, epoch, member }
}

async function backlog(s: Awaited<ReturnType<typeof setup>>) {
  await s.bob.dispose()
  const ids: Array<string> = []
  for (let index = 0; index < RETAINED_EPOCHS_DEFAULT + 3; index++) {
    const id = `retained-${index}`
    ids.push(id)
    await s.alice.send(groupID, id, id)
    await vi.waitFor(async () => expect(await s.alice.outboxEntries(groupID)).toEqual([]), {
      timeout,
    })
    await s.alice.rotate(groupID)
  }
  return ids
}

test('returning HTTP member R+3 commits behind receives every retained frame', {
  timeout: testTimeout,
}, async () => {
  let blocked: { did: string; topicID: string } | undefined
  let paused = true
  const s = await setup(
    (did, topicID) => !paused || blocked?.did !== did || blocked.topicID !== topicID,
  )
  const ids = await backlog(s)
  const topicID = (await s.alice.outboxEvents(groupID)).find(
    (event) => event.kind === 'published',
  )?.topicID
  if (topicID === undefined) throw new Error('Missing retained app topic')
  blocked = { did: s.bob.identity.id, topicID }
  const bob = await s.member('bob', s.bob)
  const owner = await bob.start(groupID)
  await vi.waitFor(
    async () => {
      expect(owner.appDrain()).toMatchObject({ path: 'received' })
      expect((await bob.registry.access(groupID)).epoch()).toBe(s.epoch + RETAINED_EPOCHS_DEFAULT)
    },
    { timeout },
  )
  expect(bob.received(groupID)).toEqual([])
  paused = false
  const peer = owner.peer()
  if (peer === null) throw new Error('Missing returning receiver')
  await peer.retryAppDelivery()
  await vi.waitFor(
    async () => {
      expect((await bob.registry.access(groupID)).epoch()).toBe(s.epoch + ids.length)
      expect(bob.received(groupID).map(({ id }) => id)).toEqual(ids)
    },
    { timeout },
  )
})

test('HTTP app-fetch pause holds eviction visibly, then resumes delivery without a push', {
  timeout: testTimeout,
}, async () => {
  const s = await setup()
  const ids = await backlog(s)
  // Rotations preserve the segment anchor; the publication event supplies the persisted topic.
  const topicID = (await s.alice.outboxEvents(groupID)).find(
    (event) => event.kind === 'published',
  )?.topicID
  if (topicID === undefined) throw new Error('Missing retained app topic')
  const connect = s.hub.connect.bind(s.hub)
  let latestConnection: ReturnType<typeof connect> | undefined
  let allowedConnection: ReturnType<typeof connect> | undefined
  let firstPagePosition: string | undefined
  let firstPageOnly = true
  vi.spyOn(s.hub, 'connect').mockImplementation((identity, options) => {
    const connection = connect(identity, options)
    if (identity.id === s.bob.identity.id) {
      latestConnection = connection
      const fetch = connection.fetchTopic.bind(connection)
      vi.spyOn(connection, 'fetchTopic').mockImplementation((request) => {
        if (request.topicID === topicID) {
          // Drain staging and the ordinary delivery walk may both need this prefix.
          // Bound the permitted page, rather than spending a shared request counter.
          if (connection !== allowedConnection || (firstPageOnly && request.after != null))
            return Promise.reject(new Error('HTTP app fetch paused'))
          return fetch({ ...request, limit: 1 }).then((page) => {
            firstPagePosition ??= page.messages[0]?.sequenceID
            return page
          })
        }
        return fetch(request)
      })
    }
    return connection
  })
  let bob = await s.member('bob', s.bob)
  let owner = await bob.start(groupID)
  await vi.waitFor(
    () => {
      expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' })
      expect(owner.appDrain()?.topics).toContainEqual(
        expect.objectContaining({ topicID, reason: 'fetch-failed' }),
      )
    },
    { timeout },
  )
  expect((await bob.registry.access(groupID)).epoch()).toBe(s.epoch + RETAINED_EPOCHS_DEFAULT)
  expect(bob.received(groupID)).toEqual([])
  const heldEpoch = (await bob.registry.access(groupID)).epoch()
  const retiredConnection = latestConnection
  if (retiredConnection === undefined) throw new Error('Missing paused connection')
  await bob.dispose()
  bob = await s.member('bob', bob)
  owner = await bob.start(groupID)
  await vi.waitFor(() => expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' }), {
    timeout,
  })
  expect((await bob.registry.access(groupID)).epoch()).toBe(heldEpoch)
  allowedConnection = latestConnection
  // An obsolete instance must not gain permission when the current instance resumes.
  const retiredFetch = vi
    .spyOn(retiredConnection.client, 'fetchTopic')
    .mockRejectedValue(new Error('Retired request reached the wire'))
  await expect(
    retiredConnection.fetchTopic({ subscriberDID: bob.identity.id, topicID, limit: 1 }),
  ).rejects.toThrow('HTTP app fetch paused')
  expect(retiredFetch).not.toHaveBeenCalled()
  retiredFetch.mockRestore()
  const paging = owner.peer()
  if (paging === null) throw new Error('Missing paging peer')
  await paging.retryAppDelivery()
  await vi.waitFor(
    () => {
      expect(bob.received(groupID).map(({ id }) => id)).toEqual(ids.slice(0, 1))
      expect(owner.appDrain()?.topics).toContainEqual(
        expect.objectContaining({ topicID, reason: 'fetch-failed' }),
      )
    },
    { timeout },
  )
  if (allowedConnection === undefined || firstPagePosition === undefined)
    throw new Error('Missing first-page response')
  await expect(
    allowedConnection.fetchTopic({
      subscriberDID: bob.identity.id,
      topicID,
      after: firstPagePosition,
      limit: 1,
    }),
  ).rejects.toThrow('HTTP app fetch paused')
  // Handler observation precedes the completion write that prevents replay after reconstruction.
  const pending = (await bob.registry.access(groupID)).pending
  await vi.waitFor(async () => expect(await pending.list()).toEqual([]), { timeout })
  const deliveredBeforeRestart = bob.received(groupID).map(({ id }) => id)
  await bob.dispose()
  bob = await s.member('bob', bob)
  owner = await bob.start(groupID)
  await vi.waitFor(() => expect(owner.status()).toMatchObject({ kind: 'pending-app-drain' }), {
    timeout,
  })
  allowedConnection = latestConnection
  firstPageOnly = false
  const resumed = owner.peer()
  if (resumed === null) throw new Error('Missing resumed peer')
  await resumed.retryAppDelivery()
  await vi.waitFor(
    async () => {
      expect([...deliveredBeforeRestart, ...bob.received(groupID).map(({ id }) => id)]).toEqual(ids)
      expect((await bob.registry.access(groupID)).epoch()).toBe(s.epoch + ids.length)
      expect(owner.appDrain()).toBeNull()
    },
    { timeout },
  )
})

test('live HTTP switch retries a late push under the same identity and delivers before retirement', {
  timeout: testTimeout,
}, async () => {
  const s = await setup()
  const key = s.owner.installedKey()
  const sourceClock = Reflect.get(await s.bob.registry.access(groupID), durableClockOf)
  if (sourceClock === undefined) throw new Error('Missing source durable clock')
  const sourceCrypto = vi
    .mocked(createGroupCrypto)
    .mock.results.find(
      (result) => result.type === 'return' && result.value.durableClock === sourceClock,
    )
  if (sourceCrypto?.type !== 'return') throw new Error('Missing source crypto')
  const sender = createGroupCrypto({ access: await s.alice.registry.access(groupID) })
  const secret = await sender.exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({ secret: secret.secret, epoch: secret.epoch, protocol: 'chat' })
  const payload = await sender.wrap({
    bytes: encodeEventFrame({ prc: 'posted', data: { id: 'late-push', text: 'late source push' } }),
    aad: encodeAppAAD({ topicID, intent: 'log' }),
  })
  const wire = s.hub.connect(s.alice.identity)
  const ids: Array<string> = []
  const executor = registrySourceExecutor(s.bob.registry).executor
  const quiesce = executor.quiesce.bind(executor)
  vi.spyOn(executor, 'quiesce').mockImplementation(async (...args) => {
    ids.push(args[1])
    return quiesce(...args)
  })
  let observed = false
  const frameEpoch = sourceCrypto.value.frameEpoch
  if (frameEpoch === undefined) throw new Error('Missing frame epoch reader')
  vi.spyOn(sourceCrypto.value, 'frameEpoch').mockImplementation((bytes) => {
    if (Buffer.from(bytes).equals(payload)) observed = true
    return frameEpoch(bytes)
  })
  let pushed = false
  const detach = registryRetirement(s.bob.registry).onPrepared(key, async () => {
    if (pushed) return
    pushed = true
    await wire.publish({ topicID, senderDID: s.alice.identity.id, retain: 'log', payload })
    await vi.waitFor(() => expect(observed).toBe(true), { timeout })
    expect(s.owner.installedKey()).toEqual(key)
  })
  onTestFinished(detach)
  await s.peer.recover()
  await vi.waitFor(
    () => {
      expect(
        s.owner.installedKey().incarnation,
        JSON.stringify({ status: s.owner.status(), drain: s.owner.appDrain(), pushed, ids }),
      ).toBe(key.incarnation + 1)
      expect(s.owner.status()).toEqual({ kind: 'running' })
      expect(s.bob.received(groupID)).toContainEqual(
        expect.objectContaining({ id: 'late-push', incarnation: key.incarnation }),
      )
    },
    { timeout },
  )
  expect(pushed).toBe(true)
  expect(ids.length).toBeGreaterThan(1)
  expect(new Set(ids).size).toBe(1)
})

test('HTTP own adoptions yield before evicting an undelivered retained backlog', {
  timeout: testTimeout,
}, async () => {
  let blocked: { did: string; topicID: string } | undefined
  let paused = true
  const s = await setup(
    (did, topicID) => !paused || blocked?.did !== did || blocked.topicID !== topicID,
  )
  const cryptoPort = createGroupCrypto({ access: await s.alice.registry.access(groupID) })
  const secret = await cryptoPort.exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({ secret: secret.secret, epoch: secret.epoch, protocol: 'chat' })
  blocked = { did: s.bob.identity.id, topicID }
  const ids: Array<string> = []
  const append = async () => {
    const id = `own-backlog-${ids.length}`
    ids.push(id)
    await s.alice.send(groupID, id, id)
    await vi.waitFor(async () => expect(await s.alice.outboxEntries(groupID)).toEqual([]), {
      timeout,
    })
  }
  for (let index = 0; index < RETAINED_EPOCHS_DEFAULT; index++) {
    await append()
    await s.bob.rotate(groupID)
    await vi.waitFor(
      async () =>
        expect((await s.alice.registry.access(groupID)).epoch()).toBe(s.epoch + index + 1),
      { timeout },
    )
  }
  await append()
  const adoption = s.bob.rotate(groupID)
  void adoption.catch(() => {})
  await vi.waitFor(() => expect(s.owner.appDrain()).toMatchObject({ path: 'own' }), { timeout })
  expect((await s.bob.registry.access(groupID)).epoch()).toBe(s.epoch + RETAINED_EPOCHS_DEFAULT)
  expect(s.bob.received(groupID)).toEqual([])
  paused = false
  await s.peer.retryAppDelivery()
  await adoption
  for (let index = 0; index < 2; index++) {
    await vi.waitFor(
      async () =>
        expect((await s.alice.registry.access(groupID)).epoch()).toBe(
          (await s.bob.registry.access(groupID)).epoch(),
        ),
      { timeout },
    )
    await append()
    await s.bob.rotate(groupID)
  }
  await vi.waitFor(() => expect(s.bob.received(groupID).map(({ id }) => id)).toEqual(ids), {
    timeout,
  })
  expect((await s.bob.registry.access(groupID)).epoch()).toBe(s.epoch + RETAINED_EPOCHS_DEFAULT + 3)
})
