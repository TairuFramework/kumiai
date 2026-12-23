import type { Client } from '@enkaku/client'
import { HubClient } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { raceSignal } from '@sozai/async'

import { DeviceErrors } from './error-registry.js'
import { createHubAddresses, type HubAddresses } from './hub-url.js'
import type { LogSource } from './records.js'

export async function discoverHubSource(params: {
  hubURL: string
  addresses?: HubAddresses
  connect: (signal?: AbortSignal) => Promise<Client<HubProtocol>>
  signal?: AbortSignal
}): Promise<LogSource> {
  const client = await connectForSource(params)
  const hub = new HubClient({ client })
  try {
    const { storeID } = await awaitSourceWork({ work: hub.info(), signal: params.signal })
    if (client.verifiedServerID == null)
      throw DeviceErrors.create('HUB_SOURCE_UNAUTHENTICATED', {
        message: 'Authenticated hub identity is required for log ownership',
      })
    return {
      logSource: `hub:${storeID}`,
      hubStoreID: storeID,
      hubURL: (params.addresses ?? createHubAddresses()).canonical(params.hubURL),
    }
  } finally {
    await hub.dispose()
  }
}

export async function awaitSourceWork<T>(params: {
  work: Promise<T>
  signal?: AbortSignal
}): Promise<T> {
  return await (params.signal == null ? params.work : raceSignal(params.work, params.signal))
}

async function connectForSource(params: {
  connect: (signal?: AbortSignal) => Promise<Client<HubProtocol>>
  signal?: AbortSignal
}): Promise<Client<HubProtocol>> {
  params.signal?.throwIfAborted()
  const work = params.connect(params.signal).then(async (client) => {
    if (params.signal?.aborted) {
      await client.dispose()
      params.signal.throwIfAborted()
    }
    return client
  })
  return await awaitSourceWork({ work, signal: params.signal })
}
