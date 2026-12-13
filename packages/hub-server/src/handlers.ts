import {
  type ChannelHandler,
  HandlerError,
  type ProcedureHandlers,
  type RequestHandler,
} from '@enkaku/server'
import { normalizeDID } from '@kokuin/token'
import type {
  FetchTopicResult,
  HubAttribution,
  HubProtocol,
  HubStore,
  StoredMessage,
  TopicBinding,
  WakeRegistry,
} from '@kumiai/hub-protocol'
import {
  AuthorizationDeniedError,
  HUB_ERROR_CODES,
  hubErrorCodeOf,
  InvalidPayloadError,
  InvalidStatementError,
  KeyPackageFetchLimitError,
  keyPackageDigest,
  MAX_TOPIC_PAGE_SIZE,
  NodeUnknownError,
  NotSubscribedError,
  ProofRequiredError,
  StaleViewError,
  TopicNotBoundError,
  wakeRecipientKeyProblem,
} from '@kumiai/hub-protocol'
import { fromB64, toB64 } from '@sozai/codec'
import { getLogger, getReporter } from '@sozai/log'
import type { Now } from '@sozai/runtime'

import {
  createChainLayer,
  type PublishAuthorization,
  type ReadAction,
  type ReadAuthorization,
} from './chain.js'
import { createChainCache } from './chain-cache.js'
import { createRateLimiter, type RateLimitConfig } from './rateLimit.js'
import { ReceiveCredit, ReceivePump } from './receive-pump.js'
import type { HubClientRegistry, LiveMessage } from './registry.js'
import type { WakeDispatcher } from './wake.js'

export type AuthorizeRequest =
  | {
      action: 'publish'
      did: string
      topicID: string
      retain: 'log' | 'mailbox'
      payloadSize: number
    }
  | { action: 'subscribe'; did: string; topicID: string; retention?: number }
  | { action: 'unsubscribe'; did: string; topicID: string }
  | { action: 'topic/fetch'; did: string; topicID: string }
  | { action: 'keypackage/upload'; did: string; count: number; lastResort?: boolean }
  | { action: 'keypackage/fetch'; did: string; targetDID: string; count: number }
  | { action: 'keypackage/status'; did: string }
  | { action: 'wake/register'; did: string; kind: string; expiresAt?: number }
  | { action: 'wake/unregister'; did: string }
  | { action: 'receive'; did: string }
  | { action: 'receive/deliver'; did: string; topicID: string }

export type AuthorizeDecision =
  | boolean
  | { allow: boolean; reason?: string; code?: string; retryAfterMs?: number }

export type AuthorizeHook = (
  req: AuthorizeRequest,
) => AuthorizeDecision | Promise<AuthorizeDecision>

function normalizeAuthorizeDecision(decision: AuthorizeDecision): {
  allow: boolean
  reason?: string
} {
  return typeof decision === 'boolean' ? { allow: decision } : decision
}

export type HubStoreErrorEvent =
  | { method: 'purge'; error: unknown }
  | { method: 'purgeSubscriptions'; error: unknown }
  | { method: 'fetchTopic'; did: string; error: unknown }
  | { method: 'receive'; did: string; error: unknown }
  | { method: 'ack'; did: string; error: unknown }
  | { method: 'fetchLastResortKeyPackage'; did: string; error: unknown }
  | { method: 'getSubscribers'; topicID: string; error: unknown }
  | { method: 'wake'; did: string; error: unknown }

export type HubStoreErrorHook = (event: HubStoreErrorEvent) => void

const WAKE_READ_ATTEMPTS = 3
const TOPIC_BATCH_SIZE = 16
const TOPIC_PAGE_BYTES = Math.floor(((16 * 1024 * 1024 - 64 * 1024) * 3) / 7)
const topicPageEncoder = new TextEncoder()

const STORE_ERROR_CONSEQUENCE: Record<HubStoreErrorEvent['method'], string> = {
  fetchTopic: 'A malformed bound frame was excluded from the fetch response.',
  fetchLastResortKeyPackage:
    'The fetch returned what the pool could serve, without the last-resort top-up. A read that ' +
    'keeps failing means the availability floor the last-resort slot exists to provide is absent, ' +
    'and joins fail downstream at the inviter with no signal here.',
  receive: 'The bound frame was not delivered. Reconnect retries pending frames.',
  ack:
    'The frame stays pending and the client re-acks on the next round. An ack that keeps failing ' +
    'redelivers every frame forever.',
  purge:
    'Retried on the next interval. A purge that keeps failing means the store grows without bound.',
  purgeSubscriptions:
    'Retried on the next interval. Persistent failure leaves stale subscriptions consuming storage and quota.',
  getSubscribers:
    'The frame is committed and queued, but the live push to connected subscribers was skipped: ' +
    'each of them stops receiving new frames until it reconnects. A getSubscribers that keeps ' +
    'failing means the hub has silently degraded from push to pull for every publish.',
  wake:
    'The offline device was not pinged for this frame. It still redelivers on the next reconnect ' +
    '(store-and-forward), so nothing is lost — but a wake that keeps failing means the device ' +
    'stays asleep until something else wakes it.',
}

const reportStoreError = getReporter(['kumiai', 'hub-server'], '@kumiai/hub-server')
const receiveLogger = getLogger(['kumiai', 'hub-server', 'receive'])

function subjectOf(event: HubStoreErrorEvent): string {
  switch (event.method) {
    case 'purge':
    case 'purgeSubscriptions':
      return ''
    case 'getSubscribers':
      return ` on topic ${event.topicID}`
    case 'fetchTopic':
    case 'receive':
    case 'ack':
    case 'fetchLastResortKeyPackage':
    case 'wake':
      return ` for ${event.did}`
  }
}

export function createStoreErrorReporter(
  onStoreError?: HubStoreErrorHook,
): (event: HubStoreErrorEvent) => void {
  return (event) => {
    if (onStoreError == null) {
      reportStoreError(
        `HubStore.${event.method} failed${subjectOf(event)}. ` +
          `${STORE_ERROR_CONSEQUENCE[event.method]} Wire \`onStoreError\` to handle this.`,
        event.error,
      )
      return
    }
    try {
      onStoreError(event)
    } catch {}
  }
}

export type HubRateLimits = {
  perDID: RateLimitConfig
  perTopic: RateLimitConfig
}

export const DEFAULT_RATE_LIMITS: HubRateLimits = {
  perDID: { rate: 20, burst: 50 },
  perTopic: { rate: 100, burst: 200 },
}

export type KeyPackageFetchLimits = {
  maxCount: number
  maxRequests: number
  maxPerTargetConsumed: number
  windowMs: number
}

export const DEFAULT_KEYPACKAGE_FETCH_LIMITS: KeyPackageFetchLimits = {
  maxCount: 10,
  maxRequests: 30,
  maxPerTargetConsumed: 60,
  windowMs: 60_000,
}

export const DEFAULT_RECEIVE_BUFFER_LIMIT = 256

export const DEFAULT_RECEIVE_AUTH_CACHE_TTL = 5000

export const DEFAULT_RECEIVE_WINDOW = 256

export const DEFAULT_RECEIVE_WINDOW_BYTES = 512 * 1024

export const DEFAULT_RECEIVE_ACK_TIMEOUT = 15_000

export type CreateHandlersParams = {
  serverDID: string
  now?: Now
  monotonicNow?: Now
  registry: HubClientRegistry
  store: HubStore
  storeID?: Promise<string>
  authorize?: AuthorizeHook
  resolveAttribution?: (params: {
    message: unknown
    senderDID: string
  }) => HubAttribution | undefined | Promise<HubAttribution | undefined>
  rateLimits?: Partial<HubRateLimits>
  keyPackageFetchLimits?: Partial<KeyPackageFetchLimits>
  receiveBufferLimit?: number
  receiveWindow?: number
  receiveWindowBytes?: number
  receiveAckTimeout?: number
  receiveAuthCacheTTL?: number
  onStoreError?: HubStoreErrorHook
  wake?: {
    registry: WakeRegistry
    dispatcher?: WakeDispatcher
    schedule?: (run: () => Promise<void>) => void
  }
}

function getClientDID(ctx: { message: { payload: Record<string, unknown> } }): string {
  const iss = ctx.message.payload.iss
  if (typeof iss !== 'string' || iss.length === 0) {
    throw new Error('Unauthenticated message: missing verified issuer DID')
  }
  return normalizeDID(iss)
}

function rethrowAsHandlerError(error: unknown): never {
  const code = hubErrorCodeOf(error)
  if (code != null) {
    throw new HandlerError({
      code,
      message: error instanceof Error ? error.message : code,
      cause: error,
    })
  }
  throw error
}

function decodeRequiredStatement(value: string): Uint8Array {
  try {
    return fromB64(value)
  } catch (cause) {
    throw new InvalidStatementError('Invalid base64 statement', { cause })
  }
}

function decodeStatement(value?: string): Uint8Array | undefined {
  return value === undefined ? undefined : decodeRequiredStatement(value)
}

function resolveReceiveAuthCacheTTL(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_RECEIVE_AUTH_CACHE_TTL
  }
  return value
}

type ReceiveFrame = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  logPosition?: string
  node?: string
  transition?: { rotation: string; handover?: string; delegation?: string }
}

function encodeTransition(transition: StoredMessage['transition']): ReceiveFrame['transition'] {
  if (transition === undefined) return undefined
  return {
    rotation: toB64(transition.rotation),
    ...(transition.handover === null ? {} : { handover: toB64(transition.handover) }),
    ...(transition.delegation === null ? {} : { delegation: toB64(transition.delegation) }),
  }
}

function toReceiveFrame(message: StoredMessage): ReceiveFrame {
  return {
    sequenceID: message.sequenceID,
    senderDID: message.senderDID,
    topicID: message.topicID,
    payload: toB64(message.payload),
    ...(message.nodeID != null ? { node: message.nodeID } : {}),
    ...(message.logPosition != null ? { logPosition: message.logPosition } : {}),
    ...(message.transition === undefined
      ? {}
      : { transition: encodeTransition(message.transition) }),
  }
}

export function createHandlers(params: CreateHandlersParams): ProcedureHandlers<HubProtocol> {
  const { store, registry } = params
  const storeID = (params.storeID ?? store.storeID()).then((id) => {
    if (typeof id !== 'string' || id.length === 0) throw new Error('Invalid hub store identity')
    return id
  })
  void storeID.catch(() => {})
  const cache = createChainCache({ store })
  const chain = createChainLayer({
    store,
    cache,
    serverDID: params.serverDID,
    onProved: ({ did, chainID }) => registry.onProved(did, chainID),
    now: params.now ?? (() => Math.floor(Date.now() / 1000)),
  })
  const monotonicNow = params.monotonicNow ?? (() => performance.now())
  const authorize: AuthorizeHook = params.authorize ?? (() => true)
  const rateLimits: HubRateLimits = {
    perDID: { ...DEFAULT_RATE_LIMITS.perDID, ...params.rateLimits?.perDID },
    perTopic: { ...DEFAULT_RATE_LIMITS.perTopic, ...params.rateLimits?.perTopic },
  }
  const didLimiter = createRateLimiter(rateLimits.perDID, monotonicNow)
  const topicLimiter = createRateLimiter(rateLimits.perTopic, monotonicNow)
  const receiveBufferLimit = params.receiveBufferLimit ?? DEFAULT_RECEIVE_BUFFER_LIMIT
  const receiveAuthCacheTTL = resolveReceiveAuthCacheTTL(params.receiveAuthCacheTTL)
  const receiveWindow = Math.max(1, params.receiveWindow ?? DEFAULT_RECEIVE_WINDOW)
  const receiveWindowBytes = params.receiveWindowBytes ?? DEFAULT_RECEIVE_WINDOW_BYTES
  const receiveAckTimeout = params.receiveAckTimeout ?? DEFAULT_RECEIVE_ACK_TIMEOUT
  const storeErrorReporter = createStoreErrorReporter(params.onStoreError)
  const wakeDispatcher = params.wake?.dispatcher

  const fetchLimits: KeyPackageFetchLimits = {
    ...DEFAULT_KEYPACKAGE_FETCH_LIMITS,
    ...params.keyPackageFetchLimits,
  }
  const fetchWindows = new Map<string, { count: number; resetAt: number }>()

  function assertKeyPackageFetchAllowed(requesterDID: string): void {
    const now = monotonicNow()
    if (fetchWindows.size > 1024) {
      for (const [did, window] of fetchWindows) {
        if (window.resetAt <= now) {
          fetchWindows.delete(did)
        }
      }
    }
    const window = fetchWindows.get(requesterDID)
    if (window == null || window.resetAt <= now) {
      fetchWindows.set(requesterDID, { count: 1, resetAt: now + fetchLimits.windowMs })
      return
    }
    if (window.count >= fetchLimits.maxRequests) {
      throw new KeyPackageFetchLimitError('Key package fetch rate limit exceeded')
    }
    window.count++
  }

  const targetWindows = new Map<string, { count: number; resetAt: number }>()

  function assertTargetConsumptionAllowed(targetDID: string, amount: number): void {
    const now = monotonicNow()
    if (targetWindows.size > 1024) {
      for (const [did, window] of targetWindows) {
        if (window.resetAt <= now) targetWindows.delete(did)
      }
    }
    const window = targetWindows.get(targetDID)
    if (window == null || window.resetAt <= now) {
      if (amount > fetchLimits.maxPerTargetConsumed) {
        throw new KeyPackageFetchLimitError(
          `Key package consumption limit exceeded for target ${targetDID}`,
        )
      }
      targetWindows.set(targetDID, { count: amount, resetAt: now + fetchLimits.windowMs })
      return
    }
    if (window.count + amount > fetchLimits.maxPerTargetConsumed) {
      throw new KeyPackageFetchLimitError(
        `Key package consumption limit exceeded for target ${targetDID}`,
      )
    }
    window.count += amount
  }

  async function authorizeRead(params: {
    requireBound?: string
    node?: string
    action: ReadAction
    did: string
    topicID: string
    proof?: string
    binding?: TopicBinding | null
    rateLimitMessage?: string
  }): Promise<ReadAuthorization> {
    try {
      const binding =
        params.binding === undefined ? await cache.binding(params.topicID) : params.binding
      if ((binding !== null || params.requireBound !== undefined) && params.rateLimitMessage)
        consumeDID(params.did, params.rateLimitMessage)
      if (params.requireBound !== undefined && binding?.chainID !== params.requireBound)
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      return await chain.authorizeRead({
        requireBound: params.requireBound,
        binding,
        action: params.action,
        node: params.node,
        did: params.did,
        topicID: params.topicID,
        get proof() {
          return decodeStatement(params.proof)
        },
      })
    } catch (error) {
      rethrowAsHandlerError(error)
    }
  }

  function consumeDID(did: string, message = 'Request rate limit exceeded for DID'): void {
    if (!didLimiter.tryConsume(did))
      throw new HandlerError({
        code: HUB_ERROR_CODES.rateLimited,
        message,
      })
  }

  return {
    'hub/v1/info': (async (ctx) => {
      consumeDID(getClientDID(ctx), 'Info rate limit exceeded for DID')
      return { storeID: await storeID }
    }) as RequestHandler<HubProtocol, 'hub/v1/info'>,
    'hub/v1/chain/register': (async (ctx) => {
      try {
        consumeDID(getClientDID(ctx))
        return await chain.register({
          did: getClientDID(ctx),
          genesisKey: decodeRequiredStatement(ctx.param.genesisKey),
          genesis: decodeRequiredStatement(ctx.param.genesis),
        })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/chain/register'>,
    'hub/v1/chain/bind': (async (ctx) => {
      try {
        consumeDID(getClientDID(ctx))
        return await chain.bind({ ...ctx.param, did: getClientDID(ctx) })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/chain/bind'>,
    'hub/v1/chain/prove': (async (ctx) => {
      try {
        consumeDID(getClientDID(ctx))
        return await chain.prove({
          did: getClientDID(ctx),
          proof: decodeRequiredStatement(ctx.param.proof),
        })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/chain/prove'>,
    'hub/v1/chain/info': (async (ctx) => {
      consumeDID(getClientDID(ctx))
      try {
        return await chain.info({ ...ctx.param, did: getClientDID(ctx) })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/chain/info'>,
    'hub/v1/chain/control': (async (ctx) => {
      consumeDID(getClientDID(ctx))
      try {
        return await chain.control({ statement: decodeRequiredStatement(ctx.param.statement) })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/chain/control'>,
    'hub/v1/publish': (async (ctx) => {
      const { topicID, payload } = ctx.param
      const senderDID = getClientDID(ctx)
      let authorization: PublishAuthorization
      try {
        const binding = await cache.binding(topicID)
        if (ctx.param.node !== undefined && binding?.kind !== 'member')
          throw new InvalidStatementError('Node requires a member topic')
        const replay = await chain.findReplay({
          binding,
          did: senderDID,
          topicID,
          publishID: ctx.param.publishID,
          get rotation() {
            return decodeStatement(ctx.param.rotation)
          },
        })
        if (replay !== null) return { sequenceID: replay }
        if (binding !== null) {
          consumeDID(senderDID, 'Publish rate limit exceeded for DID')
          if (!topicLimiter.tryConsume(topicID))
            throw new HandlerError({
              code: HUB_ERROR_CODES.rateLimited,
              message: 'Publish rate limit exceeded for topic',
            })
        }
        authorization = await chain.authorizePublish({
          node: ctx.param.node,
          binding,
          did: senderDID,
          topicID,
          publishID: ctx.param.publishID,
          expectedHead: ctx.param.expectedHead,
          retain: ctx.param.retain,
          get rotation() {
            return decodeStatement(ctx.param.rotation)
          },
          get handover() {
            return decodeStatement(ctx.param.handover)
          },
          get delegation() {
            return decodeStatement(ctx.param.delegation)
          },
          get proof() {
            return decodeStatement(ctx.param.proof)
          },
        })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
      let payloadBytes: Uint8Array
      try {
        payloadBytes = fromB64(payload)
      } catch (error) {
        rethrowAsHandlerError(
          new InvalidPayloadError(
            error instanceof Error ? error.message : 'Invalid base64 payload encoding',
          ),
        )
      }
      const retain =
        authorization.bound && authorization.chain.kind === 'rotation' ? 'log' : ctx.param.retain
      const decision = normalizeAuthorizeDecision(
        authorization.bound ||
          (await authorize({
            action: 'publish',
            did: senderDID,
            topicID,
            retain: retain ?? 'mailbox',
            payloadSize: payloadBytes.length,
          })),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: 'EK02',
          message: decision.reason ?? 'Not authorized to publish to topic',
        })
      }
      if (!authorization.bound) {
        consumeDID(senderDID, 'Publish rate limit exceeded for DID')
        if (!topicLimiter.tryConsume(topicID))
          throw new HandlerError({
            code: HUB_ERROR_CODES.rateLimited,
            message: 'Publish rate limit exceeded for topic',
          })
      }
      let sequenceID: string
      let nodeID: string | null
      let deduped: boolean
      try {
        const attribution = (await params.resolveAttribution?.({
          message: ctx.message,
          senderDID,
        })) ?? {
          account: senderDID,
          actor: senderDID,
          via: 'direct',
        }
        const result = await store.publish({
          senderDID,
          attribution,
          topicID,
          payload: payloadBytes,
          retain,
          ...(authorization.bound ? { chain: authorization.chain } : {}),
          ...('expectedHead' in ctx.param ? { expectedHead: ctx.param.expectedHead } : {}),
          publishID: ctx.param.publishID,
        })
        sequenceID = result.sequenceID
        nodeID = result.nodeID
        deduped = result.deduped
      } catch (error) {
        rethrowAsHandlerError(error)
      }

      if (!deduped) {
        const logPosition = retain === 'log' ? { logPosition: sequenceID } : {}
        let subscribers: Array<string>
        try {
          subscribers = await store.getSubscribers({ topicID })
        } catch (error) {
          storeErrorReporter({ method: 'getSubscribers', topicID, error })
          return { sequenceID }
        }
        for (const recipientDID of subscribers) {
          if (recipientDID === senderDID) continue
          const client = registry.getClient(recipientDID)
          if (client?.sendMessage != null) {
            client.sendMessage({
              sequenceID,
              senderDID,
              topicID,
              payload: payloadBytes,
              nodeID,
              ...(authorization.bound ? { chainID: authorization.chain.chainID } : {}),
              ...logPosition,
            })
          } else if (wakeDispatcher != null) {
            const run = async () => {
              try {
                if (authorization.bound && authorization.chain.kind !== 'rendezvous') {
                  for (let attempt = 0; attempt < WAKE_READ_ATTEMPTS; attempt++) {
                    const allowed = await authorizeRead({
                      action: 'receive/deliver',
                      did: recipientDID,
                      topicID,
                    })
                    if (allowed.kind !== 'bound') return
                    try {
                      const pending = await store.fetchPending({
                        recipientDID,
                        chainID: allowed.read.chainID,
                        expect: allowed.read.expect,
                        from: sequenceID,
                        limit: 1,
                      })
                      if (!pending.messages.some((message) => message.sequenceID === sequenceID))
                        return
                      break
                    } catch (error) {
                      storeErrorReporter({ method: 'wake', did: recipientDID, error })
                      if (!(error instanceof StaleViewError) || attempt + 1 === WAKE_READ_ATTEMPTS)
                        return
                    }
                  }
                }
                wakeDispatcher.notify({ did: recipientDID, topicID, sequenceID })
              } catch (error) {
                storeErrorReporter({ method: 'wake', did: recipientDID, error })
              }
            }
            if (params.wake?.schedule != null) params.wake.schedule(run)
            else void run()
          }
        }
      }

      return { sequenceID }
    }) as RequestHandler<HubProtocol, 'hub/v1/publish'>,
    'hub/v1/subscribe': (async (ctx) => {
      const { topicID, retention } = ctx.param
      const clientDID = getClientDID(ctx)
      const allowed = await authorizeRead({
        action: 'subscribe',
        requireBound: ctx.param.requireBound,
        did: clientDID,
        topicID,
        proof: ctx.param.proof,
        rateLimitMessage: 'Subscribe rate limit exceeded for DID',
      })
      if (allowed.kind === 'denied')
        rethrowAsHandlerError(new ProofRequiredError('Chain proof required'))
      const decision = normalizeAuthorizeDecision(
        allowed.kind === 'unbound'
          ? await authorize({ action: 'subscribe', did: clientDID, topicID, retention })
          : true,
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to subscribe to topic',
        })
      }
      if (allowed.kind === 'unbound') consumeDID(clientDID, 'Subscribe rate limit exceeded for DID')
      try {
        const generation = await store.subscribe({
          requireBound: ctx.param.requireBound,
          subscriberDID: clientDID,
          topicID,
          retention,
          ...('binding' in allowed ? { chain: allowed.binding } : {}),
        })
        return { subscribed: true, generation }
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/subscribe'>,
    'hub/v1/topic/fetch': (async (ctx) => {
      if (ctx.param.node !== undefined && ctx.param.liveHead === true)
        rethrowAsHandlerError(new InvalidPayloadError('Live head has no node selector'))
      const { topicID, after, limit = MAX_TOPIC_PAGE_SIZE } = ctx.param
      const subscriberDID = getClientDID(ctx)
      let allowed = await authorizeRead({
        action: ctx.param.liveHead ? 'liveHead' : 'topic/fetch',
        requireBound: ctx.param.requireBound,
        did: subscriberDID,
        topicID,
        node: ctx.param.node,
        proof: ctx.param.proof,
        rateLimitMessage: 'Fetch rate limit exceeded for DID',
      })
      if (allowed.kind === 'denied')
        rethrowAsHandlerError(new ProofRequiredError('Chain proof required'))
      const decision = normalizeAuthorizeDecision(
        allowed.kind === 'unbound'
          ? await authorize({ action: 'topic/fetch', did: subscriberDID, topicID })
          : true,
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to fetch topic',
        })
      }
      for (let attempt = 0; ; attempt++) {
        try {
          const messages: Array<{
            sequenceID: string
            senderDID: string
            topicID: string
            payload: string
            node?: string
            transition?: { rotation: string; handover?: string; delegation?: string }
          }> = []
          let metadata: FetchTopicResult | undefined
          let gap = false
          let bytes = 0
          let cursor = after
          while (messages.length < limit) {
            const batchLimit = Math.min(TOPIC_BATCH_SIZE, limit - messages.length)
            let result: FetchTopicResult
            try {
              result = await store.fetchTopic({
                requireBound: ctx.param.requireBound,
                expectedBinding: allowed.kind === 'unbound' ? null : allowed.binding,
                subscriberDID,
                topicID,
                after: cursor,
                limit: batchLimit,
                ...(allowed.kind === 'bound' ? { read: allowed.read } : {}),
                ...(allowed.kind === 'liveHead'
                  ? {
                      liveHead: {
                        chainID: allowed.binding.chainID,
                        node: allowed.node,
                        expect: allowed.expect,
                      },
                    }
                  : {}),
              })
            } catch (error) {
              if (
                messages.length === 0 ||
                !(error instanceof StaleViewError || error instanceof NotSubscribedError)
              )
                throw error
              if (error instanceof StaleViewError) {
                const binding = await store.getTopicBinding({ topicID })
                if (
                  ctx.param.requireBound !== undefined &&
                  binding?.chainID !== ctx.param.requireBound
                )
                  throw new TopicNotBoundError('Topic is not bound to the expected chain', {
                    cause: error,
                  })
                const sameBinding =
                  allowed.kind === 'unbound'
                    ? binding === null
                    : binding?.chainID === allowed.binding.chainID &&
                      binding?.kind === allowed.binding.kind
                if (!sameBinding)
                  throw new AuthorizationDeniedError('Topic binding changed during fetch', {
                    cause: error,
                  })
                const refreshed = await authorizeRead({
                  action: 'topic/fetch',
                  requireBound: ctx.param.requireBound,
                  did: subscriberDID,
                  topicID,
                  node: ctx.param.node,
                  binding,
                })
                const visible = refreshed.kind === 'unbound' || refreshed.kind === 'bound'
                if (!visible)
                  throw new AuthorizationDeniedError('Chain read no longer authorised', {
                    cause: error,
                  })
              }
              break
            }
            if (metadata == null) gap = result.gap
            else if (result.gap) break
            if (result.messages.length === 0) {
              metadata ??= result
              break
            }
            const envelopeBytes = topicPageEncoder.encode(
              JSON.stringify({ messages: [], head: result.head, oldest: result.oldest, gap }),
            ).byteLength
            for (const message of result.messages) {
              if (
                allowed.kind === 'bound' &&
                allowed.binding.kind !== 'rendezvous' &&
                message.nodeID == null
              ) {
                storeErrorReporter({
                  method: 'fetchTopic',
                  did: subscriberDID,
                  error: new NodeUnknownError('Missing bound frame node'),
                })
                cursor = message.sequenceID
                metadata ??= result
                continue
              }
              const encoded = {
                sequenceID: message.sequenceID,
                senderDID: message.senderDID,
                topicID: message.topicID,
                payload: toB64(message.payload),
                ...(message.nodeID != null ? { node: message.nodeID } : {}),
                ...(message.transition === undefined
                  ? {}
                  : { transition: encodeTransition(message.transition) }),
              }
              const size = topicPageEncoder.encode(JSON.stringify(encoded)).byteLength + 1
              if (messages.length > 0 && bytes + size + envelopeBytes > TOPIC_PAGE_BYTES) {
                return {
                  messages,
                  head: metadata?.head ?? result.head,
                  oldest: metadata?.oldest ?? result.oldest,
                  gap,
                }
              }
              messages.push(encoded)
              bytes += size
              cursor = message.sequenceID
              metadata = result
            }
            if (cursor === result.head || result.messages.length < batchLimit) break
          }
          return { messages, head: metadata?.head ?? null, oldest: metadata?.oldest ?? null, gap }
        } catch (error) {
          if (error instanceof StaleViewError) {
            if (attempt === 1)
              rethrowAsHandlerError(new AuthorizationDeniedError('Chain view changed during fetch'))
            const binding = await store.getTopicBinding({ topicID })
            if (ctx.param.requireBound !== undefined && binding?.chainID !== ctx.param.requireBound)
              rethrowAsHandlerError(
                new TopicNotBoundError('Topic is not bound to the expected chain', {
                  cause: error,
                }),
              )
            if (
              allowed.kind !== 'unbound' &&
              (binding?.chainID !== allowed.binding.chainID ||
                binding?.kind !== allowed.binding.kind)
            )
              rethrowAsHandlerError(
                new AuthorizationDeniedError('Topic binding changed during fetch'),
              )
            allowed = await authorizeRead({
              action: ctx.param.liveHead ? 'liveHead' : 'topic/fetch',
              requireBound: ctx.param.requireBound,
              binding,
              did: subscriberDID,
              topicID,
              node: ctx.param.node,
            })
            if (allowed.kind !== 'bound' && allowed.kind !== 'liveHead')
              rethrowAsHandlerError(new AuthorizationDeniedError('Chain read no longer authorised'))
            continue
          }
          rethrowAsHandlerError(error)
        }
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/topic/fetch'>,
    'hub/v1/unsubscribe': (async (ctx) => {
      const { topicID, expectedGeneration } = ctx.param
      const clientDID = getClientDID(ctx)
      if (!didLimiter.tryConsume(clientDID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Unsubscribe rate limit exceeded for DID',
        })
      }
      try {
        const unsubscribed = await store.unsubscribe({
          subscriberDID: clientDID,
          topicID,
          expectedGeneration,
        })
        return { unsubscribed: expectedGeneration == null || unsubscribed }
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/unsubscribe'>,
    'hub/v1/receive': (async (ctx) => {
      const clientDID = getClientDID(ctx)
      const { after } = ctx.param ?? {}

      const connectDecision = normalizeAuthorizeDecision(
        await authorize({ action: 'receive', did: clientDID }),
      )
      if (!connectDecision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: connectDecision.reason ?? 'Not authorized to receive',
        })
      }

      registry.register(clientDID)

      const authCache = new Map<string, { allow: boolean; expiresAt: number }>()
      const gate = async (
        topicID: string,
        binding: TopicBinding | null | undefined,
      ): Promise<boolean> => {
        const allowed = await authorizeRead({
          action: 'receive/deliver',
          did: clientDID,
          topicID,
          binding,
        })
        if (allowed.kind !== 'unbound') return false
        const key = `${clientDID} ${topicID}`
        const now = monotonicNow()
        const cached = authCache.get(key)
        if (cached != null && cached.expiresAt > now) return cached.allow
        const decision = normalizeAuthorizeDecision(
          await authorize({ action: 'receive/deliver', did: clientDID, topicID }),
        )
        if (receiveAuthCacheTTL > 0) {
          authCache.set(key, {
            allow: decision.allow,
            expiresAt: monotonicNow() + receiveAuthCacheTTL,
          })
        }
        return decision.allow
      }

      const writer = ctx.writable.getWriter()
      const reader = ctx.readable.getReader()

      let receiveToken: symbol | undefined

      let phase: 'draining' | 'live' = 'draining'
      const liveBuffer: Array<{ frame: ReceiveFrame; binding: TopicBinding | null | undefined }> =
        []
      const startupDelivered = new Set<string>()
      let pending = 0
      let tornDown = false
      let writeChain: Promise<void> = Promise.resolve()

      const inFlight = new Map<string, number>()
      const credit = new ReceiveCredit({
        frames: receiveWindow,
        bytes: receiveWindowBytes,
        timeout: receiveAckTimeout,
        onTimeout: () => {
          const bytes = [...inFlight.values()].reduce((sum, value) => sum + value, 0)
          receiveLogger.warn(
            'receive ack timeout for {recipientDID}: released {frames} frames ({bytes} bytes) after {timeoutMs} ms',
            { recipientDID: clientDID, frames: inFlight.size, bytes, timeoutMs: receiveAckTimeout },
          )
          const reservations = [...inFlight.values()]
          inFlight.clear()
          for (const bytes of reservations) credit.release(bytes)
        },
      })
      function release(sequenceIDs: Array<string>): void {
        const acked = new Set(sequenceIDs)
        let last: string | undefined
        for (const id of inFlight.keys()) {
          if (acked.has(id)) last = id
        }
        if (last === undefined) return
        for (const [id, bytes] of inFlight) {
          inFlight.delete(id)
          credit.release(bytes)
          if (id === last) break
        }
      }
      const pumps = new Map<string, ReceivePump>()
      function pumpFor(chainID: string): ReceivePump {
        let pump = pumps.get(chainID)
        if (pump == null) {
          pump = new ReceivePump({
            store,
            cache,
            did: clientDID,
            chainID,
            credit,
            finish,
            active: () => !tornDown,
            bytes: (message) => frameBytes(toReceiveFrame(message)),
            write: async (message, bytes) => {
              if (tornDown) return
              inFlight.set(message.sequenceID, bytes)
              try {
                await writer.write(toReceiveFrame(message))
              } catch {
                finish()
              }
            },
            report: (error) => storeErrorReporter({ method: 'receive', did: clientDID, error }),
          })
          pumps.set(chainID, pump)
        }
        return pump
      }
      function frameBytes(frame: ReceiveFrame): number {
        return (
          frame.payload.length +
          frame.senderDID.length +
          frame.topicID.length +
          (frame.node?.length ?? 0) +
          256 +
          (frame.transition?.rotation.length ?? 0) +
          (frame.transition?.handover?.length ?? 0) +
          (frame.transition?.delegation?.length ?? 0)
        )
      }

      let resolveDone: () => void = () => {}
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve
      })

      function logUnackedFrames(): void {
        if (inFlight.size === 0) return
        receiveLogger.debug(
          'receive stream ended for {recipientDID} with {frames} frames ({bytes} bytes) unacked',
          {
            recipientDID: clientDID,
            frames: inFlight.size,
            bytes: [...inFlight.values()].reduce((sum, bytes) => sum + bytes, 0),
          },
        )
      }

      function finish(): void {
        if (tornDown) return
        logUnackedFrames()
        tornDown = true
        startupDelivered.clear()
        inFlight.clear()
        credit.close()
        if (receiveToken != null)
          registry.releaseReceiveWriter({ did: clientDID, token: receiveToken })
        registry.unregisterIfIdle(clientDID)
        reader.cancel().catch(() => {})
        writer.abort(new Error('receive channel torn down')).catch(() => {})
        resolveDone()
      }

      function pushWrite({
        frame,
        binding,
      }: {
        frame: ReceiveFrame
        binding: TopicBinding | null | undefined
      }): void {
        if (tornDown || startupDelivered.has(frame.sequenceID)) return
        pending++
        if (pending > receiveBufferLimit) {
          finish()
          return
        }
        writeChain = writeChain.then(async () => {
          if (tornDown) return
          try {
            if (startupDelivered.has(frame.sequenceID)) return
            const bytes = frameBytes(frame)
            if (!(await credit.acquire(bytes))) return
            if (tornDown) return
            await writer.ready
            if (!(await gate(frame.topicID, binding))) {
              credit.release(bytes)
              return
            }
            if (tornDown) return
            inFlight.set(frame.sequenceID, bytes)
            await writer.write(frame)
            if (!tornDown && phase === 'draining') startupDelivered.add(frame.sequenceID)
          } catch {
            finish()
          } finally {
            pending--
          }
        })
      }

      const onLive = (message: LiveMessage): void => {
        if (tornDown) return
        if (message.chainID != null) {
          pumpFor(message.chainID).trigger()
          return
        }
        const frame = toReceiveFrame(message)
        if (phase === 'draining') {
          if (liveBuffer.length >= receiveBufferLimit) {
            finish()
            return
          }
          liveBuffer.push({ frame, binding: undefined })
        } else {
          pushWrite({ frame, binding: undefined })
        }
      }

      void (async () => {
        while (true) {
          let result: { done: boolean; value?: { ack?: Array<string> } }
          try {
            result = await reader.read()
          } catch {
            break
          }
          if (result.done) break
          const ack = result.value?.ack
          if (ack != null) {
            release(ack)
            try {
              await store.ack({ recipientDID: clientDID, sequenceIDs: ack })
              for (const pump of pumps.values()) pump.acknowledged(ack)
            } catch (error) {
              storeErrorReporter({ method: 'ack', did: clientDID, error })
            }
          }
        }
      })()

      try {
        const { token, evicted } = registry.bindReceiveWriter({
          did: clientDID,
          writer: onLive,
          endReceive: finish,
          onProved: (chainID) => pumpFor(chainID).proved(),
        })
        receiveToken = token
        evicted?.()
        params.wake?.dispatcher?.online(clientDID)

        if (ctx.signal.aborted) {
          finish()
        } else {
          ctx.signal.addEventListener('abort', finish, { once: true })
        }

        for (const chainID of await store.listPendingChains({ recipientDID: clientDID })) {
          if (!tornDown) pumpFor(chainID).trigger()
        }

        let cursor: string | null | undefined = after
        while (!tornDown) {
          const result = await store.fetch({
            recipientDID: clientDID,
            unboundOnly: true,
            after: cursor ?? undefined,
            limit: 50,
          })
          for (const msg of result.messages) {
            if (tornDown) break
            const binding =
              msg.binding === undefined ? await cache.binding(msg.topicID) : msg.binding
            if (binding !== null) continue
            pushWrite({ frame: toReceiveFrame(msg), binding })
            await writeChain
          }
          await writeChain
          cursor = result.cursor
          if (!result.hasMore) break
        }

        while (!tornDown) {
          if (liveBuffer.length === 0) {
            phase = 'live'
            break
          }
          const batch = liveBuffer.splice(0)
          for (const entry of batch) {
            pushWrite(entry)
          }
          await writeChain
        }
      } catch (error) {
        if (!tornDown) logUnackedFrames()
        tornDown = true
        startupDelivered.clear()
        inFlight.clear()
        credit.close()
        if (receiveToken != null)
          registry.releaseReceiveWriter({ did: clientDID, token: receiveToken })
        registry.unregisterIfIdle(clientDID)
        reader.cancel().catch(() => {})
        writer.abort(error).catch(() => {})
        throw error
      }

      return done
    }) as ChannelHandler<HubProtocol, 'hub/v1/receive'>,
    'hub/v1/keypackage/upload': (async (ctx) => {
      const { keyPackages, lastResort, notAfter } = ctx.param
      const clientDID = getClientDID(ctx)
      let lastResortPackage: string | null = null
      if (lastResort === true) {
        const [only, ...rest] = keyPackages
        if (only == null || rest.length > 0) {
          throw new HandlerError({
            code: HUB_ERROR_CODES.invalidPayload,
            message: 'A last-resort upload must carry exactly one key package',
          })
        }
        lastResortPackage = only
      }
      if (lastResort === true && notAfter != null) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.invalidPayload,
          message: 'A last-resort upload carries no expiry: the slot is kept fresh by rotation',
        })
      }
      const decision = normalizeAuthorizeDecision(
        await authorize({
          action: 'keypackage/upload',
          did: clientDID,
          count: keyPackages.length,
          ...(lastResort === true ? { lastResort: true } : {}),
        }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to upload key packages',
        })
      }
      if (!didLimiter.tryConsume(clientDID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Key package upload rate limit exceeded for DID',
        })
      }
      try {
        if (lastResortPackage != null) {
          await store.storeLastResortKeyPackage({
            ownerDID: clientDID,
            keyPackage: lastResortPackage,
          })
        } else {
          await Promise.all(
            keyPackages.map((kp: string) =>
              store.storeKeyPackage({ ownerDID: clientDID, keyPackage: kp, notAfter }),
            ),
          )
        }
      } catch (error) {
        rethrowAsHandlerError(error)
      }
      return { stored: keyPackages.length }
    }) as RequestHandler<HubProtocol, 'hub/v1/keypackage/upload'>,
    'hub/v1/keypackage/fetch': (async (ctx) => {
      const requesterDID = getClientDID(ctx)
      const { did, count } = ctx.param
      const targetDID = normalizeDID(did)
      const cappedCount = Math.min(Math.max(count ?? 1, 1), fetchLimits.maxCount)
      const decision = normalizeAuthorizeDecision(
        await authorize({
          action: 'keypackage/fetch',
          did: requesterDID,
          targetDID,
          count: cappedCount,
        }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to fetch key packages',
        })
      }
      try {
        assertKeyPackageFetchAllowed(requesterDID)
      } catch (error) {
        rethrowAsHandlerError(error)
      }
      let targetBudgetSpent = false
      try {
        assertTargetConsumptionAllowed(targetDID, cappedCount)
      } catch (error) {
        if (!(error instanceof KeyPackageFetchLimitError)) rethrowAsHandlerError(error)
        targetBudgetSpent = true
      }
      if (targetBudgetSpent) {
        let lastResort: string | null = null
        let readFailure: unknown
        try {
          lastResort = await store.fetchLastResortKeyPackage({ ownerDID: targetDID })
        } catch (error) {
          readFailure = error
        }
        if (lastResort == null) {
          throw new HandlerError({
            code: HUB_ERROR_CODES.keyPackageFetchLimit,
            message: `Key package consumption limit exceeded for target ${targetDID}`,
            ...(readFailure != null ? { cause: readFailure } : {}),
          })
        }
        return { keyPackages: [lastResort] }
      }
      let consumed: Array<string>
      try {
        consumed = await store.fetchKeyPackages({ ownerDID: targetDID, count: cappedCount })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
      if (consumed.length >= cappedCount) return { keyPackages: consumed }
      let lastResort: string | null = null
      try {
        lastResort = await store.fetchLastResortKeyPackage({ ownerDID: targetDID })
      } catch (error) {
        if (consumed.length === 0) rethrowAsHandlerError(error)
        storeErrorReporter({ method: 'fetchLastResortKeyPackage', did: targetDID, error })
      }
      return { keyPackages: lastResort == null ? consumed : [...consumed, lastResort] }
    }) as RequestHandler<HubProtocol, 'hub/v1/keypackage/fetch'>,
    'hub/v1/keypackage/status': (async (ctx) => {
      const clientDID = getClientDID(ctx)
      const decision = normalizeAuthorizeDecision(
        await authorize({ action: 'keypackage/status', did: clientDID }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to read key package status',
        })
      }
      if (!didLimiter.tryConsume(clientDID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Key package status rate limit exceeded for DID',
        })
      }
      let count: number
      let stored: string | null
      try {
        ;[count, stored] = await Promise.all([
          store.countKeyPackages({ ownerDID: clientDID }),
          store.fetchLastResortKeyPackage({ ownerDID: clientDID }),
        ])
      } catch (error) {
        rethrowAsHandlerError(error)
      }
      return { count, lastResort: stored == null ? null : keyPackageDigest(stored) }
    }) as RequestHandler<HubProtocol, 'hub/v1/keypackage/status'>,
    'hub/v1/wake/register': (async (ctx) => {
      const clientDID = getClientDID(ctx)
      const wake = params.wake
      if (wake == null) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.wakeNotSupported,
          message: 'This hub does not support wake notifications',
        })
      }
      const decision = normalizeAuthorizeDecision(
        await authorize({
          action: 'wake/register',
          did: clientDID,
          kind: ctx.param.kind,
          expiresAt: ctx.param.expiresAt,
        }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to register a wake endpoint',
        })
      }
      if (!didLimiter.tryConsume(clientDID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Wake rate limit exceeded for DID',
        })
      }
      const keyProblem = wakeRecipientKeyProblem({
        publicKey: ctx.param.publicKey,
        authSecret: ctx.param.authSecret,
      })
      if (keyProblem != null) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.invalidPayload,
          message: `Wake ${keyProblem}`,
        })
      }
      try {
        await wake.registry.put({
          did: clientDID,
          kind: ctx.param.kind,
          endpoint: ctx.param.endpoint,
          publicKey: ctx.param.publicKey,
          authSecret: ctx.param.authSecret,
          ...(ctx.param.expiresAt != null ? { expiresAt: ctx.param.expiresAt } : {}),
        })
      } catch (error) {
        rethrowAsHandlerError(error)
      }
      return { registered: true }
    }) as RequestHandler<HubProtocol, 'hub/v1/wake/register'>,
    'hub/v1/wake/unregister': (async (ctx) => {
      const clientDID = getClientDID(ctx)
      const wake = params.wake
      if (wake == null) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.wakeNotSupported,
          message: 'This hub does not support wake notifications',
        })
      }
      const decision = normalizeAuthorizeDecision(
        await authorize({ action: 'wake/unregister', did: clientDID }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to unregister a wake endpoint',
        })
      }
      if (!didLimiter.tryConsume(clientDID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Wake rate limit exceeded for DID',
        })
      }
      let existed: boolean
      try {
        existed = (await wake.registry.get(clientDID)) != null
        await wake.registry.delete(clientDID)
      } catch (error) {
        rethrowAsHandlerError(error)
      }
      return { unregistered: existed }
    }) as RequestHandler<HubProtocol, 'hub/v1/wake/unregister'>,
  }
}
