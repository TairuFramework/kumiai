import type { ChannelCall, Client } from '@enkaku/client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, LogHub, MailboxHub } from '@kumiai/hub-tunnel'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { RequestPacer } from './request-pacer.js'

export type CreateHubLikeParams = {
  runtime: Runtime
  /**
   * Builds a fresh client for one hub URL and device identity, on every connect. A factory that
   * reaches the network must abandon it when `signal` aborts, or dispose waits on a silent hub.
   */
  createClient: (signal: AbortSignal) => Client<HubProtocol> | Promise<Client<HubProtocol>>
  /** Authenticated DID of this device — drains receive and stamps publishes. */
  localDID: string
  /**
   * Called on an `ACCESS_DENIED` refusal, awaited before the reconnect so its fix applies to the
   * next dial. The code conflates a refused audience with a refused caller; the handler tells them
   * apart.
   */
  onAccessDenied?: () => Promise<void>
  logger?: Logger
  ackFlushMs?: number
  ackFlushMax?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  backoffJitter?: number
  /** Paces the requests the hub counts against this DID. Defaults to `HUB_REQUEST_PACE`. */
  pacer?: RequestPacer
}

// `payload` is base64 on the wire, decoded before it reaches a consumer.
export type HubReceiveMessage = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  // Present iff the frame is log-class. `sequenceID` is a place in this device's delivery queue,
  // not the log, so only the hub can report this.
  logPosition?: string
}

export type ReceiveChannel = ChannelCall<
  HubReceiveMessage,
  { ack: Array<string> },
  Record<string, never>
>

/** What a subscriber may narrow its own drain to, beyond its DID. */
export type DeviceHubReceiveOptions = {
  /**
   * Deliver only frames the hub attested as sent by this DID. Applied on the fan-out, before
   * decryption: opening another session's frame consumes its MLS ratchet generation and DESTROYS
   * it, silently starving that session.
   */
  senderDID?: string
  /**
   * Deliver only frames published to this topic. Applied on the fan-out for the same reason as
   * `senderDID`: the encrypting transport decrypts before any topic demux sees the frame.
   */
  topicID?: string
}

export type DeviceHubReceiveParams = { subscriberDID: string } & DeviceHubReceiveOptions

/** A `MailboxHub` whose `receive` also takes {@link DeviceHubReceiveOptions}. */
export type DeviceHub = MailboxHub & {
  receive: (params: DeviceHubReceiveParams) => HubReceiveSubscription
}

/**
 * The reconnecting hub as its owner holds it: a {@link DeviceHub} that can also be retried now and
 * closed. Kept off `DeviceHub`, which tunnel sessions consume and which owns no connection.
 */
export type ReconnectingDeviceHub = LogHub &
  DeviceHub & {
    /** Try the hub now rather than when the backoff says so. */
    retryNow: () => Promise<boolean>
    dispose: () => Promise<void>
  }
