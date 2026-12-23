import { Client, ConnectionError, RequestError, RequestTimeoutError } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { normalizeDID } from '@kokuin/token'
import {
  computeBackoff,
  HubClient,
  type HubLikeEvent,
  type ReconnectingDeviceHub,
} from '@kumiai/hub-client'
import {
  HubError,
  HubErrors,
  type HubProtocol,
  isVerifiableHubProcedure,
} from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'

import type { CreateDeviceParams, DeviceProtocols } from './device-types.js'
import { HubChainsUnsupportedError } from './errors.js'
import { createHubIdentityResolver, HubIdentityUnverifiedError } from './hub-identity.js'
import { createHubRegistry } from './hub-registry.js'
import { awaitSourceWork } from './hub-source.js'
import { createHubAddresses } from './hub-url.js'
import type { LogSource } from './records.js'

export function createDeviceHubConnections<TScope, Protocols extends DeviceProtocols>(
  params: CreateDeviceParams<TScope, Protocols>,
  onFailure: (hubURL: string, error: unknown) => Promise<void> = async () => {},
) {
  const addresses = params.addresses ?? createHubAddresses()
  const registry = params.hubs ?? createHubRegistry({ addresses })
  const lifetime = new AbortController()
  const leases = new Map<string, ReconnectingDeviceHub>()
  const releasing = new Map<string, Promise<void>>()
  const terminal = new Map<string, unknown>()
  const pins = new Map<string, string>()
  const verified = new Map<string, string>()
  const writes = new Map<string, Promise<void>>()
  const confirm = (hubURL: string): Promise<void> => {
    const pending = (writes.get(hubURL) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const did = verified.get(hubURL)
        if (did == null) throw new Error(`Missing verified identity for ${hubURL}`)
        const records = (await params.storage.device(params.storage.base)).hubs
        if ((await records.getServerDID(hubURL)) === did) return
        await params.storage.withTransaction(params.storage.base, async (tx) => {
          const records = (await params.storage.device(tx)).hubs
          const previous = await records.getServerDID(hubURL)
          if (previous === did) return
          if (!(await records.setServerDID({ hubURL, expected: previous, serverDID: did })))
            throw new Error(`Hub identity write conflicted: ${hubURL}`)
        })
      })
    writes.set(hubURL, pending)
    void pending
      .finally(() => {
        if (writes.get(hubURL) === pending) writes.delete(hubURL)
      })
      .catch(() => {})
    return pending
  }
  const transport = async (hubURL: string, signal: AbortSignal) => {
    const dialURL = await resolver.dialURL({ hubURL, signal })
    signal.throwIfAborted()
    return params.createHubTransport == null
      ? new ClientTransport<HubProtocol>({ url: dialURL, fetch: params.runtime.fetch })
      : await params.createHubTransport({ dialURL, signal })
  }
  const resolver = createHubIdentityResolver({
    addresses,
    refreshIntervalMs: 0,
    runtime: params.runtime,
    logger: params.logger,
    records: async () => {
      const records = (await params.storage.device(params.storage.base)).hubs
      return {
        getServerDID: async (url) => pins.get(url) ?? (await records.getServerDID(url)),
        setServerDID: async ({ hubURL, expected, serverDID }) => {
          const current = pins.get(hubURL) ?? (await records.getServerDID(hubURL))
          if (current !== expected) return false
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
  const source = async (
    hubURL: string,
    lease: ReconnectingDeviceHub,
    signal: AbortSignal,
  ): Promise<LogSource> => {
    if (lease.info == null) throw new Error(`Hub ${hubURL} has no authenticated info`)
    let attempt = 0
    let storeID: string
    for (;;) {
      signal.throwIfAborted()
      if (terminal.has(hubURL)) throw terminal.get(hubURL)
      try {
        storeID = (await awaitSourceWork({ work: lease.info(), signal })).storeID
        let did = pins.get(hubURL) ?? (await resolver.resolve({ hubURL, signal }))
        const audience = lease.chain?.audience
        if (audience == null || normalizeDID(did) !== normalizeDID(audience)) {
          did = await resolver.refresh({
            hubURL,
            refusedDID: did,
            expectedStoreID: storeID,
            signal,
          })
          if (audience == null || normalizeDID(did) !== normalizeDID(audience))
            throw new Error(`Hub lookup identity differs from authenticated connection: ${hubURL}`)
        }
        pins.set(hubURL, did)
        verified.set(hubURL, did)
        break
      } catch (error) {
        if (error instanceof HubIdentityUnverifiedError) throw error
        params.logger?.debug('Hub source lookup failed', { hubURL, error })
        signal.throwIfAborted()
        if (terminal.has(hubURL)) throw terminal.get(hubURL)
        await waitForHub({
          lease,
          signal,
          delay: computeBackoff({
            attempt: attempt++,
            base: 100,
            max: 5000,
            jitter: 0.2,
            getRandomValues: params.runtime.getRandomValues,
          }),
        })
      }
    }
    lease.pinStoreID(storeID)
    return { hubURL, logSource: `hub:${storeID}`, hubStoreID: storeID }
  }
  return {
    canonical: addresses.canonical,
    acquire: async (input: {
      hubURL: string
      hint?: string
      resolveDID?: boolean
      hubStoreID?: string
      signal: AbortSignal
      onStatus: (status: HubLikeEvent) => void
    }) => {
      const hubURL = addresses.canonical(input.hubURL)
      await releasing.get(hubURL)
      input.signal.throwIfAborted()
      const saved = await (await params.storage.device(params.storage.base)).hubs.getServerDID(
        hubURL,
      )
      if (saved != null && !pins.has(hubURL)) pins.set(hubURL, saved)
      if (input.resolveDID) await resolver.resolve({ hubURL, signal: input.signal })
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
              const did = await resolver.resolve({ hubURL, hint: input.hint, signal })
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
        terminal.delete(hubURL)
        const owned = lease
        lease.events?.on('status', (status) => {
          input.onStatus(status)
          if (status.type === 'connected') {
            const audience = owned.chain?.audience
            const did = pins.get(hubURL)
            if (audience != null && did != null && normalizeDID(did) === normalizeDID(audience)) {
              verified.set(hubURL, did)
              void (async () => {
                const records = (await params.storage.device(params.storage.base)).hubs
                if ((await records.getServerDID(hubURL)) != null) await confirm(hubURL)
              })().catch((error) => params.logger?.warn('Hub identity save failed', { error }))
            }
          }
          if (
            status.type !== 'disconnected' ||
            status.error == null ||
            leases.get(hubURL) !== owned
          )
            return
          terminal.set(hubURL, status.error)
          leases.delete(hubURL)
          const closing = Promise.resolve()
            .then(async () => {
              try {
                await onFailure(hubURL, status.error)
              } finally {
                await owned.dispose()
              }
            })
            .catch((error) => {
              params.logger?.warn('Hub shutdown failed', { error })
            })
            .finally(() => {
              if (releasing.get(hubURL) === closing) releasing.delete(hubURL)
            })
          releasing.set(hubURL, closing)
        })
      }
      if (input.hubStoreID != null) lease.pinStoreID(input.hubStoreID)
      const did = pins.get(hubURL)
      const audience = lease.chain?.audience
      if (
        input.hubStoreID != null &&
        lease.connected &&
        did != null &&
        audience != null &&
        normalizeDID(did) !== normalizeDID(audience)
      ) {
        await source(hubURL, lease, input.signal)
        await confirm(hubURL)
      }
      return lease
    },
    source,
    checkChains: async (hubURL: string, lease: ReconnectingDeviceHub, signal: AbortSignal) => {
      try {
        if (terminal.has(hubURL)) throw terminal.get(hubURL)
        if (lease.chain == null) throw new HubChainsUnsupportedError(hubURL)
        await awaitSourceWork({
          work: lease.chain.info({
            chainID: toB64U(params.runtime.getRandomValues(new Uint8Array(32))),
          }),
          signal,
        })
      } catch (error) {
        signal.throwIfAborted()
        if (HubErrors.isDirect(error, 'NODE_UNKNOWN')) return
        if (error instanceof ConnectionError || error instanceof RequestTimeoutError) throw error
        if (error instanceof HubError || error instanceof RequestError)
          throw new HubChainsUnsupportedError(hubURL, { cause: error })
        throw error
      }
    },
    confirm,
    retry: async () => {
      await Promise.all([...releasing.values()])
      const results = await Promise.allSettled(
        [...leases.values()].map((lease) => lease.retryNow()),
      )
      for (const result of results)
        if (result.status === 'rejected')
          params.logger?.warn('Hub retry failed', { error: result.reason })
    },
    dispose: async () => {
      lifetime.abort()
      await Promise.allSettled([...releasing.values()])
      const results = await Promise.allSettled([...leases.values()].map((lease) => lease.dispose()))
      const errors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      )
      if (errors.length > 0) throw new AggregateError(errors, 'Hub shutdown failed')
    },
  }
}

export type DeviceHubConnections = {
  canonical: (url: string) => string
  acquire: (input: {
    hubURL: string
    hubStoreID?: string
    hint?: string
    resolveDID?: boolean
    signal: AbortSignal
    onStatus: (status: HubLikeEvent) => void
  }) => Promise<ReconnectingDeviceHub>
  source: (hubURL: string, lease: ReconnectingDeviceHub, signal: AbortSignal) => Promise<LogSource>
  checkChains: (hubURL: string, lease: ReconnectingDeviceHub, signal: AbortSignal) => Promise<void>
  confirm: (hubURL: string) => Promise<void>
  retry: () => Promise<void>
  dispose: () => Promise<void>
}

type WaitForHubParams = { lease: ReconnectingDeviceHub; signal: AbortSignal; delay: number }
async function waitForHub({ lease, signal, delay }: WaitForHubParams): Promise<void> {
  const wake = Promise.withResolvers<void>()
  const stop = lease.events?.on('status', (status) => {
    if (status.type === 'connected' || (status.type === 'disconnected' && status.error != null))
      wake.resolve()
  })
  const timer = setTimeout(() => wake.resolve(), delay)
  try {
    await awaitSourceWork({ work: wake.promise, signal })
  } finally {
    clearTimeout(timer)
    stop?.()
  }
}
