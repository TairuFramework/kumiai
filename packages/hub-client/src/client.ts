import { type ChannelCall, Client, type ClientParams, type RequestCall } from '@enkaku/client'
import { ClientTransport, type ClientTransportParams } from '@enkaku/http-fetch'
import { type HubProtocol, hubProtocol } from '@kumiai/hub-protocol'
import { toB64 } from '@sozai/codec'
import { createValidator } from '@sozai/schema'
import { transform } from '@sozai/stream'

import { HubProtocolError } from './errors.js'

const resultValidators = new Map(
  Object.entries(hubProtocol).map(([procedure, definition]) => [
    procedure,
    createValidator(definition.result),
  ]),
)
const validateReceive = createValidator(hubProtocol['hub/v1/receive'].receive)

function validateCall<Result>(call: RequestCall<Result>): RequestCall<Result> {
  const validate = resultValidators.get(call.procedure)
  return Object.assign(
    call.then((result) => {
      if (validate == null) throw new Error(`Unknown hub procedure: ${call.procedure}`)
      const validation = validate(result)
      if (validation.issues != null) {
        const label =
          call.procedure === 'hub/v1/topic/fetch'
            ? 'topic fetch'
            : call.procedure === 'hub/v1/keypackage/fetch'
              ? 'key package fetch'
              : call.procedure
        throw new HubProtocolError({
          procedure: call.procedure,
          message: `Invalid ${label} response`,
          issues: validation.issues,
        })
      }
      return result
    }),
    {
      id: call.id,
      abort: call.abort,
      signal: call.signal,
      type: call.type,
      procedure: call.procedure,
    },
  )
}

export type HubHTTPClientParams = Pick<
  ClientTransportParams,
  'fetch' | 'maxResponseBytes' | 'maxEventBytes'
> &
  Pick<ClientParams<HubProtocol>, 'identity' | 'serverID' | 'requestTimeoutMs'> & {
    url: string
  }

export type HubClientParams = { client: Client<HubProtocol> } | HubHTTPClientParams

export type PublishParams = {
  topicID: string
  payload: Uint8Array
  /** Retention class. Absent: 'mailbox' — the frame dies with its last ack. */
  retain?: 'log' | 'mailbox'
  /**
   * Compare-and-set on the topic's head. Absent: unconditional. `null`: the topic has never had an
   * accepted log publish. On mismatch the request rejects with the HeadMismatchError wire code.
   */
  expectedHead?: string | null
  /** Idempotency key: a replay returns the original sequenceID and appends nothing. */
  publishID?: string
}

export type SubscribeParams = {
  topicID: string
  /** Requested retention in seconds. Above the hub's maximum the subscribe is refused. */
  retention?: number
}
export type UnsubscribeParams = { topicID: string; expectedGeneration?: string }
export type UploadKeyPackagesParams = { keyPackages: Array<string>; notAfter?: number }
export type UploadLastResortKeyPackageParams = { keyPackage: string }
export type FetchKeyPackagesParams = { did: string; count?: number }

export type FetchTopicParams = {
  topicID: string
  /** Exclusive cursor: entries after this sequenceID. */
  after?: string
  limit?: number
}

export type FetchTopicResult = {
  messages: Array<{
    sequenceID: string
    senderDID: string
    topicID: string
    payload: string
  }>
  head: string | null
  oldest: string | null
  /** Removed log frames after the exclusive cursor, from the same snapshot as messages and head. */
  gap: boolean
}

export type ReceiveOptions = {
  after?: string
}

export type RegisterWakeParams = {
  /** Opaque sender tag matching the hub's configured sender, e.g. 'webpush' or 'expo'. */
  kind: string
  /** The push endpoint. Opaque to the hub. */
  endpoint: string
  /** base64url, from `createWakeKeys`. */
  publicKey: string
  /** base64url, from `createWakeKeys`. */
  authSecret: string
  /** When this registration expires, in seconds since the epoch. */
  expiresAt?: number
}

type ReceiveMessage = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  /**
   * Where the frame sits in its topic's log, present iff it is log-class. `sequenceID` names a place
   * in this recipient's delivery queue instead — a different sequence — so a caller advancing a log
   * cursor over a pushed frame reads this one.
   */
  logPosition?: string
}

type ReceiveAck = {
  ack: Array<string>
}

export class HubClient {
  #client: Client<HubProtocol>

  constructor(params: HubClientParams) {
    this.#client =
      'client' in params
        ? params.client
        : new Client<HubProtocol>({
            identity: params.identity,
            serverID: params.serverID,
            requestTimeoutMs: params.requestTimeoutMs,
            transport: new ClientTransport<HubProtocol>({
              url: params.url,
              fetch: params.fetch,
              maxResponseBytes: params.maxResponseBytes,
              maxEventBytes: params.maxEventBytes,
            }),
          })
  }

  dispose(reason?: unknown): Promise<void> {
    return this.#client.dispose(reason)
  }

  publish(params: PublishParams): RequestCall<{ sequenceID: string }> {
    return validateCall(
      this.#client.request('hub/v1/publish', {
        param: {
          topicID: params.topicID,
          // Standard Base64 — the wire schema declares contentEncoding 'base64' and the server
          // decodes with fromB64; toB64U's -/_ alphabet would fail that decode.
          payload: toB64(params.payload),
          retain: params.retain,
          // Absent and null are different requests — null is the empty-topic sentinel — so the key
          // is only sent when the caller actually set it.
          ...('expectedHead' in params ? { expectedHead: params.expectedHead } : {}),
          publishID: params.publishID,
        },
      }),
    )
  }

  subscribe(params: SubscribeParams): RequestCall<{ subscribed: boolean; generation: string }> {
    return validateCall(
      this.#client.request('hub/v1/subscribe', {
        param: { topicID: params.topicID, retention: params.retention },
      }),
    )
  }

  /** Pull a topic's log. The hub gates this on the caller's own subscription. */
  fetchTopic(params: FetchTopicParams): RequestCall<FetchTopicResult> {
    const call = this.#client.request('hub/v1/topic/fetch', {
      param: { topicID: params.topicID, after: params.after, limit: params.limit },
    })
    return validateCall(call)
  }

  unsubscribe(params: UnsubscribeParams): RequestCall<{ unsubscribed: boolean }> {
    return validateCall(
      this.#client.request('hub/v1/unsubscribe', {
        param: { topicID: params.topicID, expectedGeneration: params.expectedGeneration },
      }),
    )
  }

  receive(
    options?: ReceiveOptions,
  ): ChannelCall<ReceiveMessage, ReceiveAck, Record<string, never>> {
    const channel = this.#client.createChannel('hub/v1/receive', {
      param: {
        after: options?.after,
      },
    })
    const readable = channel.readable.pipeThrough(
      transform<ReceiveMessage, ReceiveMessage>(
        (frame: ReceiveMessage, controller: { enqueue(value: ReceiveMessage): void }) => {
          const validation = validateReceive(frame)
          if (validation.issues != null) {
            throw new HubProtocolError({
              procedure: channel.procedure,
              message: 'Invalid receive frame',
              issues: validation.issues,
            })
          }
          controller.enqueue(frame)
        },
      ),
    )
    return Object.assign(validateCall(channel), {
      readable,
      writable: channel.writable,
      send: channel.send,
      close: channel.close,
      dispose: channel.dispose,
    })
  }

  /**
   * Upload single-use key packages to the caller's ordinary pool.
   *
   * `notAfter` is when every package in this batch expires, in seconds — take it from the minted
   * package's own MLS lifetime. Omit it and the hub keeps the entries forever, which means a pool
   * that has gone stale still holds the per-DID cap against every future upload. `@kumiai/mls-hub`'s
   * key package pool passes it for you.
   */
  uploadKeyPackages(params: UploadKeyPackagesParams): RequestCall<{ stored: number }> {
    return validateCall(
      this.#client.request('hub/v1/keypackage/upload', {
        // An explicit `notAfter: undefined` fails the wire schema's `integer` check on some
        // transports (unlike JSON, they don't drop `undefined` properties) — omit the key instead.
        param: {
          keyPackages: params.keyPackages,
          ...(params.notAfter != null ? { notAfter: params.notAfter } : {}),
        },
      }),
    )
  }

  /**
   * Upload the caller's single reusable last-resort key package, replacing any previous one. The
   * hub serves it without consuming it once the ordinary pool runs dry, so the caller stays
   * addable to a group. Generate it with `createLastResortKeyPackageBundle` from `@kumiai/mls` —
   * an ordinary package sent here would be handed out twice, which is init-key reuse.
   *
   * Two obligations sit on the caller, and both fail SILENTLY — the hub reports success either way:
   *
   * - **Re-upload before `LAST_RESORT_LIFETIME_DAYS` (90) elapses.** The hub stores opaque bytes
   *   and cannot see the expiry, so it goes on reporting the slot full while serving a dead package
   *   that every inviter refuses. Uploading once at enrolment buys 90 days, not forever.
   * - **Retain the bundle's `privatePackage` for as long as it may be reused.** Deleting it after
   *   a Welcome — as a host correctly would for an ordinary, single-use bundle — makes the member
   *   silently unaddable forever, the exact outage this slot exists to prevent.
   */
  uploadLastResortKeyPackage(
    params: UploadLastResortKeyPackageParams,
  ): RequestCall<{ stored: number }> {
    return validateCall(
      this.#client.request('hub/v1/keypackage/upload', {
        param: { keyPackages: [params.keyPackage], lastResort: true },
      }),
    )
  }

  /**
   * The caller's own key-package inventory: live pool depth, and a digest of the last-resort slot
   * (`null` when empty).
   *
   * Answers only for the authenticated caller — there is no way to ask about another DID, because a
   * query that could would report exactly when a drain against that DID had succeeded.
   *
   * The digest is `keyPackageDigest` from `@kumiai/hub-protocol` over the stored string. Compare it
   * against a digest of your own retained package to catch a hub that lost the slot or is holding
   * something else.
   */
  keyPackageStatus(): RequestCall<{ count: number; lastResort: string | null }> {
    return validateCall(this.#client.request('hub/v1/keypackage/status', { param: {} }))
  }

  fetchKeyPackages(params: FetchKeyPackagesParams): RequestCall<{ keyPackages: Array<string> }> {
    const call = this.#client.request('hub/v1/keypackage/fetch', {
      param: { did: params.did, count: params.count },
    })
    return validateCall(call)
  }

  /**
   * Register this device's push endpoint, replacing any previous one.
   *
   * The hub seals every wake to `publicKey`, so re-registering with fresh keys is what rotation
   * means. A hub configured without wake support refuses with the `WakeNotSupportedError` wire
   * code rather than accepting a registration it would never act on.
   */
  registerWake(params: RegisterWakeParams): RequestCall<{ registered: boolean }> {
    return validateCall(
      this.#client.request('hub/v1/wake/register', {
        param: {
          kind: params.kind,
          endpoint: params.endpoint,
          publicKey: params.publicKey,
          authSecret: params.authSecret,
          // An explicit `undefined` fails the wire schema's `integer` check on transports that do
          // not drop undefined properties — omit the key instead.
          ...(params.expiresAt != null ? { expiresAt: params.expiresAt } : {}),
        },
      }),
    )
  }

  /** Remove this device's push endpoint. `unregistered: false` means there was nothing stored. */
  unregisterWake(): RequestCall<{ unregistered: boolean }> {
    return validateCall(this.#client.request('hub/v1/wake/unregister', { param: {} }))
  }
}
