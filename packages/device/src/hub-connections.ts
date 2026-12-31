import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { normalizeDID } from '@kokuin/token'
import {
  computeBackoff,
  HubClient,
  HubClientErrors,
  type HubLikeEvent,
  isHubReply,
  type ReconnectingDeviceHub,
} from '@kumiai/hub-client'
import { HubErrors, type HubProtocol, isVerifiableHubProcedure } from '@kumiai/hub-protocol'
import { createKeyedQueue, defer, raceSignal } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import { EventEmitter, type EventsSource } from '@sozai/event'

import type { CreateDeviceParams, DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { HubChainsUnsupportedError, ShutdownError } from './errors.js'
import { createHubIdentityResolver } from './hub-identity.js'
import { checkHubConnection, createHubRegistry } from './hub-registry.js'
import { createHubAddresses } from './hub-url.js'
import type { LogSource } from './records.js'
import { HUB_REQUEST_TIMEOUT_MS } from './timeout.js'

export type HubLeaseParams = {
  hubURL: string
  lease: ReconnectingDeviceHub
  signal: AbortSignal
}

export function createDeviceHubConnections<TScope, Protocols extends DeviceProtocols>(
  params: CreateDeviceParams<TScope, Protocols>,
  onFailure: (hubURL: string, error: unknown) => Promise<void> = async () => {},
) {
  const events = new EventEmitter<DeviceHubConnectionsEvents>({ logger: params.logger })
  const addresses = params.addresses ?? createHubAddresses()
  const registry = params.hubs ?? createHubRegistry({ addresses })
  const lifetime = new AbortController()
  const leases = new Map<string, ReconnectingDeviceHub>()
  const releasing = new Map<string, Promise<void>>()
  const terminal = new Map<string, unknown>()
  const pins = new Map<string, string>()
  const verified = new Map<string, string>()
  const users = new Map<object | string, Set<string>>()
  const writes = createKeyedQueue<string>()
  const confirm = (hubURL: string): Promise<void> => {
    return writes.run(hubURL, async () => {
      const did = verified.get(hubURL)
      if (did == null)
        throw DeviceErrors.create('HUB_IDENTITY_MISSING', {
          message: `Missing verified identity for ${hubURL}`,
        })
      const records = (await params.storage.device(params.storage.base)).hubs
      if ((await records.getServerDID(hubURL)) === did) return
      await params.storage.withTransaction(params.storage.base, async (tx) => {
        const records = (await params.storage.device(tx)).hubs
        const previous = await records.getServerDID(hubURL)
        if (previous === did) return
        if (!(await records.setServerDID({ hubURL, expected: previous, serverDID: did })))
          throw DeviceErrors.create('HUB_IDENTITY_CONFLICT', {
            message: `Hub identity write conflicted: ${hubURL}`,
          })
      })
    })
  }
  const transport = async ({
    hubURL,
    signal,
    address,
  }: {
    hubURL: string
    signal: AbortSignal
    address?: string
  }) => {
    const dialURL = await resolver.dialURL({ hubURL, signal, address })
    signal.throwIfAborted()
    const work = Promise.resolve(
      params.createHubTransport == null
        ? new ClientTransport<HubProtocol>({ url: dialURL, fetch: params.runtime.fetch })
        : params.createHubTransport({ dialURL, signal }),
    ).then(async (transport) => {
      if (signal.aborted) {
        await transport.dispose()
        signal.throwIfAborted()
      }
      return transport
    })
    return await raceSignal(work, signal)
  }
  const resolver = createHubIdentityResolver({
    addresses,
    signal: lifetime.signal,
    refreshIntervalMs: 0,
    onChanged: (change) => events.fire('identityChanged', change),
    runtime: params.runtime,
    logger: params.logger,
    records: async () => {
      const records = (await params.storage.device(params.storage.base)).hubs
      return {
        getAddress: (url) => records.getAddress(url),
        setAddress: (input) => records.setAddress(input),
        getServerDID: async (url) => pins.get(url) ?? (await records.getServerDID(url)),
        setServerDID: async ({ hubURL, expected, serverDID }) => {
          const current = pins.get(hubURL) ?? (await records.getServerDID(hubURL))
          if (current !== expected) return false
          pins.set(hubURL, serverDID)
          return true
        },
      }
    },
    readStoreID: async ({ hubURL, serverDID, signal, address }) => {
      const owner = AbortSignal.any([signal ?? lifetime.signal, AbortSignal.timeout(5000)])
      const wire = await transport({ hubURL, signal: owner, address })
      let client: Client<HubProtocol>
      try {
        client = new Client<HubProtocol>({
          transport: wire,
          identity: params.identity,
          crypto: params.crypto,
          serverID: serverDID,
          verifyReply: isVerifiableHubProcedure,
          embedLongForm: true,
        })
      } catch (error) {
        await wire.dispose()
        throw error
      }
      const hub = new HubClient({ client })
      try {
        return (await raceSignal(hub.info(), owner)).storeID
      } finally {
        await hub.dispose()
      }
    },
  })
  const refreshAnywhere = async ({
    hubURL,
    refusedDID,
    audience,
    expectedStoreID,
    signal,
  }: {
    hubURL: string
    refusedDID: string
    audience?: string
    expectedStoreID: string
    signal: AbortSignal
  }): Promise<string> => {
    const list = await addresses.dialAll(hubURL)
    if (audience == null || list.length === 1)
      return resolver.refresh({
        hubURL,
        refusedDID,
        expectedDID: audience,
        expectedStoreID,
        signal,
      })
    let failure: unknown
    for (const address of list) {
      try {
        const did = await resolver.refresh({
          hubURL,
          refusedDID,
          expectedDID: audience,
          address,
          expectedStoreID,
          signal,
        })
        if (normalizeDID(did) === normalizeDID(audience)) return did
      } catch (error) {
        signal.throwIfAborted()
        failure = error
      }
    }
    if (failure != null) throw failure
    return refusedDID
  }
  const source = async ({ hubURL, lease, signal }: HubLeaseParams): Promise<LogSource> => {
    if (lease.info == null)
      throw DeviceErrors.create('HUB_INFO_UNSUPPORTED', {
        message: `Hub ${hubURL} has no authenticated info`,
      })
    let attempt = 0
    let storeID: string
    for (;;) {
      signal.throwIfAborted()
      if (terminal.has(hubURL)) throw terminal.get(hubURL)
      try {
        storeID = (await raceSignal(lease.info(), signal)).storeID
        let did = pins.get(hubURL) ?? (await resolver.resolve({ hubURL, signal }))
        const audience = lease.chain?.audience
        if (audience == null || normalizeDID(did) !== normalizeDID(audience)) {
          did = await refreshAnywhere({
            hubURL,
            refusedDID: did,
            audience,
            expectedStoreID: storeID,
            signal,
          })
          if (audience == null || normalizeDID(did) !== normalizeDID(audience))
            throw DeviceErrors.create('HUB_IDENTITY_MISMATCH', {
              message: `Hub lookup identity differs from authenticated connection: ${hubURL}`,
            })
        }
        pins.set(hubURL, did)
        verified.set(hubURL, did)
        break
      } catch (error) {
        if (DeviceErrors.isDirect(error, 'HUB_IDENTITY_UNVERIFIED')) throw error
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
  const isUsed = (hubURL: string) => [...users.values()].some((urls) => urls.has(hubURL))
  const closeUnused = (hubURL: string) => {
    const lease = leases.get(hubURL)
    if (lease == null || lifetime.signal.aborted || isUsed(hubURL)) return
    leases.delete(hubURL)
    const closing = Promise.resolve()
      .then(() => lease.dispose())
      .catch((error) => params.logger?.warn('Hub shutdown failed', { error }))
      .finally(() => {
        if (releasing.get(hubURL) === closing) releasing.delete(hubURL)
      })
    releasing.set(hubURL, closing)
  }
  const setUses = (user: object | string, hubURLs: Array<string>) => {
    const before = users.get(user) ?? []
    if (hubURLs.length === 0) users.delete(user)
    else users.set(user, new Set(hubURLs))
    for (const hubURL of before) closeUnused(hubURL)
  }
  return {
    events,
    canonical: addresses.canonical,
    setUses,
    during: async <TValue>(
      hubURL: string,
      fn: (user: object) => Promise<TValue>,
    ): Promise<TValue> => {
      const user = {}
      setUses(user, [hubURL])
      try {
        return await fn(user)
      } finally {
        setUses(user, [])
      }
    },
    acquire: async (input: {
      user: object
      hubURL: string
      hint?: string
      resolveDID?: boolean
      hubStoreID?: string
      signal: AbortSignal
    }) => {
      const hubURL = addresses.canonical(input.hubURL)
      input.signal.throwIfAborted()
      setUses(input.user, [hubURL])
      await raceSignal(Promise.resolve(releasing.get(hubURL)), input.signal)
      lifetime.signal.throwIfAborted()
      const deviceStore = await params.storage.device(params.storage.base)
      const saved = await deviceStore.hubs.getServerDID(hubURL)
      if (saved != null && !pins.has(hubURL)) pins.set(hubURL, saved)
      if (input.resolveDID) await resolver.resolve({ hubURL, signal: input.signal })
      input.signal.throwIfAborted()
      lifetime.signal.throwIfAborted()
      let lease = leases.get(hubURL)
      if (lease == null) {
        const refusedAddresses = new Set<string>()
        let firstOpening = true
        let knownBeforeResolve = saved != null || input.hint != null
        let refreshAddress: string | undefined
        lease = registry.acquire({
          hubURL,
          hubStoreID: input.hubStoreID,
          localDID: params.identity.id,
          runtime: params.runtime,
          logger: params.logger,
          authenticatedHub: {
            identity: params.identity,
            crypto: params.crypto,
            requestTimeoutMs: params.requestTimeoutMs ?? HUB_REQUEST_TIMEOUT_MS,
            getHubDID: () => pins.get(hubURL),
            resolveHubDID: async (signal) => {
              if (firstOpening) knownBeforeResolve = saved != null || input.hint != null
              else if (pins.has(hubURL) || input.hint != null) knownBeforeResolve = true
              else {
                const deviceStore = await params.storage.device(params.storage.base)
                knownBeforeResolve = (await deviceStore.hubs.getServerDID(hubURL)) != null
              }
              firstOpening = false
              const did = await resolver.resolve({ hubURL, hint: input.hint, signal })
              pins.set(hubURL, did)
              return did
            },
            createTransport: (signal) => transport({ hubURL, signal, address: refreshAddress }),
            ...(addresses.hasResolver === false
              ? {}
              : {
                  candidates: async (signal: AbortSignal) => {
                    const refreshed = refreshAddress
                    refreshAddress = undefined
                    let candidates =
                      refreshed == null ? await addresses.dialAll(hubURL) : [refreshed]
                    signal.throwIfAborted()
                    const records = (await params.storage.device(params.storage.base)).hubs
                    const known = knownBeforeResolve
                    if (!known) candidates = candidates.slice(0, 1)
                    else {
                      const last = await records.getAddress(hubURL)
                      if (last != null && candidates.includes(last))
                        candidates = [last, ...candidates.filter((address) => address !== last)]
                    }
                    candidates.sort(
                      (a, b) => Number(refusedAddresses.has(a)) - Number(refusedAddresses.has(b)),
                    )
                    signal.throwIfAborted()
                    return candidates.map((address) => ({
                      address,
                      createTransport: (signal: AbortSignal) =>
                        transport({ hubURL, signal, address }),
                    }))
                  },
                  onCandidate: (address: string) => {
                    refusedAddresses.clear()
                    refreshAddress = undefined
                    void (async () => {
                      lifetime.signal.throwIfAborted()
                      const records = (await params.storage.device(params.storage.base)).hubs
                      lifetime.signal.throwIfAborted()
                      await records.setAddress({ hubURL, address })
                    })().catch((error) =>
                      params.logger?.warn('Hub address save failed', { hubURL, error }),
                    )
                  },
                }),
          },
          onAccessDenied: async ({ refusedDID, address }) => {
            if (refusedDID == null) return false
            let did: string
            try {
              did = await resolver.refresh({
                hubURL,
                refusedDID,
                address,
                expectedStoreID: lease?.connectionGate?.expectedStoreID ?? null,
                signal: lifetime.signal,
              })
            } catch (error) {
              lifetime.signal.throwIfAborted()
              if (HubClientErrors.isDirect(error, 'HUB_STORE_CHANGED') && address != null) {
                refusedAddresses.add(address)
                params.logger?.warn('Hub address belongs to another store', {
                  hubURL,
                  address,
                  error,
                })
                return false
              }
              throw error
            }
            lifetime.signal.throwIfAborted()
            pins.set(hubURL, did)
            if (did !== refusedDID) refreshAddress = address
            return did !== refusedDID
          },
        })
        leases.set(hubURL, lease)
        terminal.delete(hubURL)
        const owned = lease
        lease.events?.on('status', (status) => {
          events.fire('status', { hubURL: input.hubURL, status })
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
        await source({ hubURL, lease, signal: input.signal })
        await confirm(hubURL)
      }
      return lease
    },
    source,
    checkChains: async ({ hubURL, lease, signal }: HubLeaseParams) => {
      try {
        if (terminal.has(hubURL)) throw terminal.get(hubURL)
        if (lease.chain == null) throw new HubChainsUnsupportedError(hubURL)
        await raceSignal(
          lease.chain.info({
            chainID: toB64U(params.runtime.getRandomValues(new Uint8Array(32))),
          }),
          signal,
        )
      } catch (error) {
        signal.throwIfAborted()
        if (HubErrors.isDirect(error, 'NODE_UNKNOWN')) return
        if (isHubReply(error)) throw new HubChainsUnsupportedError(hubURL, { cause: error })
        throw error
      }
    },
    confirm,
    networkChanged: async (signal: AbortSignal) => {
      if (lifetime.signal.aborted || signal.aborted) return
      resolver.invalidate()
      await Promise.allSettled(
        [...leases.values()].map((lease) =>
          checkHubConnection(lease, AbortSignal.any([signal, lifetime.signal])),
        ),
      )
    },
    retry: async () => {
      await Promise.all(
        [...releasing].map(([hubURL, closing]) => (terminal.has(hubURL) ? closing : undefined)),
      )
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
      if (errors.length > 0) throw new ShutdownError('Hub shutdown failed', errors)
    },
  }
}

export type DeviceHubConnectionsEvents = {
  status: { hubURL: string; status: HubLikeEvent }
  identityChanged: { hubURL: string; previousDID: string; serverDID: string }
}

export type DeviceHubConnections = {
  events: EventsSource<DeviceHubConnectionsEvents>
  canonical: (url: string) => string
  setUses: (user: object | string, hubURLs: Array<string>) => void
  during: <TValue>(hubURL: string, fn: (user: object) => Promise<TValue>) => Promise<TValue>
  acquire: (input: {
    user: object
    hubURL: string
    hubStoreID?: string
    hint?: string
    resolveDID?: boolean
    signal: AbortSignal
  }) => Promise<ReconnectingDeviceHub>
  source: (params: HubLeaseParams) => Promise<LogSource>
  checkChains: (params: HubLeaseParams) => Promise<void>
  confirm: (hubURL: string) => Promise<void>
  networkChanged: (signal: AbortSignal) => Promise<void>
  retry: () => Promise<void>
  dispose: () => Promise<void>
}

type WaitForHubParams = { lease: ReconnectingDeviceHub; signal: AbortSignal; delay: number }
async function waitForHub({ lease, signal, delay }: WaitForHubParams): Promise<void> {
  const wake = defer<void>()
  const stop = lease.events?.on('status', (status) => {
    if (status.type === 'connected' || (status.type === 'disconnected' && status.error != null))
      wake.resolve()
  })
  const timer = setTimeout(() => wake.resolve(), delay)
  try {
    await raceSignal(wake.promise, signal)
  } finally {
    clearTimeout(timer)
    stop?.()
  }
}
