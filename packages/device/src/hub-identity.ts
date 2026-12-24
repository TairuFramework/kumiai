import { normalizeDID } from '@kokuin/token'
import { fetchHubInfo, type HubInfo, HubStoreChangedError } from '@kumiai/hub-client'
import { CodedError } from '@sozai/error'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import { DeviceErrors } from './error-registry.js'
import { awaitSourceWork } from './hub-source.js'
import {
  assertHubDialAddress,
  createHubAddresses,
  type HubAddresses,
  isLoopbackHubURL,
} from './hub-url.js'
import type { HubRecordStore } from './records.js'

export type ResolveHubIdentityParams = { hubURL: string; hint?: string; signal?: AbortSignal }
export type RefreshHubIdentityParams = {
  hubURL: string
  refusedDID: string
  expectedDID?: string
  address?: string
  expectedStoreID: string | null
  signal?: AbortSignal
}
export type HubIdentityResolver = {
  invalidate(): void
  resolve(params: ResolveHubIdentityParams): Promise<string>
  refresh(params: RefreshHubIdentityParams): Promise<string>
  dialURL(params: { hubURL: string; address?: string; signal?: AbortSignal }): Promise<string>
}
export type CreateHubIdentityResolverParams = {
  signal?: AbortSignal
  addresses?: HubAddresses
  records: () => Promise<HubRecordStore>
  readStoreID: (params: {
    hubURL: string
    serverDID: string
    address?: string
    signal?: AbortSignal
  }) => Promise<string>
  runtime: Runtime
  onChanged?: (change: { hubURL: string; previousDID: string; serverDID: string }) => void
  refreshIntervalMs?: number
  logger?: Logger
}

export type HubIdentityUnverifiedErrorParams = {
  hubURL: string
  knownDID: string
  answeredDID: string
}

export class HubIdentityUnverifiedError extends CodedError {
  #hubURL: string
  #knownDID: string
  #answeredDID: string

  constructor(params: HubIdentityUnverifiedErrorParams) {
    super(
      DeviceErrors.params('HUB_IDENTITY_UNVERIFIED', {
        message: `Hub identity change at ${params.hubURL} cannot be verified over HTTP`,
      }),
    )
    this.name = 'HubIdentityUnverifiedError'
    this.#hubURL = params.hubURL
    this.#knownDID = params.knownDID
    this.#answeredDID = params.answeredDID
  }

  get hubURL(): string {
    return this.#hubURL
  }

  get knownDID(): string {
    return this.#knownDID
  }

  get answeredDID(): string {
    return this.#answeredDID
  }
}

type HubLookup = { info: HubInfo; dialURL: string }

export function createHubIdentityResolver(
  params: CreateHubIdentityResolverParams,
): HubIdentityResolver {
  const addresses = params.addresses ?? createHubAddresses()
  let network = new AbortController()
  const pending = new Map<string, Promise<HubLookup>>()
  const failures = new Map<string, { error: unknown; at: number }>()
  const cached = new Map<string, { result: HubLookup; at: number }>()
  const lookup = async (input: {
    hubURL: string
    refusedDID?: string
    dialURL?: string
  }): Promise<HubLookup> => {
    const started = network
    const { hubURL, refusedDID } = input
    const dialURL =
      input.dialURL == null
        ? await addresses.dial(hubURL)
        : assertHubDialAddress(addresses.canonical(input.dialURL))
    if (started !== network) return lookup(input)
    const key = JSON.stringify([hubURL, dialURL])
    const running = pending.get(key)
    if (running != null) return running
    const held = cached.get(key)
    if (
      held != null &&
      held.result.info.did !== refusedDID &&
      params.runtime.monotonicNow() - held.at < (params.refreshIntervalMs ?? 10_000)
    )
      return held.result
    const failed = failures.get(key)
    if (
      failed != null &&
      params.runtime.monotonicNow() - failed.at < (params.refreshIntervalMs ?? 10_000)
    )
      throw failed.error
    const work = (async () => {
      const signal =
        params.signal == null ? started.signal : AbortSignal.any([params.signal, started.signal])
      const info = await awaitSourceWork({
        work: fetchHubInfo({ hubURL: dialURL, fetch: params.runtime.fetch, signal }),
        signal,
      })
      const result = { info, dialURL }
      if (started === network) cached.set(key, { result, at: params.runtime.monotonicNow() })
      return result
    })()
    pending.set(key, work)
    void work.catch((error: unknown) => {
      if (started === network) failures.set(key, { error, at: params.runtime.monotonicNow() })
    })
    const finish = () => {
      if (pending.get(key) === work) pending.delete(key)
    }
    void work.then(finish, finish)
    return work
  }
  const lookupCurrent = async (hubURL: string): Promise<HubLookup> => {
    const started = network
    try {
      const result = await lookup({ hubURL })
      if (started === network) return result
    } catch (error) {
      if (started === network) throw error
    }
    params.signal?.throwIfAborted()
    return lookupCurrent(hubURL)
  }
  const refresh = async (input: RefreshHubIdentityParams): Promise<string> => {
    input.signal?.throwIfAborted()
    const started = network
    if (input.address != null) assertHubDialAddress(addresses.canonical(input.address))
    const hubURL = addresses.canonical(input.hubURL)
    const records = await params.records()
    const previousDID = await records.getServerDID(hubURL)
    let result: HubLookup
    try {
      result = await awaitSourceWork({
        work: lookup({ hubURL, refusedDID: input.refusedDID, dialURL: input.address }),
        signal: input.signal,
      })
    } catch (error) {
      input.signal?.throwIfAborted()
      params.signal?.throwIfAborted()
      if (started !== network) return refresh(input)
      params.logger?.warn('Hub info lookup failed', { hubURL, error })
      if (previousDID != null) return previousDID
      throw error
    }
    input.signal?.throwIfAborted()
    if (started !== network) return refresh(input)
    const { info } = result
    if (info.did === previousDID) return previousDID
    const dialled = new URL(result.dialURL)
    if (dialled.protocol === 'http:' && !isLoopbackHubURL(dialled)) {
      const knownDID = previousDID ?? input.refusedDID
      if (normalizeDID(info.did) !== normalizeDID(knownDID))
        throw new HubIdentityUnverifiedError({ hubURL, knownDID, answeredDID: info.did })
      return knownDID
    }
    if (input.expectedDID != null && normalizeDID(info.did) !== normalizeDID(input.expectedDID))
      throw DeviceErrors.create('HUB_IDENTITY_MISMATCH', {
        message: `Hub lookup identity differs from authenticated connection: ${hubURL}`,
      })
    const check = async (serverDID: string) => {
      const observedStoreID = await params.readStoreID({
        hubURL,
        serverDID,
        ...(input.address == null ? {} : { address: result.dialURL }),
        signal: input.signal,
      })
      if (input.expectedStoreID != null && observedStoreID !== input.expectedStoreID)
        throw new HubStoreChangedError({ expectedStoreID: input.expectedStoreID, observedStoreID })
      input.signal?.throwIfAborted()
    }
    try {
      await check(info.did)
    } catch (error) {
      input.signal?.throwIfAborted()
      if (started === network) throw error
    }
    if (started !== network) return refresh(input)
    if (await records.setServerDID({ hubURL, expected: previousDID, serverDID: info.did })) {
      if (previousDID != null) params.onChanged?.({ hubURL, previousDID, serverDID: info.did })
      return info.did
    }
    const winner = await records.getServerDID(hubURL)
    if (winner == null)
      throw DeviceErrors.create('HUB_IDENTITY_MISSING', {
        message: 'Hub identity compare-and-set lost without a winner',
      })
    if (winner !== info.did) await check(winner)
    return winner
  }
  const dialURL: HubIdentityResolver['dialURL'] = async (input) => {
    const { address, signal } = input
    signal?.throwIfAborted()
    const started = network
    const hubURL = addresses.canonical(input.hubURL)
    const dialled =
      address == null
        ? await addresses.dial(hubURL)
        : assertHubDialAddress(addresses.canonical(address))
    signal?.throwIfAborted()
    if (started !== network) return dialURL(input)
    const url = new URL(dialled)
    if (url.pathname !== '/' || url.search !== '') return dialled
    let info: HubInfo | undefined
    try {
      info = (await awaitSourceWork({ work: lookup({ hubURL, dialURL: dialled }), signal })).info
    } catch {
      signal?.throwIfAborted()
      params.signal?.throwIfAborted()
    }
    if (started !== network) return dialURL(input)
    const relay = info?.protocols.relay
    if (relay == null) return dialled
    const target = new URL(relay, dialled)
    if (target.origin !== url.origin)
      throw DeviceErrors.create('HUB_RELAY_REFUSED', {
        message: `Relay origin ${target.origin} differs from hub origin ${url.origin}`,
      })
    return addresses.canonical(target.toString())
  }
  return {
    invalidate: () => {
      const previous = network
      network = new AbortController()
      pending.clear()
      cached.clear()
      failures.clear()
      previous.abort()
    },
    refresh,
    resolve: async (input) => {
      input.signal?.throwIfAborted()
      const hubURL = addresses.canonical(input.hubURL)
      const records = await params.records()
      const stored = await records.getServerDID(hubURL)
      if (stored != null) return stored
      if (input.hint != null) return input.hint
      const { info } = await awaitSourceWork({
        work: lookupCurrent(hubURL),
        signal: input.signal,
      })
      input.signal?.throwIfAborted()
      if (await records.setServerDID({ hubURL, expected: null, serverDID: info.did }))
        return info.did
      const winner = await records.getServerDID(hubURL)
      if (winner == null)
        throw DeviceErrors.create('HUB_IDENTITY_MISSING', { message: 'Missing hub identity' })
      return winner
    },
    dialURL,
  }
}
