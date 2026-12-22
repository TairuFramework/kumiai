import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { createHubLike } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createRuntime } from '@sozai/runtime'
import { onTestFinished } from 'vitest'

import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { testCommitCASConformance } from './fixtures/commit-cas-conformance.js'

testCommitCASConformance({
  label: 'hub-server handlers',
  remote: true,
  createHub: () => {
    const identity = randomIdentity()
    const store = createMemoryStore()
    const createWire = () =>
      new DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>()
    const first = createWire()
    const server = createHub({
      identity,
      store,
      transport: first.server,
      purge: false,
      signReply: true,
    })
    onTestFinished(async () => {
      await server.dispose()
      await first.dispose()
    })
    return {
      connect: () => {
        const member = randomIdentity()
        const wire = createWire()
        server.server.handle(wire.server)
        const hub = createHubLike({
          runtime: createRuntime(),
          localDID: member.id,
          authenticatedHub: {
            identity: member,
            getHubDID: () => identity.id,
            createTransport: () => wire.client,
          },
        })
        onTestFinished(async () => {
          await hub.dispose()
          await wire.dispose()
        })
        return { did: member.id, hub }
      },
      trim: async (params) => {
        await store.trim(params)
      },
    }
  },
})

testCommitCASConformance({
  label: 'ScriptedRecoveryHub',
  remote: false,
  createHub: ({ genesisKey }) => {
    const hub = new ScriptedRecoveryHub(genesisKey)
    return {
      connect: () => {
        const did = randomIdentity().id
        return { did, hub: hub.connection(did) }
      },
      trim: async ({ topicID, before }) => hub.trim(topicID, before),
    }
  },
})
