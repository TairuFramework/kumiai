import type { ChannelCall, Client } from '@enkaku/client'
import type { ClientTransportOf } from '@enkaku/protocol'
import type { CryptoProvider } from '@kokuin/crypto'
import type { SigningIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type {
  HubReceiveSubscription,
  LogHub,
  MailboxHub,
  MailboxHubEvent,
} from '@kumiai/hub-tunnel'
import type { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { RequestPacer } from './request-pacer.js'

export type HubCandidate = {
  address: string
  createTransport: (signal: AbortSignal) => Promise<ClientTransportOf<HubProtocol>>
}

export type AuthenticatedHubParams = {
  candidates?: (signal: AbortSignal) => Promise<Array<HubCandidate>>
  onCandidate?: (address: string) => void
  identity: SigningIdentity
  getHubDID: () => string | undefined
  resolveHubDID?: (signal: AbortSignal) => Promise<string>
  crypto?: CryptoProvider
  createTransport: (
    signal: AbortSignal,
  ) => ClientTransportOf<HubProtocol> | Promise<ClientTransportOf<HubProtocol>>
  requestTimeoutMs?: number
}

export type HubAccessDenial = { refusedDID?: string; address?: string }

type HubLikeBaseParams = {
  hubStoreID?: string
  runtime: Runtime
  localDID: string
  onAccessDenied?: (denial: HubAccessDenial) => Promise<boolean>
  logger?: Logger
  ackFlushMs?: number
  ackFlushMax?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  backoffJitter?: number
  pacer?: RequestPacer
}

export type CreateHubLikeParams = HubLikeBaseParams & {
  createClient: (signal: AbortSignal) => Client<HubProtocol> | Promise<Client<HubProtocol>>
  authenticatedHub?: never
}

export type CreateAuthenticatedHubLikeParams = HubLikeBaseParams & {
  authenticatedHub: AuthenticatedHubParams
  createClient?: never
}

export type HubReceiveMessage = {
  node?: string
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  logPosition?: string
  transition?: {
    rotation: string
    handover?: string
    delegation?: string
  }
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

export type HubLikeEvent =
  | Exclude<MailboxHubEvent, { type: 'disconnected' | 'subscriptionFailed' }>
  | { type: 'disconnected'; error?: unknown }
  | { type: 'subscriptionFailed'; topicID: string; error: unknown }

export type HubLikeEvents = EventEmitter<{ status: HubLikeEvent }>

export type AssertCurrentParams = {
  client: Client<HubProtocol>
  connection: number
  sent?: boolean
}

export type HubConnectionRequestParams<Result> = {
  client: Client<HubProtocol>
  connection: number
  request: () => Result | PromiseLike<Result>
}

export type RunHubConnectionRequest = <Result>(
  params: HubConnectionRequestParams<Result>,
) => Promise<Result>

export type ReconnectingDeviceHub = Omit<LogHub & DeviceHub, 'events'> & {
  readonly connected: boolean
  readonly events?: HubLikeEvents
  pinStoreID: (storeID: string) => void
  checkStream?: (signal: AbortSignal) => (() => void) | undefined
  reconnect: () => Promise<boolean>
  retryNow: () => Promise<boolean>
  dispose: () => Promise<void>
}
