import type { ChannelCall, Client } from '@enkaku/client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, LogHub, MailboxHub } from '@kumiai/hub-tunnel'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { RequestPacer } from './request-pacer.js'

export type CreateHubLikeParams = {
  runtime: Runtime
  /**
   * Builds a fresh `Client<HubProtocol>` bound to one hub URL + device identity.
   * Called once on the first connect and again on every reconnect. Injected
   * rather than constructed here so the adapter is testable against a fake
   * client without standing up HTTP. The signal is the adapter's own: a factory
   * that reaches the network (hub discovery) must abandon it on dispose, or
   * teardown waits out a request to a hub that is not answering.
   */
  createClient: (signal: AbortSignal) => Client<HubProtocol> | Promise<Client<HubProtocol>>
  /** Authenticated DID of this device — drains receive and stamps publishes. */
  localDID: string
  /**
   * Called when the hub refused a request with `ACCESS_DENIED`, awaited before
   * the reconnect backoff so anything it corrects is in place for the next dial.
   * That code conflates a refused audience with a refused caller, so which one it
   * was is the handler's to work out, not the adapter's.
   */
  onAccessDenied?: () => Promise<void>
  logger?: Logger
  ackFlushMs?: number
  ackFlushMax?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  backoffJitter?: number
  /**
   * Paces every request the hub counts against this device's DID: publish, subscribe and
   * unsubscribe. Defaults to {@link HUB_REQUEST_PACE}.
   */
  pacer?: RequestPacer
}

// The wire shape pushed by the hub over `hub/receive`: `payload` is a base64
// string on the wire, decoded to bytes before it reaches a consumer.
export type HubReceiveMessage = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  // Present iff the frame is log-class. `sequenceID` above names a place in THIS
  // device's delivery queue — a different sequence, which the recipient cannot
  // translate into a log position, so the hub reports it or nobody can.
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
   * Deliver only frames the hub attested as sent by this DID.
   *
   * The narrowing happens on the fan-out, before anything is queued and long
   * before anything is decrypted, which is what a directed session needs: MLS
   * consumes a per-sender ratchet generation on open, so a session that opens a
   * frame belonging to another has DESTROYED it — the session it was for waits
   * out its idle timeout with nothing raised anywhere.
   */
  senderDID?: string
  /**
   * Deliver only frames published to this topic.
   *
   * The tunnel transport already asks for this (`hub.receive({ subscriberDID: localDID,
   * topicID: receiveTopicID })`), and until it was honoured here the request
   * went nowhere. It has to be applied on the fan-out for the same reason
   * `senderDID` does: the encrypting transport decrypts a frame before the
   * topic demux one layer in ever sees it, so a sink handed another lane's
   * frame has consumed a ratchet generation and destroyed it.
   */
  topicID?: string
}

export type DeviceHubReceiveParams = { subscriberDID: string } & DeviceHubReceiveOptions

/**
 * The device hub as this package uses it: a `MailboxHub` whose `receive` also
 * takes {@link DeviceHubReceiveOptions}. Declared because the tunnel transport
 * takes the narrower `MailboxHub`, so a caller that needs a filtered drain has
 * to hold this type to ask for one.
 */
export type DeviceHub = MailboxHub & {
  receive: (params: DeviceHubReceiveParams) => HubReceiveSubscription
}

/**
 * The reconnecting adapter itself, as its owner holds it: a hub, plus the two
 * things only whoever built the connection can do — retry it now, and close it.
 * Kept off {@link DeviceHub} because that is the surface a tunnel session
 * consumes, and a session has no connection of its own to retry.
 */
export type ReconnectingDeviceHub = LogHub &
  DeviceHub & {
    /** Try the hub now rather than when the backoff says so. */
    retryNow: () => Promise<boolean>
    dispose: () => Promise<void>
  }
