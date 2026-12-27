import {
  createDevice,
  createHubRegistry,
  type DeviceHooks,
  type DeviceStorage,
} from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { createHubLike } from '@kumiai/hub-client'
import * as mls from '@kumiai/mls'
import { signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import {
  decodeHandshakeFrame,
  decodeRecoveryReply,
  decodeRecoveryRequest,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
})
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const protocols = {
  app: {
    ping: { type: 'event' as const, retain: 'log' as const },
    live: { type: 'event' as const, retain: 'ephemeral' as const },
  },
}

async function fixture(anchored: boolean) {
  const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
  const aliceIdentity = await deviceIdentity()
  const bobIdentity = await deviceIdentity()
  const world = createMemoryDeviceWorld()
  const storage = await world.open()
  const received = vi.fn(async () => {})
  const common = {
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols,
    handlers: () => ({ app: { ping: received, live: received } }),
    createHubTransport: () => wire.openTransport(),
    controllerSigner: {
      controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
      signController: async () => null,
    },
  }
  const aliceStorage = await createMemoryDeviceWorld().open()
  const alice = await createDevice({
    ...common,
    identity: aliceIdentity,
    storage: aliceStorage,
    hubs: createHubRegistry({
      create: (params) => createHubLike({ ...params, pacer: { acquire: async () => {} } }),
    }),
  })
  cleanup.push(() => alice.dispose())
  const open = async (
    options: {
      storage?: DeviceStorage<MemoryScope>
      hooks?: DeviceHooks<MemoryScope>
      block?: () => boolean
    } = {},
  ) => {
    const entered = Promise.withResolvers<void>()
    const bob = await createDevice({
      ...common,
      identity: bobIdentity,
      storage: options.storage ?? storage,
      hooks: options.hooks,
      hubs: createHubRegistry({
        create: (params) => {
          const hub = createHubLike({ ...params, pacer: { acquire: async () => {} } })
          const fetch = hub.fetchTopic.bind(hub)
          hub.fetchTopic = (request) => {
            if (options.block?.()) {
              entered.resolve()
              return new Promise(() => {})
            }
            return fetch(request)
          }
          return hub
        },
      }),
    })
    cleanup.push(() => bob.dispose().catch(() => {}))
    return { bob, entered }
  }
  const { bob } = await open()
  const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
  const b = await bob.join(
    await a.invite((await bob.prepareJoin()).request, { permission: 'admin' }),
  )
  await vi.waitFor(() => expect(b.health().running).toBe(true), { timeout: 10_000 })
  const token = (value: string) =>
    signLedgerEntry({
      identity: aliceIdentity,
      entry: { type: 'app.value', groupID: a.id, subject: aliceIdentity.id, value },
    })
  const prune = async () => {
    const now = Date.now()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(now + 29 * 24 * 60 * 60 * 1000)
      expect((await wire.store.purge({ olderThan: 0 })).length).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  }
  return {
    aliceStorage,
    aliceIdentity,
    wire,
    world,
    storage,
    common,
    alice,
    a,
    bob,
    b,
    bobIdentity,
    open,
    token,
    prune,
    received,
  }
}

async function receipts(storage: DeviceStorage<MemoryScope>, groupID: string, owed?: string) {
  const row = await (await storage.store(storage.base)).get(groupID)
  const records = (await storage.device(storage.base)).groups
  const record = await records.get(groupID)
  if (row == null || row.deleted || record == null) throw new Error('Missing receipt state')
  const journal = (kind: string, added: Array<string>) =>
    new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        kind,
        candidate: { ...row.serialized, mlsState: toB64U(row.serialized.mlsState) },
        added,
        removed: [],
      }),
    )
  expect(
    await records.replace({
      ...record,
      receipts: [
        ...record.receipts,
        {
          publishID: 'lost-invite',
          outcome: 'lost',
          kind: 'invite',
          bodies: [],
          journal: journal('invite', ['did:example:missing']),
        },
        ...(owed == null
          ? []
          : [
              {
                publishID: 'owed-ledger',
                outcome: 'recovered' as const,
                kind: 'ledger' as const,
                bodies: [owed],
                journal: journal('ledger', []),
              },
            ]),
      ],
    }),
  ).toBe(true)
}

for (const anchored of [false, true]) {
  test(`a stale member recovers automatically past retained commits and drains its outbox, anchored ${anchored}`, async () => {
    const f = await fixture(anchored)
    const oldEpoch = (await f.b.snapshot()).epoch
    await f.bob.dispose()
    await f.a.commitLedger({ tokens: [await f.token('missed')] })
    await f.prune()
    const retained = await f.token('retained')
    await f.a.commitLedger({ tokens: [retained] })
    const owed = await signLedgerEntry({
      identity: f.bobIdentity,
      entry: { type: 'app.owed', groupID: f.a.id, subject: f.bobIdentity.id, value: true },
    })
    await receipts(f.storage, f.a.id, owed)
    const losses = vi.fn(async () => {})
    const { bob } = await f.open({ hooks: { commitLost: losses } })
    const b = bob.group(f.a.id)
    if (b == null) throw new Error('Missing group')
    const states: Array<string> = []
    bob.events.on('healthChanged', ({ health }) => states.push(health.recovery))
    await b.protocol('app').dispatch('ping')
    await vi.waitFor(
      async () => {
        expect((await b.snapshot()).epoch).toBeGreaterThan(oldEpoch + 1)
        expect(
          (await b.snapshot()).ledger.filter((entry) => entry.token === retained),
        ).toHaveLength(1)
        expect((await b.snapshot()).ledger.filter((entry) => entry.token === owed)).toHaveLength(1)
        expect(await (await f.storage.group(f.storage.base, b.id)).appOutbox.list()).toEqual([])
        expect((await (await f.storage.device(f.storage.base)).groups.get(b.id))?.receipts).toEqual(
          [],
        )
      },
      { timeout: 25_000 },
    )
    expect(losses).toHaveBeenCalledTimes(1)
    expect(states).toContain('running')
    await vi.waitFor(() => expect(f.received).toHaveBeenCalled(), { timeout: 25_000 })
    expect(bob.failedGroups()).toEqual([])
  }, 60_000)
}

for (const operation of ['forget', 'dispose'] as const) {
  test(`${operation} cancels recovery while a hub read never answers`, async () => {
    const f = await fixture(false)
    await f.bob.dispose()
    let blocked = false
    const { bob, entered } = await f.open({ block: () => blocked })
    const b = bob.group(f.a.id)
    if (b == null) throw new Error('Missing group')
    await vi.waitFor(() => expect(b.health().activation).toBe('active'), { timeout: 10_000 })
    blocked = true
    const recovery = b.recover().catch((error: unknown) => error)
    await entered.promise
    if (operation === 'forget') await bob.forget(b.id)
    else if (operation === 'dispose') await bob.dispose()
    expect(await recovery).toBeInstanceOf(Error)
    if (operation === 'forget') expect(bob.group(b.id)).toBeUndefined()
    if (operation === 'dispose') expect(b.health().running).toBe(false)
  }, 15_000)
}

for (const anchored of [false, true]) {
  test(`recovery state and app effects remain atomic after every durable write, anchored ${anchored}`, async () => {
    let boundaries = 0
    for (let boundary = 0; boundary <= boundaries; boundary++) {
      const f = await fixture(anchored)
      await f.bob.dispose()
      const crash = createCrashingStorage(f.storage)
      const hooks: DeviceHooks<MemoryScope> = {
        commitLost: async (tx, loss) => {
          const hubs = (await f.storage.device(tx)).hubs
          expect(await hubs.getServerDID(`loss:${loss.publishID}`)).toBeNull()
          expect(
            await hubs.setServerDID({
              hubURL: `loss:${loss.publishID}`,
              expected: null,
              serverDID: 'reported',
            }),
          ).toBe(true)
        },
        stateChanged: async (tx, change) => {
          const hubs = (await f.storage.device(tx)).hubs
          const prior = await hubs.getServerDID('projection')
          expect(
            await hubs.setServerDID({
              hubURL: 'projection',
              expected: prior,
              serverDID: String(change.after.epoch),
            }),
          ).toBe(true)
        },
      }
      const { bob } = await f.open({ storage: crash.storage, hooks })
      const b = bob.group(f.a.id)
      if (b == null) throw new Error('Missing group')
      await vi.waitFor(() => expect(b.health().activation).toBe('active'), { timeout: 20_000 })
      const before = (await b.snapshot()).epoch
      await receipts(f.storage, b.id)
      const initial = crash.writes()
      if (boundary > 0) crash.crashAfter(boundary)
      await b.recover().catch(() => {})
      if (boundary === 0) boundaries = crash.writes() - initial
      await bob.dispose().catch(() => {})
      const reopened = await f.world.open()
      const row = await (await reopened.store(reopened.base)).get(b.id)
      if (row == null || row.deleted) throw new Error('Missing durable state')
      expect(await (await reopened.device(reopened.base)).hubs.getServerDID('projection')).toBe(
        row.serialized.epoch > before ? String(row.serialized.epoch) : null,
      )
      const restored = await f.open({ storage: reopened, hooks })
      const group = restored.bob.group(b.id)
      if (group == null) throw new Error('Missing restored group')
      await vi.waitFor(
        async () => {
          expect(group.health().running).toBe(true)
          expect((await group.snapshot()).members).toHaveLength(2)
          expect((await (await reopened.device(reopened.base)).groups.get(b.id))?.receipts).toEqual(
            [],
          )
        },
        { timeout: 25_000 },
      )
      expect(
        await (await reopened.device(reopened.base)).hubs.getServerDID('loss:lost-invite'),
      ).toBe('reported')
      const finalEpoch = (await group.snapshot()).epoch
      expect(await (await reopened.device(reopened.base)).hubs.getServerDID('projection')).toBe(
        finalEpoch > before ? String(finalEpoch) : null,
      )
      await restored.bob.dispose()
      await f.alice.dispose()
    }
    expect(boundaries).toBeGreaterThan(0)
  }, 180_000)
}

for (const offline of [false, true])
  test(`rejoin stops recovery before installing the new membership, hub offline ${offline}`, async () => {
    const f = await fixture(false)
    await f.bob.dispose()
    const connection = f.wire.connect(f.bobIdentity)
    const fetch = connection.adapter.fetchTopic.bind(connection.adapter)
    let blocked = false
    const entered = Promise.withResolvers<void>()
    connection.adapter.fetchTopic = (request) => {
      if (blocked) {
        entered.resolve()
        return new Promise(() => {})
      }
      return fetch(request)
    }
    const bob = await createDevice({
      ...f.common,
      identity: f.bobIdentity,
      storage: f.storage,
      hubs: { acquire: () => connection.adapter },
    })
    cleanup.push(() => bob.dispose())
    const b = bob.group(f.a.id)
    if (b == null) throw new Error('Missing group')
    await vi.waitFor(() => expect(b.health().activation).toBe('active'), { timeout: 10_000 })
    const pending = await bob.prepareJoin()
    if (offline) await connection.goOffline()
    blocked = true
    const recovery = b.recover().catch((error: unknown) => error)
    await entered.promise
    await f.a.remove(bob.did)
    const invite = await f.a.invite(pending.request)
    expect(await bob.join(invite)).toBe(b)
    expect(await recovery).toBeInstanceOf(Error)
    expect(b.status).toBe('active')
  }, 15_000)

test('a real message beyond the receiver ratchet window starts one recovery', async () => {
  const f = await fixture(false)
  await f.a.protocol('app').dispatch('live')
  await vi.waitFor(() => expect(f.received).toHaveBeenCalled(), { timeout: 10_000 })
  const before = (await f.b.snapshot()).epoch
  await f.alice.dispose()
  const store = await f.aliceStorage.store(f.aliceStorage.base)
  const row = await store.get(f.a.id)
  if (row == null || row.deleted) throw new Error('Missing sender state')
  expect(
    await store.reserveSenderGenerations({
      groupID: f.a.id,
      epoch: row.serialized.epoch,
      current: row.senderGenerationHWM,
      expectedHWM: row.senderGenerationHWM,
      size: 1024,
    }),
  ).not.toBeNull()
  let starts = 0
  let previous = f.b.health().recovery
  f.bob.events.on('healthChanged', ({ health }) => {
    if (health.recovery === 'running' && previous !== 'running') starts++
    previous = health.recovery
  })
  const alice = await createDevice({
    ...f.common,
    identity: f.aliceIdentity,
    storage: f.aliceStorage,
  })
  cleanup.push(() => alice.dispose())
  const a = alice.group(f.a.id)
  if (a == null) throw new Error('Missing sender group')
  await a.protocol('app').dispatch('live')
  await vi.waitFor(
    async () => {
      expect((await f.b.snapshot()).epoch).toBeGreaterThan(before)
      expect(f.b.health().recovery).toBe('idle')
    },
    { timeout: 25_000 },
  )
  expect(starts).toBe(1)
}, 45_000)

for (const operation of ['dispose', 'forget'] as const) {
  test(`${operation} during recovery drains a held state hook before returning`, async () => {
    const f = await fixture(false)
    await f.bob.dispose()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const crash = createCrashingStorage(f.storage)
    const { bob } = await f.open({
      storage: crash.storage,
      hooks: {
        stateChanged: async (tx, change) => {
          if (change.cause !== 'recovery') return
          entered.resolve()
          await release.promise
          const hubs = (await f.storage.device(tx)).hubs
          const prior = await hubs.getServerDID('held-hook')
          await hubs.setServerDID({ hubURL: 'held-hook', expected: prior, serverDID: 'finished' })
        },
      },
    })
    const b = bob.group(f.a.id)
    if (b == null) throw new Error('Missing group')
    await vi.waitFor(() => expect(b.health().activation).toBe('active'), { timeout: 10_000 })
    const recovery = b.recover().catch((error: unknown) => error)
    await entered.promise
    let completed = false
    const stopping = (operation === 'dispose' ? bob.dispose() : bob.forget(b.id)).then(() => {
      completed = true
    })
    try {
      await Promise.resolve()
      expect(completed).toBe(false)
    } finally {
      release.resolve()
    }
    await stopping
    await recovery
    expect(await (await f.storage.device(f.storage.base)).hubs.getServerDID('held-hook')).toBe(
      'finished',
    )
    {
      const writes = crash.writes()
      await Promise.resolve()
      await Promise.resolve()
      expect(crash.writes()).toBe(writes)
    }
  }, 30_000)
}

for (const offline of [false, true])
  test(`removing this device ends recovery, hub offline ${offline}`, async () => {
    const f = await fixture(false)
    await f.bob.dispose()
    const connection = f.wire.connect(f.bobIdentity)
    const fetch = connection.adapter.fetchTopic.bind(connection.adapter)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let blocked = false
    connection.adapter.fetchTopic = async (request) => {
      if (blocked) {
        entered.resolve()
        await release.promise
      }
      return fetch(request)
    }
    const bob = await createDevice({
      ...f.common,
      identity: f.bobIdentity,
      storage: f.storage,
      hubs: { acquire: () => connection.adapter },
    })
    cleanup.push(() => bob.dispose())
    const b = bob.group(f.a.id)
    if (b == null) throw new Error('Missing group')
    await vi.waitFor(() => expect(b.health().activation).toBe('active'), { timeout: 10_000 })
    if (offline) await connection.goOffline()
    blocked = true
    const recovery = b.recover().catch((error: unknown) => error)
    await entered.promise
    try {
      await f.a.remove(bob.did)
    } finally {
      blocked = false
      release.resolve()
    }
    if (offline) await connection.goOnline()
    await recovery
    await vi.waitFor(() => expect(b.status).toBe('removed'), { timeout: 10_000 })
    expect(b.health().running).toBe(false)
    await expect(b.recover()).rejects.toThrow()
  }, 30_000)

test('a real policy refusal holds automatic recovery until a manual retry', async () => {
  let refuse = false
  const create = mls.createGroup
  const policy = vi.fn<mls.CommitPolicy>((incoming, context) =>
    refuse ? 'reject' : mls.defaultCommitPolicy({ incoming, context }),
  )
  const configure = vi
    .spyOn(mls, 'createGroup')
    .mockImplementation((input) => create({ ...input, commitPolicy: policy }))
  cleanup.push(async () => {
    configure.mockRestore()
  })
  const f = await fixture(false)
  refuse = true
  policy.mockClear()
  expect(await f.b.recover()).toEqual({ advanced: false })
  await vi.waitFor(() => expect(f.b.health().blocked?.reason).toBe('recoveryRefused'), {
    timeout: 10_000,
  })
  expect(policy).toHaveBeenCalled()
  const attempts = () =>
    f.wire.publicationAttempts.filter(({ payload }) => {
      try {
        return decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.recoveryRequest
      } catch {
        return false
      }
    }).length
  const before = attempts()
  const commit = f.wire.publicationAttempts.find((request) => request.retain === 'log')
  if (commit == null) throw new Error('Missing commit topic')
  await f.wire.store.publish({
    senderDID: f.aliceIdentity.id,
    topicID: commit.topicID,
    payload: new Uint8Array([0]),
    retain: 'log',
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(attempts()).toBe(before)
  expect(f.b.health().blocked?.reason).toBe('recoveryRefused')
  refuse = false
  expect(await f.b.recover()).toEqual({ advanced: true })
  expect(attempts()).toBeGreaterThan(before)
  await vi.waitFor(() => expect(f.b.health().recovery).toBe('idle'), { timeout: 10_000 })
})

test('an anchored group is active only while its hub connection is', async () => {
  const f = await fixture(true)
  await f.bob.dispose()
  const connection = f.wire.connect(f.bobIdentity)
  const bob = await createDevice({
    ...f.common,
    identity: f.bobIdentity,
    storage: f.storage,
    hubs: { acquire: () => connection.adapter },
  })
  cleanup.push(() => bob.dispose())
  const b = bob.group(f.a.id)
  if (b == null) throw new Error('Missing group')
  await vi.waitFor(() => expect(b.health().activation).toBe('active'), { timeout: 20_000 })
  await connection.goOffline()
  await vi.waitFor(() => expect(b.health().activation).toBe('pending'), { timeout: 10_000 })
  await connection.goOnline()
  await vi.waitFor(() => expect(b.health().activation).toBe('active'), { timeout: 20_000 })
}, 60_000)

test('anchored devices recover when a permanently outdated helper is always first', async () => {
  const f = await fixture(true)
  const carolIdentity = await deviceIdentity()
  const carol = await createDevice({
    ...f.common,
    identity: carolIdentity,
    storage: await createMemoryDeviceWorld().open(),
    hubs: createHubRegistry({
      create: (params) => createHubLike({ ...params, pacer: { acquire: async () => {} } }),
    }),
  })
  cleanup.push(() => carol.dispose())
  const c = await carol.join(
    await f.b.invite((await carol.prepareJoin()).request, { permission: 'admin' }),
  )
  const joinedEpoch = (await c.snapshot()).epoch
  await expect.poll(async () => (await f.a.snapshot()).epoch).toBe(joinedEpoch)
  await expect.poll(async () => (await f.b.snapshot()).epoch).toBe(joinedEpoch)
  const outdatedEpoch = (await f.a.snapshot()).epoch
  await f.alice.dispose()
  for (let index = 0; index < 3; index++) {
    const token = await signLedgerEntry({
      identity: f.bobIdentity,
      entry: { type: 'app.value', groupID: f.a.id, subject: f.bobIdentity.id, value: index },
    })
    await f.b.commitLedger({ tokens: [token] })
  }
  await expect.poll(async () => (await c.snapshot()).epoch).toBe((await f.b.snapshot()).epoch)
  expect((await c.snapshot()).epoch).toBeGreaterThan(outdatedEpoch + 1)
  const jitter = vi.spyOn(Math, 'random').mockReturnValue(0)
  const handshake = (payload: Uint8Array) => {
    try {
      return decodeHandshakeFrame(payload)
    } catch {
      return null
    }
  }
  const stale = await createDevice({
    ...f.common,
    identity: f.aliceIdentity,
    storage: f.aliceStorage,
    hubs: createHubRegistry({
      create: (params) => {
        const hub = createHubLike({ ...params, pacer: { acquire: async () => {} } })
        const fetch = hub.fetchTopic.bind(hub)
        hub.fetchTopic = async (request) => ({ ...(await fetch(request)), messages: [] })
        const receive = hub.receive.bind(hub)
        hub.receive = (request) => {
          const subscription = receive(request)
          return {
            ...subscription,
            async *[Symbol.asyncIterator]() {
              for await (const message of subscription) {
                if (message.transition != null) continue
                const frame = handshake(message.payload)
                if (
                  frame?.kind !== HANDSHAKE_KIND.recoveryReply &&
                  frame?.kind !== HANDSHAKE_KIND.recoveryVerdict
                )
                  yield message
              }
            },
          }
        }
        return hub
      },
    }),
  })
  cleanup.push(() => stale.dispose())
  const a = stale.group(f.a.id)
  if (a == null) throw new Error('Missing outdated group')
  await vi.waitFor(() => expect(a.health().running).toBe(true), { timeout: 10_000 })
  const firsts = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
  const replyOrder = new Map<string, Array<string>>()
  const gate = (requestID: string) => {
    let held = firsts.get(requestID)
    if (held == null) {
      held = Promise.withResolvers<void>()
      firsts.set(requestID, held)
    }
    return held
  }
  const publish = f.wire.store.publish.bind(f.wire.store)
  const publication = vi.spyOn(f.wire.store, 'publish').mockImplementation(async (params) => {
    const frame = handshake(params.payload)
    const reply =
      frame?.kind === HANDSHAKE_KIND.recoveryReply ? decodeRecoveryReply(frame.payload) : null
    if (reply != null && params.senderDID === f.bobIdentity.id) await gate(reply.requestID).promise
    const result = await publish(params)
    if (reply != null) {
      replyOrder.set(reply.requestID, [
        ...(replyOrder.get(reply.requestID) ?? []),
        params.senderDID,
      ])
      if (params.senderDID === f.aliceIdentity.id) gate(reply.requestID).resolve()
    }
    return result
  })
  cleanup.push(async () => {
    for (const first of firsts.values()) first.resolve()
    publication.mockRestore()
    jitter.mockRestore()
  })
  const before = f.wire.publicationAttempts.length
  expect(await c.recover()).toHaveProperty('advanced', true)
  const traffic = f.wire.publicationAttempts
    .slice(before)
    .filter(({ senderDID }) => senderDID === carolIdentity.id)
  const requests = traffic.flatMap(({ payload }) => {
    const frame = handshake(payload)
    return frame?.kind === HANDSHAKE_KIND.recoveryRequest
      ? [decodeRecoveryRequest(frame.payload)]
      : []
  })
  expect(requests).toHaveLength(2)
  for (const [index, request] of requests.entries()) {
    if (request == null) throw new Error('Missing request')
    const verified = await mls.verifyRecoveryRequest({
      token: new TextDecoder().decode(request.request),
    })
    expect(verified.asksEveryone).toBe(index === 0 ? undefined : true)
    expect(replyOrder.get(request.requestID)?.[0]).toBe(f.aliceIdentity.id)
  }
  expect(
    traffic.filter(({ payload }) => handshake(payload)?.kind === HANDSHAKE_KIND.commit),
  ).toHaveLength(1)
  expect((await a.snapshot()).epoch).toBe(outdatedEpoch)
  expect(carol.failedGroups()).toEqual([])
  const received = f.received.mock.calls.length
  await c.protocol('app').dispatch('ping')
  await vi.waitFor(() => expect(f.received.mock.calls.length).toBeGreaterThan(received), {
    timeout: 10_000,
  })
}, 60_000)
