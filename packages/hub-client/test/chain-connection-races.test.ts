import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { isSignedToken, randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { defer } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createHubLike } from '../src/hub-like.js'

for (const disposed of [false, true]) {
  test(`a chain request interrupted while pacing rejects before dispatch (dispose: ${disposed})`, async () => {
    const identity = randomIdentity()
    const initial = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const store = createMemoryStore()
    let infos = 0
    const hub = createHub({
      identity,
      signReply: true,
      transport: initial.server,
      store: {
        ...store,
        getChain: async (params) => {
          infos++
          return store.getChain(params)
        },
      },
      purge: false,
    })
    const connections = [initial]
    let latest = initial
    const waiting = defer<void>()
    const grant = defer<void>()
    let pace = true
    const adapter = createHubLike({
      runtime: createRuntime(),
      hubStoreID: await store.storeID(),
      localDID: randomIdentity().id,
      authenticatedHub: {
        identity: randomIdentity(),
        getHubDID: () => identity.id,
        createTransport: () => {
          const next = new DirectTransports<
            AnyServerMessageOf<HubProtocol>,
            AnyClientMessageOf<HubProtocol>
          >()
          connections.push(next)
          latest = next
          hub.server.handle(next.server)
          return next.client
        },
      },
      pacer: {
        acquire: async () => {
          if (pace) {
            pace = false
            waiting.resolve()
            await grant.promise
          }
        },
      },
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    try {
      const request = adapter.chain?.info({ chainID: 'A'.repeat(43) })
      if (request == null) throw new Error('Missing chain')
      const rejected = expect(request).rejects.toMatchObject({
        reason: 'HUB_CONNECTION_REPLACED',
        message: 'hub-like connection replaced during request',
      })
      await waiting.promise
      if (disposed) await adapter.dispose()
      else {
        await latest.dispose()
        await expect.poll(() => connections.length).toBe(3)
        await adapter.retryNow()
      }
      let drained = false
      let released = false
      const draining = adapter.connectionGate?.drained().then(() => {
        expect(released).toBe(true)
        drained = true
      })
      released = true
      grant.resolve()
      await rejected
      await draining
      expect(drained).toBe(true)
      expect(infos).toBe(0)
    } finally {
      grant.resolve()
      await adapter.dispose()
      await hub.dispose()
      for (const connection of connections) await connection.dispose()
    }
  })
}

for (const refusal of [false, true]) {
  test(`disposal during reply settlement rejects an obsolete ${refusal ? 'error' : 'result'}`, async () => {
    const identity = randomIdentity()
    const wire = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: randomIdentity().id,
      authenticatedHub: {
        identity: randomIdentity(),
        getHubDID: () => identity.id,
        createTransport: () => wire.client,
      },
    })
    const responding = (async () => {
      for (;;) {
        const message = (await wire.server.read()).value
        if (message == null) return
        if (message.payload.typ !== 'request') continue
        if (!isSignedToken(message) || typeof message.payload.jti !== 'string')
          throw new Error('Expected signed request')
        const binding = { rid: message.payload.rid, req: message.payload.jti }
        const payload = refusal
          ? {
              ...binding,
              typ: 'error' as const,
              code: 'KM05',
              msg: 'missing',
              data: { reason: 'NODE_UNKNOWN' },
            }
          : { ...binding, typ: 'result' as const, val: { chainID: 'A'.repeat(43) } }
        await wire.server.write(await identity.signToken({ payload }))
        await adapter.dispose()
      }
    })().catch(() => {})
    try {
      const request = adapter.chain?.register({
        genesisKey: new Uint8Array(32),
        genesis: new Uint8Array([1]),
      })
      if (request == null) throw new Error('Missing chain')
      await expect(request).rejects.toMatchObject({
        reason: 'HUB_REQUEST_INTERRUPTED',
        message: 'hub-like connection replaced during request',
      })
    } finally {
      await adapter.dispose()
      await wire.dispose()
      await responding
    }
  })
}

test('a request invalidated during host repair never reaches the still-live old client', async () => {
  const identity = randomIdentity()
  const wire = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const waiting = defer<void>()
  const grant = defer<void>()
  const repairing = defer<void>()
  const decision = defer<boolean>()
  let requests = 0
  let channelID: string | undefined
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: randomIdentity().id,
    authenticatedHub: {
      identity: randomIdentity(),
      getHubDID: () => identity.id,
      createTransport: () => wire.client,
    },
    pacer: {
      acquire: async () => {
        waiting.resolve()
        await grant.promise
      },
    },
    onAccessDenied: async () => {
      repairing.resolve()
      return decision.promise
    },
  })
  const responding = (async () => {
    for (;;) {
      const message = (await wire.server.read()).value
      if (message == null) return
      if (message.payload.typ === 'channel') {
        channelID = message.payload.rid
        continue
      }
      if (message.payload.typ !== 'request') continue
      if (!isSignedToken(message) || typeof message.payload.jti !== 'string')
        throw new Error('Expected signed request')
      requests++
      await wire.server.write(
        await identity.signToken({
          payload: {
            typ: 'result',
            rid: message.payload.rid,
            req: message.payload.jti,
            val: { chainID: 'A'.repeat(43) },
          },
        }),
      )
    }
  })().catch(() => {})
  try {
    const request = adapter.chain?.register({
      genesisKey: new Uint8Array(32),
      genesis: new Uint8Array([1]),
    })
    if (request == null) throw new Error('Missing chain')
    const rejected = expect(request).rejects.toMatchObject({
      reason: 'HUB_CONNECTION_REPLACED',
      message: 'hub-like connection replaced during request',
    })
    await waiting.promise
    await expect.poll(() => channelID).toBeDefined()
    if (channelID == null) throw new Error('Missing channel')
    await wire.server.write(
      await identity.signToken({
        payload: {
          typ: 'error',
          rid: channelID,
          code: 'EK04',
          msg: 'repair required',
          data: { reason: 'ACCESS_DENIED' },
        },
      }),
    )
    await repairing.promise
    grant.resolve()
    await rejected
    expect(requests).toBe(0)
  } finally {
    decision.resolve(false)
    grant.resolve()
    await adapter.dispose()
    await wire.dispose()
    await responding
  }
})
