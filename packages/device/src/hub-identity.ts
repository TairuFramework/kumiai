import { fetchHubInfo, type HubInfo, HubStoreChangedError } from '@kumiai/hub-client'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import { awaitSourceWork } from './hub-source.js'
import { canonicalHubURL } from './hub-url.js'
import type { HubRecordStore } from './records.js'

export type ResolveHubIdentityParams = { hubURL: string; hint?: string; signal?: AbortSignal }
export type RefreshHubIdentityParams = {
  hubURL: string
  refusedDID: string
  expectedStoreID: string | null
  signal?: AbortSignal
}
export type HubIdentityResolver = {
  resolve(params: ResolveHubIdentityParams): Promise<string>
  refresh(params: RefreshHubIdentityParams): Promise<string>
  dialURL(params: { hubURL: string; signal?: AbortSignal }): Promise<string>
}
export type CreateHubIdentityResolverParams = {
  records: () => Promise<HubRecordStore>
  readStoreID: (params: {
    hubURL: string
    serverDID: string
    signal?: AbortSignal
  }) => Promise<string>
  runtime: Runtime
  onChanged?: (change: { hubURL: string; previousDID: string; serverDID: string }) => void
  refreshIntervalMs?: number
  logger?: Logger
}

export function createHubIdentityResolver(
  params: CreateHubIdentityResolverParams,
): HubIdentityResolver {
  const pending = new Map<string, Promise<HubInfo>>()
  const failures = new Map<string, { error: unknown; at: number }>()
  const cached = new Map<string, { info: HubInfo; at: number }>()
  const lookup = (hubURL: string, refusedDID?: string): Promise<HubInfo> => {
    const running = pending.get(hubURL)
    if (running != null) return running
    const held = cached.get(hubURL)
    if (
      held != null &&
      held.info.did !== refusedDID &&
      params.runtime.monotonicNow() - held.at < (params.refreshIntervalMs ?? 10_000)
    )
      return Promise.resolve(held.info)
    const failed = failures.get(hubURL)
    if (
      failed != null &&
      params.runtime.monotonicNow() - failed.at < (params.refreshIntervalMs ?? 10_000)
    )
      return Promise.reject(failed.error)
    const work = fetchHubInfo({ hubURL, fetch: params.runtime.fetch }).then((info) => {
      cached.set(hubURL, { info, at: params.runtime.monotonicNow() })
      return info
    })
    pending.set(hubURL, work)
    void work.catch((error: unknown) => {
      failures.set(hubURL, { error, at: params.runtime.monotonicNow() })
    })
    const finish = () => {
      if (pending.get(hubURL) === work) pending.delete(hubURL)
    }
    void work.then(finish, finish)
    return work
  }
  const refresh = async (input: RefreshHubIdentityParams): Promise<string> => {
    input.signal?.throwIfAborted()
    const hubURL = canonicalHubURL(input.hubURL)
    const records = await params.records()
    const previousDID = await records.getServerDID(hubURL)
    let info: HubInfo
    try {
      info = await awaitSourceWork({ work: lookup(hubURL, input.refusedDID), signal: input.signal })
    } catch (error) {
      input.signal?.throwIfAborted()
      params.logger?.warn('Hub info lookup failed', { hubURL, error })
      if (previousDID != null) return previousDID
      throw error
    }
    if (info.did === previousDID) return previousDID
    const check = async (serverDID: string) => {
      const observedStoreID = await params.readStoreID({ hubURL, serverDID, signal: input.signal })
      if (input.expectedStoreID != null && observedStoreID !== input.expectedStoreID)
        throw new HubStoreChangedError({ expectedStoreID: input.expectedStoreID, observedStoreID })
      input.signal?.throwIfAborted()
    }
    await check(info.did)
    if (await records.setServerDID({ hubURL, expected: previousDID, serverDID: info.did })) {
      if (previousDID != null) params.onChanged?.({ hubURL, previousDID, serverDID: info.did })
      return info.did
    }
    const winner = await records.getServerDID(hubURL)
    if (winner == null) throw new Error('Hub identity compare-and-set lost without a winner')
    if (winner !== info.did) await check(winner)
    return winner
  }
  return {
    refresh,
    resolve: async (input) => {
      input.signal?.throwIfAborted()
      const hubURL = canonicalHubURL(input.hubURL)
      const records = await params.records()
      const stored = await records.getServerDID(hubURL)
      if (stored != null) return stored
      if (input.hint != null) return input.hint
      const info = await awaitSourceWork({ work: lookup(hubURL), signal: input.signal })
      input.signal?.throwIfAborted()
      if (await records.setServerDID({ hubURL, expected: null, serverDID: info.did }))
        return info.did
      const winner = await records.getServerDID(hubURL)
      if (winner == null) throw new Error('Missing hub identity')
      return winner
    },
    dialURL: async ({ hubURL: input, signal }) => {
      signal?.throwIfAborted()
      const hubURL = canonicalHubURL(input)
      const url = new URL(hubURL)
      if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return hubURL
      let info: HubInfo
      try {
        info = await awaitSourceWork({ work: lookup(hubURL), signal })
      } catch {
        signal?.throwIfAborted()
        return hubURL
      }
      const relay = info.protocols.relay
      if (relay == null) return hubURL
      const target = new URL(relay, hubURL)
      if (target.origin !== url.origin)
        throw new Error(`Relay origin ${target.origin} differs from hub origin ${url.origin}`)
      return canonicalHubURL(target.toString())
    },
  }
}
