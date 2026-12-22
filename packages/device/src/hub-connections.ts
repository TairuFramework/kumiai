import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { HubClient, type HubLikeEvent, type ReconnectingDeviceHub } from '@kumiai/hub-client'
import { type HubProtocol, isVerifiableHubProcedure, NodeUnknownError } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'

import type { CreateDeviceParams, DeviceProtocols } from './device-types.js'
import { HubChainsUnsupportedError } from './errors.js'
import { createHubIdentityResolver } from './hub-identity.js'
import { createHubRegistry } from './hub-registry.js'
import { awaitSourceWork } from './hub-source.js'
import { createHubAddresses } from './hub-url.js'
import type { LogSource } from './records.js'

export function createDeviceHubConnections<TScope, Protocols extends DeviceProtocols>(
  params: CreateDeviceParams<TScope, Protocols>,
) {
  const addresses = params.addresses ?? createHubAddresses()
  const registry = params.hubs ?? createHubRegistry({ addresses })
  const lifetime = new AbortController()
  const leases = new Map<string, ReconnectingDeviceHub>()
  const pins = new Map<string, string>()
  const confirmed = new Set<string>()
  const transport = async (hubURL: string, signal: AbortSignal) => {
    const dialURL = await resolver.dialURL({ hubURL, signal })
    signal.throwIfAborted()
    return params.createHubTransport == null
      ? new ClientTransport<HubProtocol>({ url: dialURL, fetch: params.runtime.fetch })
      : await params.createHubTransport({ dialURL, signal })
  }
  const resolver = createHubIdentityResolver({
    addresses,
    runtime: params.runtime,
    logger: params.logger,
    records: async () => {
      const records = (await params.storage.device(params.storage.base)).hubs
      return {
        getServerDID: async (url) => pins.get(url) ?? (await records.getServerDID(url)),
        setServerDID: async ({ hubURL, expected, serverDID }) => {
          const current = pins.get(hubURL) ?? (await records.getServerDID(hubURL))
          if (current !== expected) return false
          if (confirmed.has(hubURL)) {
            const previous = await records.getServerDID(hubURL)
            if (!(await records.setServerDID({ hubURL, expected: previous, serverDID })))
              return false
          }
          pins.set(hubURL, serverDID)
          return true
        },
      }
    },
    readStoreID: async ({ hubURL, serverDID, signal }) => {
      const owner = signal ?? new AbortController().signal
      const client = new Client<HubProtocol>({
        transport: await transport(hubURL, owner),
        identity: params.identity,
        crypto: params.crypto,
        serverID: serverDID,
        verifyReply: isVerifiableHubProcedure,
        embedLongForm: true,
      })
      const hub = new HubClient({ client })
      try {
        return (await awaitSourceWork({ work: hub.info(), signal })).storeID
      } finally {
        await hub.dispose()
      }
    },
  })
  return {
    canonical: addresses.canonical,
    acquire: async (input: {
      hubURL: string
      hubStoreID?: string
      signal: AbortSignal
      onStatus: (status: HubLikeEvent) => void
    }) => {
      const hubURL = addresses.canonical(input.hubURL)
      pins.set(hubURL, await resolver.resolve({ hubURL, signal: input.signal }))
      let lease = leases.get(hubURL)
      if (lease == null) {
        lease = registry.acquire({
          hubURL,
          hubStoreID: input.hubStoreID,
          localDID: params.identity.id,
          runtime: params.runtime,
          logger: params.logger,
          authenticatedHub: {
            identity: params.identity,
            crypto: params.crypto,
            getHubDID: () => pins.get(hubURL),
            resolveHubDID: async (signal) => {
              const did = await resolver.resolve({ hubURL, signal })
              pins.set(hubURL, did)
              return did
            },
            createTransport: (signal) => transport(hubURL, signal),
          },
          onAccessDenied: async ({ refusedDID }) => {
            if (refusedDID == null) return false
            const did = await resolver.refresh({
              hubURL,
              refusedDID,
              expectedStoreID: lease?.connectionGate?.expectedStoreID ?? null,
              signal: lifetime.signal,
            })
            pins.set(hubURL, did)
            return did !== refusedDID
          },
        })
        leases.set(hubURL, lease)
        lease.events?.on('status', input.onStatus)
      }
      if (input.hubStoreID != null) lease.pinStoreID(input.hubStoreID)
      return lease
    },
    source: async (
      hubURL: string,
      lease: ReconnectingDeviceHub,
      signal: AbortSignal,
    ): Promise<LogSource> => {
      if (lease.info == null) throw new Error(`Hub ${hubURL} has no authenticated info`)
      const { storeID } = await awaitSourceWork({ work: lease.info(), signal })
      lease.pinStoreID(storeID)
      return { hubURL, logSource: `hub:${storeID}`, hubStoreID: storeID }
    },
    checkChains: async (hubURL: string, lease: ReconnectingDeviceHub, signal: AbortSignal) => {
      try {
        if (lease.chain == null) throw new HubChainsUnsupportedError(hubURL)
        await awaitSourceWork({
          work: lease.chain.info({
            chainID: toB64U(params.runtime.getRandomValues(new Uint8Array(32))),
          }),
          signal,
        })
      } catch (error) {
        if (error instanceof NodeUnknownError) return
        throw new HubChainsUnsupportedError(hubURL, { cause: error })
      }
    },
    confirm: async (scope: TScope, hubURL: string) => {
      const did = pins.get(hubURL)
      if (did == null) throw new Error(`Missing identity for ${hubURL}`)
      const records = (await params.storage.device(scope)).hubs
      const saved = await records.setServerDID({
        hubURL,
        expected: await records.getServerDID(hubURL),
        serverDID: did,
      })
      if (!saved) throw new Error(`Hub identity write conflicted: ${hubURL}`)
      params.storage.onCommit(scope, () => {
        confirmed.add(hubURL)
      })
    },
    retry: async () => {
      await Promise.all([...leases.values()].map((lease) => lease.retryNow()))
    },
    dispose: async () => {
      lifetime.abort()
      const results = await Promise.allSettled([...leases.values()].map((lease) => lease.dispose()))
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      )
      if (errors.length > 0) throw new AggregateError(errors, 'Hub shutdown failed')
    },
  }
}
