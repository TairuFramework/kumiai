import type { ChannelCall, Client } from '@enkaku/client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, LogHub, MailboxHub } from '@kumiai/hub-tunnel'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { RequestPacer } from './request-pacer.js'

export type CreateHubLikeParams = {
  runtime: Runtime
  createClient: (signal: AbortSignal) => Client<HubProtocol> | Promise<Client<HubProtocol>>
  localDID: string
  onAccessDenied?: () => Promise<void>
  logger?: Logger
  ackFlushMs?: number
  ackFlushMax?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  backoffJitter?: number
  pacer?: RequestPacer
}

export type HubReceiveMessage = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  logPosition?: string
}

export type ReceiveChannel = ChannelCall<
  HubReceiveMessage,
  { ack: Array<string> },
  Record<string, never>
>

export type DeviceHubReceiveOptions = {
  senderDID?: string
  topicID?: string
}

export type DeviceHubReceiveParams = { subscriberDID: string } & DeviceHubReceiveOptions

export type DeviceHub = MailboxHub & {
  receive: (params: DeviceHubReceiveParams) => HubReceiveSubscription
}

export type ReconnectingDeviceHub = LogHub &
  DeviceHub & {
    retryNow: () => Promise<boolean>
    dispose: () => Promise<void>
  }
