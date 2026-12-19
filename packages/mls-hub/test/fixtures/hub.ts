import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type MultiKeyIdentity, randomIdentity } from '@kokuin/token'
import { HubClient } from '@kumiai/hub-client'
import type { HubProtocol, HubStore } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'

import { randomDeviceIdentity } from './device.js'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

export type TestHub = {
  client: HubClient
  identity: MultiKeyIdentity
  hubStore: HubStore
  dispose: () => Promise<void>
}

export async function createTestHub(
  device?: MultiKeyIdentity,
  authorize?: AuthorizeHook,
): Promise<TestHub> {
  const identity = device ?? (await randomDeviceIdentity())
  const hubStore = createMemoryStore()
  const hubIdentity = randomIdentity()
  const serverTransports: HubTransports = new DirectTransports()
  const hub = createHub({
    transport: serverTransports.server,
    store: hubStore,
    identity: hubIdentity,
    ...(authorize == null ? {} : { authorize }),
  })

  const clientTransports: HubTransports = new DirectTransports()
  hub.server.handle(clientTransports.server)
  const client = new HubClient({
    client: new Client<HubProtocol>({
      transport: clientTransports.client,
      identity,
      serverID: hubIdentity.id,
    }),
  })

  return {
    client,
    identity,
    hubStore,
    dispose: async () => {
      await clientTransports.dispose()
      await serverTransports.dispose()
    },
  }
}
