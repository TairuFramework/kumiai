import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { createHubLike } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { LogHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

afterEach(() => {
  vi.restoreAllMocks()
})

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

function droppableRelay(authorize?: AuthorizeHook) {
  const hubIdentity = randomIdentity()
  const device = randomIdentity()
  const relay: HubTransports = new DirectTransports()
  const server = createHub({
    authorize,
    identity: hubIdentity,
    store: createMemoryStore(),
    transport: relay.server,
    purge: false,
  })
  const unanswered: Array<HubTransports> = []
  let dropped = false
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: device.id,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () => {
      const transports: HubTransports = dropped ? new DirectTransports() : relay
      if (dropped) unanswered.push(transports)
      return new Client<HubProtocol>({
        identity: device,
        serverID: hubIdentity.id,
        transport: transports.client,
      })
    },
  })
  return {
    adapter,
    localDID: device.id,
    drop: async () => {
      dropped = true
      await server.dispose()
      await relay.dispose()
    },
    dispose: async () => {
      await adapter.dispose()
      await Promise.all(unanswered.map((transports) => transports.dispose()))
    },
  }
}

async function settlesWithinTurns(promise: Promise<unknown>, turns = 50): Promise<boolean> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  for (let turn = 0; turn < turns && !settled; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return settled
}

test('dispose and drained settle after the relay closes with nothing in flight', async () => {
  const relay = droppableRelay()
  onTestFinished(relay.dispose)
  const alice = makeMLSPeer({
    hub: relay.adapter,
    localDID: relay.localDID,
    recoverySecret: new Uint8Array(32).fill(0xd0),
  })
  await alice.peer.replay()
  await relay.drop()

  expect(await settlesWithinTurns(alice.peer.dispose())).toBe(true)
  expect(await settlesWithinTurns(alice.peer.drained())).toBe(true)
}, 5000)

test('dispose and drained settle with a broadcast in flight after the relay closes and the adapter stays open', async () => {
  const relay = droppableRelay(() => true)
  onTestFinished(relay.dispose)
  const alice = makeMLSPeer({
    hub: relay.adapter,
    localDID: relay.localDID,
    recoverySecret: new Uint8Array(32).fill(0xd1),
  })
  await alice.peer.replay()

  await relay.drop()
  const reached = Promise.withResolvers<void>()
  const publish = relay.adapter.publish
  vi.spyOn(relay.adapter, 'publish').mockImplementation((params) => {
    if (!('retain' in params)) reached.resolve()
    return publish(params)
  })
  const sending = alice.peer
    .protocol('chat')
    .dispatch('chat/changed', { data: {} })
    .then(
      () => 'sent',
      (error: unknown) => error,
    )
  await reached.promise
  const warn = vi.spyOn(console, 'warn')
  const error = vi.spyOn(console, 'error')

  const disposing = alice.peer.dispose()
  expect(await settlesWithinTurns(disposing)).toBe(true)
  await disposing
  expect(await settlesWithinTurns(alice.peer.drained())).toBe(true)
  expect(await sending).toBeInstanceOf(PeerDisposedError)
  await relay.dispose()
  expect(warn).not.toHaveBeenCalled()
  expect(error).not.toHaveBeenCalled()
}, 5000)

test('dispose and drained settle with a commit parked on a hub read after the relay closes', async () => {
  const relay = droppableRelay(() => true)
  onTestFinished(relay.dispose)
  const alice = makeMLSPeer({
    hub: relay.adapter,
    localDID: relay.localDID,
    recoverySecret: new Uint8Array(32).fill(0xd2),
  })
  await alice.peer.replay()

  await relay.drop()
  const reached = Promise.withResolvers<void>()
  const fetchTopic = relay.adapter.fetchTopic
  vi.spyOn(relay.adapter, 'fetchTopic').mockImplementation((params) => {
    reached.resolve()
    return fetchTopic(params)
  })
  const committing = alice.peer
    .commit({ build: buildLedgerCommit({ member: alice, tokens: ['role:alice=admin'] }) })
    .then(
      () => 'accepted',
      (error: unknown) => error,
    )
  await reached.promise

  const disposing = alice.peer.dispose()
  expect(await settlesWithinTurns(disposing)).toBe(true)
  await disposing
  expect(await settlesWithinTurns(alice.peer.drained())).toBe(true)
  expect(await committing).toBeInstanceOf(PeerDisposedError)
  expect((await alice.journal.get())?.acceptedAs).toBeUndefined()
}, 5000)

test('dispose and drained settle with an app-log submission parked under a log-holding commit', async () => {
  const fake = new FakeHub()
  const reached = Promise.withResolvers<void>()
  const hub: LogHub = {
    subscribe: (request) => fake.subscribe(request),
    unsubscribe: (request) => fake.unsubscribe(request),
    publish: (params) => {
      if (params.retain !== 'log' || params.expectedHead !== undefined) return fake.publish(params)
      reached.resolve()
      return new Promise<never>(() => {})
    },
    fetchTopic: (request) => fake.fetchTopic(request),
    receive: (request) => fake.receive(request),
  }
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(0xd4),
  })
  await alice.peer.replay()
  await alice.peer.protocol('chat').dispatch('chat/posted', { data: {} })
  await reached.promise
  const committing = alice.peer
    .commit({
      build: buildLedgerCommit({ member: alice, tokens: ['role:alice=admin'] }),
      holdLogSends: true,
    })
    .then(
      () => 'accepted',
      (error: unknown) => error,
    )
  expect(await settlesWithinTurns(committing)).toBe(false)

  expect(await settlesWithinTurns(alice.peer.dispose())).toBe(true)
  expect(await settlesWithinTurns(alice.peer.drained())).toBe(true)
  expect(await committing).toBeInstanceOf(PeerDisposedError)
  expect(await alice.appOutbox.list()).toHaveLength(1)
}, 5000)

test('a commit that landed while its reply was parked replays as accepted after restart', async () => {
  const fake = new FakeHub()
  const reached = Promise.withResolvers<void>()
  let parking = true
  const hub: LogHub = {
    subscribe: (request) => fake.subscribe(request),
    unsubscribe: (request) => fake.unsubscribe(request),
    publish: async (params) => {
      const landed = await fake.publish(params)
      if (!parking || params.expectedHead === undefined) return landed
      reached.resolve()
      return await new Promise<never>(() => {})
    },
    fetchTopic: (request) => fake.fetchTopic(request),
    receive: (request) => fake.receive(request),
  }
  const recoverySecret = new Uint8Array(32).fill(0xd3)
  const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
  await alice.peer.replay()
  const before = alice.mls.epoch()
  const committing = alice.peer
    .commit({ build: buildLedgerCommit({ member: alice, tokens: ['role:alice=admin'] }) })
    .then(
      () => 'accepted',
      (error: unknown) => error,
    )
  await reached.promise

  expect(await settlesWithinTurns(alice.peer.dispose())).toBe(true)
  expect(await settlesWithinTurns(alice.peer.drained())).toBe(true)
  expect(await committing).toBeInstanceOf(PeerDisposedError)
  const kept = await alice.journal.get()
  expect(kept).not.toBeNull()
  expect(kept?.acceptedAs).toBeUndefined()

  parking = false
  const restarted = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret,
    options: { restartOf: alice },
  })
  onTestFinished(() => restarted.peer.dispose())
  await restarted.peer.replay()
  expect(await restarted.journal.get()).toBeNull()
  expect(restarted.mls.epoch()).toBe(before + 1)
}, 5000)
