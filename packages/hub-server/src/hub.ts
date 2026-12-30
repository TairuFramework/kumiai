import type { ServerTransportOf } from '@enkaku/protocol'
import type {
  AccessRules,
  InvocationHook,
  ReplayOptions,
  ResourceLimits,
  Server,
  ServerParams,
} from '@enkaku/server'
import { serve } from '@enkaku/server'
import type { VerifyTokenHook } from '@kokuin/capability'
import type { CryptoOptions, Identity } from '@kokuin/token'
import type { HubProtocol, HubStore, WakeRegistry, WakeSender } from '@kumiai/hub-protocol'
import { hubProtocol } from '@kumiai/hub-protocol'
import { createRuntime, type Now, type Runtime } from '@sozai/runtime'

import type { AuthorizeHook } from './authorize.js'
import type { DiscoveryOptions } from './discovery.js'
import type {
  CreateHandlersParams,
  HubRateLimits,
  HubStoreErrorHook,
  KeyPackageFetchLimits,
} from './handlers.js'
import { createPolicyHandlers, createStoreErrorReporter } from './handlers.js'
import { HubClientRegistry } from './registry.js'
import { createTopicPolicy } from './topic-policy.js'
import { createWakeDispatcher } from './wake.js'

export const DEFAULT_HUB_ACCESS_RULES: AccessRules = {
  'hub/*': { allow: true },
}

export type HubPurgeOptions = {
  interval?: number
  olderThan?: number
  subscriptionOlderThan?: number
}

type SubscriptionReapingStore = HubStore & {
  purgeSubscriptions?: (params: { olderThan: number }) => Promise<Array<unknown>>
}

export type HubReplayOptions = Omit<ReplayOptions, 'enabled' | 'rejectStale'>

export type CreateHubParams = CryptoOptions & {
  runtime?: Runtime
  now?: Now
  monotonicNow?: Now
  transport: ServerTransportOf<HubProtocol>
  store: HubStore
  identity: Identity
  signReply?: ServerParams<HubProtocol>['signReply']
  accessRules?: AccessRules
  replay?: HubReplayOptions
  discovery?: DiscoveryOptions
  authorize?: AuthorizeHook
  verifyToken?: VerifyTokenHook
  onInvocation?: InvocationHook
  resolveAttribution?: CreateHandlersParams['resolveAttribution']
  rateLimits?: Partial<HubRateLimits>
  keyPackageFetchLimits?: Partial<KeyPackageFetchLimits>
  receiveAuthCacheTTL?: number
  onStoreError?: HubStoreErrorHook
  purge?: HubPurgeOptions | false
  limits?: Partial<ResourceLimits>
  wake?: {
    registry: WakeRegistry
    sender: WakeSender
    debounceMs?: number
  }
}

export type HubInstance = {
  registry: HubClientRegistry
  server: Server<HubProtocol>
  dispose(): Promise<void>
}

export function createHub(params: CreateHubParams): HubInstance {
  const runtime = params.runtime ?? createRuntime()
  const registry = new HubClientRegistry()
  const storeErrorReporter = createStoreErrorReporter(params.onStoreError)
  const policy = createTopicPolicy({
    serverDID: params.identity.id,
    store: params.store,
    registry,
    runtime,
    now: params.now,
    authorize: params.authorize,
    discovery: params.discovery,
    reportStoreError: storeErrorReporter,
  })
  const wakeDispatcher =
    params.wake == null
      ? undefined
      : createWakeDispatcher({
          canWake: policy.canWake,
          registry: params.wake.registry,
          sender: params.wake.sender,
          debounceMs: params.wake.debounceMs,
          onError: ({ did, error }) => storeErrorReporter({ method: 'wake', did, error }),
        })
  const handlers = createPolicyHandlers({
    policy,
    serverDID: params.identity.id,
    runtime,
    now: params.now,
    monotonicNow: params.monotonicNow,
    registry,
    store: params.store,
    storeID: params.store.storeID(),
    authorize: params.authorize,
    discovery: params.discovery,
    resolveAttribution: params.resolveAttribution,
    rateLimits: params.rateLimits,
    keyPackageFetchLimits: params.keyPackageFetchLimits,
    receiveAuthCacheTTL: params.receiveAuthCacheTTL,
    onStoreError: storeErrorReporter,
    wake:
      params.wake == null
        ? undefined
        : {
            registry: params.wake.registry,
            dispatcher: wakeDispatcher,
          },
  })
  const limits: Partial<ResourceLimits> = {
    ...params.limits,
    longLivedProcedures: [
      ...new Set([...(params.limits?.longLivedProcedures ?? []), 'hub/v1/receive']),
    ],
  }
  const server = serve<HubProtocol>({
    handlers,
    protocol: hubProtocol,
    transport: params.transport,
    identity: params.identity,
    crypto: params.crypto,
    signReply: params.signReply,
    accessRules: params.accessRules ?? DEFAULT_HUB_ACCESS_RULES,
    verifyToken: params.verifyToken,
    onInvocation: params.onInvocation,
    replay: { ...params.replay, enabled: true, rejectStale: true },
    limits,
  })
  let purgeTimer: ReturnType<typeof setInterval> | undefined
  const purgesInFlight = new Set<Promise<void>>()
  if (params.purge !== false) {
    const interval = params.purge?.interval ?? 3_600_000
    const olderThan = params.purge?.olderThan ?? 604_800
    const subscriptionOlderThan = Math.max(
      params.purge?.subscriptionOlderThan ?? 7_776_000,
      olderThan,
    )
    const store: SubscriptionReapingStore = params.store
    purgeTimer = setInterval(() => {
      const run = (async () => {
        try {
          await store.purge({ olderThan })
        } catch (error) {
          storeErrorReporter({ method: 'purge', error })
        }
        try {
          await store.purgeSubscriptions?.({ olderThan: subscriptionOlderThan })
        } catch (error) {
          storeErrorReporter({ method: 'purgeSubscriptions', error })
        }
      })()
      purgesInFlight.add(run)
      void run.finally(() => {
        purgesInFlight.delete(run)
      })
    }, interval)
  }

  let teardown: Promise<void> | undefined
  function stopBackground(): Promise<void> {
    teardown ??= (async () => {
      const wakeDisposed = wakeDispatcher?.dispose()
      if (purgeTimer != null) clearInterval(purgeTimer)
      await Promise.all(purgesInFlight)
      await wakeDisposed
    })()
    return teardown
  }
  let disposing: Promise<void> | undefined
  function dispose(): Promise<void> {
    disposing ??= (async () => {
      await stopBackground()
      await server.dispose()
    })()
    return disposing
  }
  void server.disposed.then(stopBackground)
  return { registry, server, dispose }
}
