import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { createHubLike } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createRuntime } from '@sozai/runtime'
import { expect, onTestFinished, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { makeMLSPeer } from './fixtures/peer.js'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

function droppableRelay() {
  const hubIdentity = randomIdentity()
  const device = randomIdentity()
  const relay: HubTransports = new DirectTransports()
  const server = createHub({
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
  const relay = droppableRelay()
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
