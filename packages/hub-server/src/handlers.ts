import {
  type ChannelHandler,
  HandlerError,
  type ProcedureHandlers,
  type RequestHandler,
} from '@enkaku/server'
import type {
  HubAttribution,
  HubProtocol,
  HubStore,
  StoredMessage,
  WakeRegistry,
} from '@kumiai/hub-protocol'
import {
  HUB_ERROR_CODES,
  hubErrorCodeOf,
  InvalidPayloadError,
  KeyPackageFetchLimitError,
  keyPackageDigest,
  MAX_TOPIC_PAGE_SIZE,
  wakeRecipientKeyProblem,
} from '@kumiai/hub-protocol'
import { fromB64, toB64 } from '@sozai/codec'
import { getLogger, getReporter } from '@sozai/log'
import type { Now } from '@sozai/runtime'

import { createRateLimiter, type RateLimitConfig } from './rateLimit.js'
import type { HubClientRegistry } from './registry.js'
import type { WakeDispatcher } from './wake.js'

/**
 * A single request to authorize. All nine variants ship even though `unsubscribe` is not yet
 * dispatched: the union is the exhaustive-switch surface a host's own `switch (req.action)` closes
 * over, and widening it after a release is a break for every host that closed over it.
 *
 * A host's `switch` need not handle every action today — an unrecognized action should default to
 * allow, so a hook written before a new variant shipped doesn't silently start refusing a
 * procedure that was previously ungated.
 */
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
  /**
   * A device registering a push endpoint. `kind` (the opaque sender tag) and `expiresAt` (the
   * caller-supplied registration lifetime cap, when given) are the only details a host can usefully
   * gate on — `endpoint`, `publicKey` and `authSecret` are deliberately absent, since a hook that
   * saw them would be a second place the endpoint gets read, and the hub's rule is that it never
   * interprets one.
   *
   * This is the durable cross-group per-device identifier wake introduces, so it is the one a host
   * is most likely to want a say over.
   */
  | { action: 'wake/register'; did: string; kind: string; expiresAt?: number }
  | { action: 'wake/unregister'; did: string }
  | { action: 'receive'; did: string }
  | { action: 'receive/deliver'; did: string; topicID: string }

/**
 * A plain `boolean` is shorthand for `{ allow: boolean }`, with no reason, code, or retry hint.
 *
 * **`reason` is the only field a caller sees today.** `code` and `retryAfterMs` are reserved for
 * enforcement that hasn't been built yet — a hook may return them, but both are silently dropped
 * before the refusal reaches the client. They ship now because widening this union later is the
 * break the surface exists to avoid; until enforcement lands, don't depend on either reaching a
 * caller.
 */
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

/**
 * A `HubStore` operation that failed at a point where the hub deliberately does NOT fail the
 * request. Each of these swallows is correct — see the call sites for why — and each was, until
 * this hook existed, completely silent.
 *
 * A union rather than a flat record: each variant carries the subject its own site has, so a site
 * cannot forget one and a topic-keyed site cannot be described with a DID.
 */
export type HubStoreErrorEvent =
  | { method: 'purge'; error: unknown }
  | { method: 'purgeSubscriptions'; error: unknown }
  /** The DID whose ack the store refused. */
  | { method: 'ack'; did: string; error: unknown }
  /** The DID whose last-resort slot was being read. */
  | { method: 'fetchLastResortKeyPackage'; did: string; error: unknown }
  /** The topic whose subscriber list could not be read for live fan-out. */
  | { method: 'getSubscribers'; topicID: string; error: unknown }
  /** The DID whose wake dispatch (send, or the registry read/delete around it) failed. */
  | { method: 'wake'; did: string; error: unknown }

export type HubStoreErrorHook = (event: HubStoreErrorEvent) => void

/**
 * What the hub did INSTEAD of failing, and what a permanent failure costs.
 *
 * Keyed by `method`, but the `fetchLastResortKeyPackage` text describes the top-up call site
 * specifically (of the three places that method is called, only that one reports). The trigger to
 * watch for is not another `method` arriving — `getSubscribers` already did, and the method-keyed
 * union discriminated it correctly — it's a SECOND reporting call site of the SAME method: the
 * moment either of the other two `fetchLastResortKeyPackage` calls starts reporting, it inherits
 * this text even where it's wrong, and the fix is a site discriminator alongside `method`.
 */
const STORE_ERROR_CONSEQUENCE: Record<HubStoreErrorEvent['method'], string> = {
  fetchLastResortKeyPackage:
    'The fetch returned what the pool could serve, without the last-resort top-up. A read that ' +
    'keeps failing means the availability floor the last-resort slot exists to provide is absent, ' +
    'and joins fail downstream at the inviter with no signal here.',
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

/** What the failed operation was about, for the default log line: a DID for the per-recipient
 * methods, a topic for fan-out, nothing for a store-wide purge. */
function subjectOf(event: HubStoreErrorEvent): string {
  switch (event.method) {
    case 'purge':
    case 'purgeSubscriptions':
      return ''
    case 'getSubscribers':
      return ` on topic ${event.topicID}`
    case 'ack':
    case 'fetchLastResortKeyPackage':
    case 'wake':
      return ` for ${event.did}`
  }
}

/**
 * Route a swallowed store failure to the host's hook, or to the reporter when it wired none.
 *
 * No throttling, deliberately: a permanently broken store emits per request, and logtape ships
 * `getThrottlingFilter`, so rate control belongs in the app's sink config where an operator can
 * tune it rather than hard-coded here.
 */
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
    } catch {
      // A notice, not a dependency: a host whose own reporting throws must not fail the request
      // that was being served correctly.
    }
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
  /** Maximum number of key packages returned per fetch. Default: 10 */
  maxCount: number
  /** Maximum number of fetch requests per requester DID per window. Default: 30 */
  maxRequests: number
  /** Maximum number of key packages that may be consumed from ONE target DID per window,
   * summed across all requesters. Bounds collective drain. Default: 60 */
  maxPerTargetConsumed: number
  /** Rate-limit window duration in milliseconds. Default: 60000 (1 min) */
  windowMs: number
}

export const DEFAULT_KEYPACKAGE_FETCH_LIMITS: KeyPackageFetchLimits = {
  maxCount: 10,
  maxRequests: 30,
  maxPerTargetConsumed: 60,
  windowMs: 60_000,
}

/**
 * Max frames queued-but-unflushed on a single receive channel before it falls back to the store.
 *
 * Should be >= the drain's 50-frame fetch page size: the drain enqueues a whole backlog page
 * before awaiting, so a limit below 50 would trip the cap on the very first page regardless of
 * writer health. The default of 256 is safely above it.
 */
export const DEFAULT_RECEIVE_BUFFER_LIMIT = 256

/**
 * Default TTL (ms) for a receive channel's per-(did, topicID) delivery-authorization decision.
 * Bounds how long an already-resolved allow is reused before the hook is re-consulted — i.e. the
 * maximum window a removed member can keep draining a topic. See the receive handler's `gate`.
 */
export const DEFAULT_RECEIVE_AUTH_CACHE_TTL = 5000

/**
 * Max frames in flight on a receive channel: written, and not yet followed by an ack for that frame
 * or a later one. The hub writes the next frame only once acks bring the count back under this
 * window.
 *
 * Without it the drain writes a whole backlog at once, and a transport that buffers per session
 * (the SSE bridge drops a session whose unread buffer passes `maxSessionBufferBytes`) ends the
 * session before the slow client's acks reach the hub: every connect then redelivers the same
 * backlog. The window must stay well above the client's ack batch (10 for Kubun's device client)
 * so batched acks keep the pipe full.
 */
export const DEFAULT_RECEIVE_WINDOW = 256

/**
 * Max bytes (base64 payload plus an estimate of the frame's envelope) in flight on a receive
 * channel. Kept well below the HTTP transport's per-session buffer (1 MiB by default in `@enkaku/http-serve`, 8 MiB
 * on Kubun's relay) so a window of large frames cannot overflow it. A single frame is always let
 * through when nothing else is in flight, whatever its size.
 */
export const DEFAULT_RECEIVE_WINDOW_BYTES = 512 * 1024

/**
 * How long (ms) a receive channel with a full window waits without any ack before it releases the
 * whole window and writes on. Each ack restarts the wait. The channel is NOT ended: a window full
 * of frames the client will never ack (topics no sink on the device claims) would come back first
 * on every reconnect and livelock it. Long enough for a busy phone to open the first frames of a
 * window and flush an ack batch (10 frames or 500 ms on Kubun's device client); short, because it
 * is the delay a window of never-acked frames costs per connect.
 */
export const DEFAULT_RECEIVE_ACK_TIMEOUT = 15_000

export type CreateHandlersParams = {
  monotonicNow?: Now
  registry: HubClientRegistry
  store: HubStore
  authorize?: AuthorizeHook
  resolveAttribution?: (params: {
    message: unknown
    senderDID: string
  }) => HubAttribution | undefined | Promise<HubAttribution | undefined>
  rateLimits?: Partial<HubRateLimits>
  keyPackageFetchLimits?: Partial<KeyPackageFetchLimits>
  /** Max frames queued-but-unflushed on a receive channel. See {@link DEFAULT_RECEIVE_BUFFER_LIMIT}
   * for the >= 50-frame-page floor this should respect. Default: 256 */
  receiveBufferLimit?: number
  /** Max frames in flight on a receive channel. Default: {@link DEFAULT_RECEIVE_WINDOW} */
  receiveWindow?: number
  /**
   * Max bytes (payload plus envelope estimate) in flight on a receive channel. Default:
   * {@link DEFAULT_RECEIVE_WINDOW_BYTES}
   */
  receiveWindowBytes?: number
  /**
   * How long (ms) a receive channel with a full window waits for an ack before it releases the
   * window and writes on.
   * Default: {@link DEFAULT_RECEIVE_ACK_TIMEOUT}
   */
  receiveAckTimeout?: number
  /**
   * TTL (ms) for the per-(did, topicID) receive delivery-authorization cache. `0` disables reuse
   * (the hook is consulted for every frame). Non-finite or negative values fall back to
   * {@link DEFAULT_RECEIVE_AUTH_CACHE_TTL}. Default: 5000.
   */
  receiveAuthCacheTTL?: number
  /**
   * Called when a `HubStore` operation fails at a point where the hub deliberately does not fail
   * the request. Fire-and-forget; a throw here is swallowed.
   *
   * Omitted, the failure is reported through `@sozai/log` instead of passing silently. Pass an
   * empty handler to silence it deliberately.
   */
  onStoreError?: HubStoreErrorHook
  /**
   * Wake support. Absent: both wake procedures refuse. The registry is separate from the
   * dispatcher because the handlers only ever store and remove; sending is the dispatcher's.
   */
  wake?: { registry: WakeRegistry; dispatcher?: WakeDispatcher }
}

function getClientDID(ctx: { message: { payload: Record<string, unknown> } }): string {
  const iss = ctx.message.payload.iss
  if (typeof iss !== 'string' || iss.length === 0) {
    throw new Error('Unauthenticated message: missing verified issuer DID')
  }
  return iss
}

/**
 * Re-raise a named store error with its wire code, so the caller can tell a lost compare-and-set
 * from an unreachable hub. Anything else is not ours and passes through untouched.
 */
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

function resolveReceiveAuthCacheTTL(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_RECEIVE_AUTH_CACHE_TTL
  }
  return value // 0 allowed: no reuse
}

type ReceiveFrame = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  logPosition?: string
}

function toReceiveFrame(message: StoredMessage): ReceiveFrame {
  return {
    sequenceID: message.sequenceID,
    senderDID: message.senderDID,
    topicID: message.topicID,
    payload: toB64(message.payload),
    // Spread, not assignment — `logPosition: undefined` would serialize as a present key, defeating
    // the field's absent-vs-present meaning.
    ...(message.logPosition != null ? { logPosition: message.logPosition } : {}),
  }
}

export function createHandlers(params: CreateHandlersParams): ProcedureHandlers<HubProtocol> {
  const { store, registry } = params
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

  const fetchLimits: KeyPackageFetchLimits = {
    ...DEFAULT_KEYPACKAGE_FETCH_LIMITS,
    ...params.keyPackageFetchLimits,
  }
  // Bounded by throughput x windowMs (entries expire, size > 1024 sweep drops them), not an
  // absolute cap — the absolute per-DID bound is the store's caps, not this map.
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

  // Bounded like fetchWindows: throughput x windowMs, not an absolute cap.
  const targetWindows = new Map<string, { count: number; resetAt: number }>()

  /** Charge `amount` packages against the target DID's consumption window. Throws when the
   * window's budget is spent — this bounds how fast anyone, collectively, can drain a target. */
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

  return {
    'hub/v1/publish': (async (ctx) => {
      const { topicID, payload } = ctx.param
      const senderDID = getClientDID(ctx)
      // Decoded before authorize (not after) so the hook can see the real size. Two consequences
      // are deliberate: an unauthorized caller sending malformed base64 gets a decode error instead
      // of EK02, and decoding runs before both rate limiters, so oversized payloads are decoded
      // before being throttled (bounded by the transport's own message limit). Deriving the size
      // arithmetically from the base64 length instead was rejected — it drifts from
      // `@sozai/codec`'s actual decoding and can hand the hook a wrong number.
      //
      // `retain` defaults to 'mailbox' here, matching the store's own default (`memoryStore.ts`) —
      // the hook must never see an absent retain, since `AuthorizeRequest`'s `publish` variant
      // declares it required.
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
      const retain = ctx.param.retain ?? 'mailbox'
      const decision = normalizeAuthorizeDecision(
        await authorize({
          action: 'publish',
          did: senderDID,
          topicID,
          retain,
          payloadSize: payloadBytes.length,
        }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: 'EK02',
          message: decision.reason ?? 'Not authorized to publish to topic',
        })
      }
      if (!didLimiter.tryConsume(senderDID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Publish rate limit exceeded for DID',
        })
      }
      if (!topicLimiter.tryConsume(topicID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Publish rate limit exceeded for topic',
        })
      }
      let sequenceID: string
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
          retain: ctx.param.retain,
          // Absent and null are different requests: null is the empty-topic sentinel, absent is
          // an unconditional publish. Spreading only when present keeps them apart.
          ...('expectedHead' in ctx.param ? { expectedHead: ctx.param.expectedHead } : {}),
          publishID: ctx.param.publishID,
        })
        sequenceID = result.sequenceID
        deduped = result.deduped
      } catch (error) {
        rethrowAsHandlerError(error)
      }

      // A deduped publish appended nothing: already fanned out to whoever was subscribed then, and
      // its sequenceID may since be acked and its delivery row gone. Re-running would push a frame
      // every current subscriber already has, named by a dead sequenceID.
      if (!deduped) {
        // Only a log-class publish carries a logPosition. This sequenceID IS the log position (the
        // store just minted it for this accepted append); a mailbox publish has none, since its
        // recipient's own delivery-queue position isn't usable as a durable log cursor.
        const logPosition = ctx.param.retain === 'log' ? { logPosition: sequenceID } : {}
        // Live-deliver to currently-connected subscribers (minus the sender). A failure here must
        // not fail the request: `publish` committed the append and its delivery rows in one
        // transaction, so the frame stays pending in the store and reaches each subscriber on its
        // next reconnect. Failing would also make the miss permanent — the caller's `publishID`
        // retry returns `deduped`, and the block below is gated on `!deduped`.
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
              ...logPosition,
            })
          } else {
            // No live channel: the frame is durably queued, so all that is missing is a nudge to
            // come and get it. Both retention classes wake — a commit-lane frame is log-class, and
            // a membership change is exactly what a sleeping device must learn.
            //
            // Guarded even though `notify` is documented never to throw: `dispatcher` is
            // caller-injectable (`CreateHandlersParams.wake.dispatcher`), and a misbehaving
            // third-party implementation must not abort this loop mid-way — that would cost live
            // delivery to every subscriber still to come, for a publish whose append already
            // committed.
            try {
              params.wake?.dispatcher?.notify({ did: recipientDID, topicID, sequenceID })
            } catch (error) {
              storeErrorReporter({ method: 'wake', did: recipientDID, error })
            }
          }
        }
      }

      return { sequenceID }
    }) as RequestHandler<HubProtocol, 'hub/v1/publish'>,

    'hub/v1/subscribe': (async (ctx) => {
      const { topicID, retention } = ctx.param
      const clientDID = getClientDID(ctx)
      const decision = normalizeAuthorizeDecision(
        await authorize({ action: 'subscribe', did: clientDID, topicID, retention }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to subscribe to topic',
        })
      }
      if (!didLimiter.tryConsume(clientDID)) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.rateLimited,
          message: 'Subscribe rate limit exceeded for DID',
        })
      }
      try {
        const generation = await store.subscribe({ subscriberDID: clientDID, topicID, retention })
        return { subscribed: true, generation }
      } catch (error) {
        rethrowAsHandlerError(error)
      }
    }) as RequestHandler<HubProtocol, 'hub/v1/subscribe'>,

    'hub/v1/topic/fetch': (async (ctx) => {
      const { topicID, after, limit = MAX_TOPIC_PAGE_SIZE } = ctx.param
      // subscriberDID is the authenticated caller (verified issuer), never a wire field — or any
      // member could read another's topic log by naming them.
      const subscriberDID = getClientDID(ctx)
      const decision = normalizeAuthorizeDecision(
        await authorize({ action: 'topic/fetch', did: subscriberDID, topicID }),
      )
      if (!decision.allow) {
        throw new HandlerError({
          code: HUB_ERROR_CODES.authorizationDenied,
          message: decision.reason ?? 'Not authorized to fetch topic',
        })
      }
      try {
        const result = await store.fetchTopic({ subscriberDID, topicID, after, limit })
        return {
          messages: result.messages.map((message) => ({
            sequenceID: message.sequenceID,
            senderDID: message.senderDID,
            topicID: message.topicID,
            payload: toB64(message.payload),
          })),
          head: result.head,
          oldest: result.oldest,
          gap: result.gap,
        }
      } catch (error) {
        rethrowAsHandlerError(error)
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
        // Unfenced callers retain the legacy success response, including no-op removals.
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

      // Per-(did, topicID) delivery-authorization cache, local to this channel (torn down with it).
      // Both allow AND deny are cached for the TTL, so re-grant is not immediate: a topic that was
      // just re-authorized keeps being denied for up to `receiveAuthCacheTTL` ms, and a frame denied
      // in-session redelivers on the recipient's next connect.
      const authCache = new Map<string, { allow: boolean; expiresAt: number }>()
      const gate = async (topicID: string): Promise<boolean> => {
        const key = `${clientDID} ${topicID}`
        const now = monotonicNow()
        const cached = authCache.get(key)
        if (cached != null && cached.expiresAt > now) return cached.allow
        const decision = normalizeAuthorizeDecision(
          await authorize({ action: 'receive/deliver', did: clientDID, topicID }),
        )
        if (receiveAuthCacheTTL > 0) {
          // Expiry is measured from when the decision is stored, AFTER the hook resolves — so the
          // reuse window excludes the hook's own execution time. Re-read the clock here rather than
          // reusing `now` (captured before the await).
          authCache.set(key, {
            allow: decision.allow,
            expiresAt: monotonicNow() + receiveAuthCacheTTL,
          })
        }
        return decision.allow
      }

      const writer = ctx.writable.getWriter()
      const reader = ctx.readable.getReader()

      let endEvicted: (() => void) | undefined
      const evictedHere = new Promise<void>((resolve) => {
        endEvicted = resolve
      })
      let receiveToken: symbol | undefined

      // Delivery state machine (H1) + bounded write queue (H3).
      // - DRAINING: live pushes buffer instead of writing; the drain writes the backlog in order.
      // - after the drain: flush buffered frames with sequenceID > lastServed (the dedup), then LIVE.
      // - LIVE: live pushes write directly.
      let phase: 'draining' | 'live' = 'draining'
      const liveBuffer: Array<ReceiveFrame> = []
      let lastServed = '' // highest sequenceID written; '' precedes every real (zero-padded) ID
      let pending = 0 // frames queued or mid-write but not yet flushed to the socket
      let tornDown = false
      let writeChain: Promise<void> = Promise.resolve()

      // Ack window (flow control). `writer.ready` says nothing about the transport's per-session
      // buffer (the HTTP bridge's writable is shared by every session and resolves at once), so the
      // hub paces itself on acks instead: at most `receiveWindow` frames and `receiveWindowBytes`
      // bytes are in flight, i.e. written and not yet known to have reached the client. Denied frames
      // are never written, so never counted.
      //
      // The channel is ordered, so an ack for one frame proves the client has read every frame
      // written before it: an ack releases that frame and all earlier ones from the window. A
      // client may leave some frames unacked for good (a topic no sink on the device claims, a sink
      // torn down mid-session); they stay pending in the store but cannot hold the window. This is
      // window accounting only — the store still frees exactly the deliveries acked.
      const inFlight = new Map<string, number>() // sequenceID -> counted bytes, in write order
      let inFlightBytes = 0
      let onWindowChange: (() => void) | null = null
      const hasRoom = (bytes: number): boolean =>
        inFlight.size === 0 ||
        (inFlight.size < receiveWindow && inFlightBytes + bytes <= receiveWindowBytes)
      function releaseAll(): void {
        inFlight.clear()
        inFlightBytes = 0
      }
      // Resolves once the frame fits or the channel is torn down. A full window that sees no ack for
      // `receiveAckTimeout` ms is released whole and the drain goes on: the frames in it may be ones
      // the client will never ack, and ending the channel would only redeliver them first on the
      // next connect. A client that has stopped reading is not left to grow a buffer: the HTTP
      // bridge drops a session that falls `maxSessionBufferBytes` behind, and a transport with real
      // backpressure stalls `writer.write` until `receiveBufferLimit` tears the channel down.
      function waitForRoom(bytes: number): Promise<void> {
        if (tornDown || hasRoom(bytes)) return Promise.resolve()
        receiveLogger.debug(
          'receive window full for {recipientDID}: paused with {frames} frames ({bytes} bytes) unacked',
          { recipientDID: clientDID, frames: inFlight.size, bytes: inFlightBytes },
        )
        return new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const arm = (): void => {
            clearTimeout(timer)
            timer = setTimeout(() => {
              receiveLogger.warn(
                'receive ack timeout for {recipientDID}: released {frames} frames ({bytes} bytes) after {timeoutMs} ms',
                {
                  recipientDID: clientDID,
                  frames: inFlight.size,
                  bytes: inFlightBytes,
                  timeoutMs: receiveAckTimeout,
                },
              )
              releaseAll()
              notifyWindow()
            }, receiveAckTimeout)
          }
          onWindowChange = () => {
            if (tornDown || hasRoom(bytes)) {
              clearTimeout(timer)
              onWindowChange = null
              resolve()
            } else {
              arm()
            }
          }
          arm()
        })
      }
      function notifyWindow(): void {
        onWindowChange?.()
      }
      function release(sequenceIDs: Array<string>): void {
        const acked = new Set(sequenceIDs)
        // The acked frame written last, in write order (an ack batch need not be sorted).
        let last: string | undefined
        for (const id of inFlight.keys()) {
          if (acked.has(id)) last = id
        }
        if (last === undefined) return
        for (const [id, bytes] of inFlight) {
          inFlight.delete(id)
          inFlightBytes -= bytes
          if (id === last) break
        }
        notifyWindow()
      }

      let resolveDone: () => void = () => {}
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve
      })

      function logUnackedFrames(): void {
        if (inFlight.size === 0) return
        receiveLogger.debug(
          'receive stream ended for {recipientDID} with {frames} frames ({bytes} bytes) unacked',
          { recipientDID: clientDID, frames: inFlight.size, bytes: inFlightBytes },
        )
      }

      // Idempotent teardown, shared by every failure and end path. Frames stay pending in the store
      // and redeliver on the next connect (store-and-forward).
      function finish(): void {
        if (tornDown) return
        logUnackedFrames()
        tornDown = true
        notifyWindow()
        if (receiveToken != null)
          registry.releaseReceiveWriter({ did: clientDID, token: receiveToken })
        registry.unregisterIfIdle(clientDID)
        reader.cancel().catch(() => {})
        writer.abort(new Error('receive channel torn down')).catch(() => {})
        resolveDone()
      }

      // Serialize writes one at a time (preserves order). Over the cap or on a write rejection, tear
      // the channel down rather than swallow the error or grow without bound.
      function pushWrite(frame: ReceiveFrame): void {
        if (tornDown) return
        pending++
        if (pending > receiveBufferLimit) {
          finish()
          return
        }
        writeChain = writeChain.then(async () => {
          if (tornDown) return
          try {
            if (!(await gate(frame.topicID))) return // denied: skip, leave pending, no ack
            // The payload plus the frame's other fields and the transport's envelope (~256 chars).
            const bytes = frame.payload.length + frame.senderDID.length + frame.topicID.length + 256
            await waitForRoom(bytes)
            if (tornDown) return
            await writer.ready
            inFlight.set(frame.sequenceID, bytes)
            inFlightBytes += bytes
            await writer.write(frame)
            if (frame.sequenceID > lastServed) lastServed = frame.sequenceID
          } catch {
            finish()
          } finally {
            pending--
          }
        })
      }

      // The registry callback (publish fan-out). Buffers during the drain, writes once live.
      // INVARIANT this and the flush's `> lastServed` dedup both depend on: the publish path must
      // keep a FIXED await-depth between the store minting a sequenceID and its call to
      // `sendMessage`, so concurrent publishes reach onLive in the same order their sequenceIDs
      // were minted. Break that ordering and the dedup doesn't just reorder frames — it silently
      // DROPS a lower-seq frame that arrives after a higher one already raised lastServed.
      const onLive = (message: StoredMessage): void => {
        const frame = toReceiveFrame(message)
        if (phase === 'draining') {
          // Bound liveBuffer the same way pushWrite bounds the write queue: a stalled-but-still-
          // connected reader can hang writeChain indefinitely, and buffered frames never reach
          // pushWrite's own cap check. Without this, the drain never completes and every publish
          // grows liveBuffer without bound. Drop the frame instead — it stays pending in the store
          // and redelivers on reconnect (store-and-forward), same fallback pushWrite's cap uses.
          if (liveBuffer.length >= receiveBufferLimit) {
            finish()
            return
          }
          liveBuffer.push(frame)
        } else {
          pushWrite(frame)
        }
      }

      // Ack loop (M1): a store.ack failure must not stop later acks; only a reader error closes.
      // It runs from connect, alongside the drain: the drain waits on the ack window, so acks for the
      // backlog must be read while it is still being served.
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
            // The client has the frames, whatever the store does with the ack.
            release(ack)
            try {
              await store.ack({ recipientDID: clientDID, sequenceIDs: ack })
            } catch (error) {
              // Frame stays pending; the client re-acks next round. Do NOT break.
              storeErrorReporter({ method: 'ack', did: clientDID, error })
            }
          }
        }
      })()

      try {
        // Binding evicts whatever held the lane: a reconnect means the old connection broke and the
        // server learns last, so the stale writer must give way to the live one. See
        // `HubClientRegistry.bindReceiveWriter`.
        const { token, evicted } = registry.bindReceiveWriter({
          did: clientDID,
          writer: onLive,
          endReceive: () => endEvicted?.(),
        })
        receiveToken = token
        // After the bind, so the lane is never unheld between the two.
        evicted?.()
        // The device is draining; a trailing summary would be noise it has already outrun.
        params.wake?.dispatcher?.online(clientDID)

        // Teardown triggers are armed before the drain: the drain waits on the ack window, so it
        // can last as long as the client takes to ack, and an abort or eviction must end it.
        // H2: an already-aborted signal never fires 'abort', so run teardown now.
        if (ctx.signal.aborted) {
          finish()
        } else {
          void evictedHere.then(finish)
          ctx.signal.addEventListener('abort', finish, { once: true })
        }

        // Drain the backlog. Await each page so lastServed is exact before the flush.
        let cursor: string | null | undefined = after
        while (!tornDown) {
          const result = await store.fetch({
            recipientDID: clientDID,
            after: cursor ?? undefined,
            limit: 50,
          })
          for (const msg of result.messages) {
            pushWrite(toReceiveFrame(msg))
          }
          await writeChain
          cursor = result.cursor
          if (!result.hasMore) break
        }

        // Flush frames that arrived live during the drain, deduped against what the drain already served,
        // then go live. The flip happens only when the buffer is observed empty in the SAME synchronous
        // step (no await between the empty check and the assignment), so a frame that arrived via onLive
        // during a prior write is caught on the next iteration rather than stranded.
        while (!tornDown) {
          if (liveBuffer.length === 0) {
            phase = 'live'
            break
          }
          const batch = liveBuffer.splice(0)
          for (const frame of batch) {
            if (frame.sequenceID > lastServed) pushWrite(frame)
          }
          await writeChain
        }
      } catch (error) {
        // A synchronous drain error (e.g. store.fetch threw): clean up and reject the handler.
        if (!tornDown) logUnackedFrames()
        tornDown = true
        notifyWindow()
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
      // The slot holds one package, so a flagged upload carries exactly one. JSON Schema cannot
      // express a conditional on a sibling field, so the arity is enforced here.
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
          // Spread, not assignment: `lastResort: undefined` would make an ordinary upload look
          // like one that explicitly opted out.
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
      // A batch crossing the cap partially commits (the store enforces per-call, so the cap still
      // holds) and rejects the rest with HUB_KEYPACKAGE_QUOTA; a retry finds the earlier ones stored.
      // The last-resort path has no cap to cross: the slot is one entry, replaced in place.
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
      const { did: targetDID, count } = ctx.param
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
      // Order matters: a refusal above never charged a window; per-requester before per-target so a
      // throttled requester doesn't charge the target. rethrow maps KeyPackageFetchLimitError (no
      // `code` of its own) to its wire code.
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
        // The drain budget bounds CONSUMPTION, and serving the slot consumes nothing — so a spent
        // budget refuses the pool while the reusable floor still answers. A target with no slot is
        // refused exactly as before.
        //
        // "Consumes nothing, so charges nothing" holds on THIS path only. The charge is levied on
        // intent to consume, before either read: on the ordinary path below the target was already
        // charged `cappedCount`, so a drained target's slot rides along on an already-charged
        // request and does cost the shared per-target budget until the budget is spent. Harmless —
        // the slot is served either way — but the invariant is not unconditional.
        //
        // A store failure HERE does not become the client's error: the request was already being
        // refused, and the slot was the only thing that could have rescued it. Surfacing the
        // store's error instead would turn a retryable coded refusal into an opaque one, changing
        // what the caller does about a situation that has not changed. The store error rides along
        // as `cause` so an operator can still see a broken store behind the refusal.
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
      // THE TWO READS BELOW ARE SPLIT DELIBERATELY, AND MUST STAY SPLIT. `fetchKeyPackages` is
      // destructive: once it returns, those packages are spliced out of the store for good. A
      // failure AFTER that point which propagates to the client destroys packages nobody ever
      // received — and the client's retry burns the next batch, and the next. The likeliest trigger
      // is exactly the third-party store this feature targets: one that has not implemented the
      // slot yet throws `store.fetchLastResortKeyPackage is not a function` on the second read, so
      // every fetch against it would silently drain the target — the drain the last-resort slot
      // exists to close, reintroduced by the top-up read itself.
      //
      // So the pool read's failure IS the client's error and keeps its wire code (a named store
      // error has to stay tellable from an unreachable hub), while the top-up read may only fail
      // the request when nothing has been consumed and there is therefore nothing to lose.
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
        // Nothing consumed, so nothing is lost by surfacing it. Otherwise the top-up was a bonus
        // the caller never paid for: hand back what the store has already given up.
        if (consumed.length === 0) rethrowAsHandlerError(error)
        storeErrorReporter({ method: 'fetchLastResortKeyPackage', did: targetDID, error })
      }
      // Appended AT MOST ONCE, never padded out to `cappedCount`: handing one caller two copies
      // of one init key is the reuse the whole design avoids.
      return { keyPackages: lastResort == null ? consumed : [...consumed, lastResort] }
    }) as RequestHandler<HubProtocol, 'hub/v1/keypackage/fetch'>,

    'hub/v1/keypackage/status': (async (ctx) => {
      // No `did` parameter exists, so this answers only for the authenticated caller. That is the
      // whole authorization story: a query that could name someone else would tell an attacker
      // exactly when a drain against that DID had succeeded.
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
        // Two independent reads for one owner: concurrent, since neither informs the other.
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
      // After the not-supported refusal, before the rate limit — the order every enforced variant
      // uses. Configuration is answered first because a hub with no wake support has nothing for a
      // host to have an opinion about.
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
      // The param schema bounds the length (`minLength: 1`, `maxLength: 128`/`64`) but not the
      // shape, which accepts key material the hub can never seal to. Storing it answers
      // `registered: true` and then fails inside every single seal — one error per frame, forever,
      // since a seal failure is not a `gone` verdict and nothing removes the entry. The device
      // believes it is reachable and is never woken.
      // The rule itself lives in hub-protocol next to RFC 8291, so the hub needs no curve of its
      // own to know that a 65-byte value off the curve fails exactly as a 33-byte one does.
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
          // The DID is the verified issuer, never a wire field — otherwise any member could
          // redirect another member's wakes to an endpoint they control.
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
      // Matches `register` above and the subscribe/unsubscribe pair: both halves of a pair cost
      // the same, or the uncounted half is the one an abusive caller uses.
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
