import { type ChannelCall, Client, type ClientParams, type RequestCall } from '@enkaku/client'
import { ClientTransport, type ClientTransportParams } from '@enkaku/http-fetch'
import type { DataOf } from '@enkaku/protocol'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { toB64 } from '@sozai/codec'

import { checkHubCall, checkHubReceive, type ReceiveMessage } from './checks.js'

export type HubHTTPClientParams = Pick<
  ClientTransportParams,
  'fetch' | 'maxResponseBytes' | 'maxEventBytes'
> &
  Pick<ClientParams<HubProtocol>, 'identity' | 'serverID' | 'requestTimeoutMs' | 'verifyReply'> & {
    url: string
  }

export type HubClientParams = { client: Client<HubProtocol> } | HubHTTPClientParams

export type RegisterChainParams = DataOf<HubProtocol['hub/v1/chain/register']['param']>
export type RegisterChainResult = DataOf<HubProtocol['hub/v1/chain/register']['result']>
export type BindChainParams = DataOf<HubProtocol['hub/v1/chain/bind']['param']>
export type BindChainResult = DataOf<HubProtocol['hub/v1/chain/bind']['result']>
export type ProveChainParams = DataOf<HubProtocol['hub/v1/chain/prove']['param']>
export type ProveChainResult = DataOf<HubProtocol['hub/v1/chain/prove']['result']>
export type ChainInfoParams = DataOf<HubProtocol['hub/v1/chain/info']['param']>
export type ChainInfoResult = DataOf<HubProtocol['hub/v1/chain/info']['result']>
export type ControlChainParams = DataOf<HubProtocol['hub/v1/chain/control']['param']>
export type ControlChainResult = DataOf<HubProtocol['hub/v1/chain/control']['result']>

export type PublishParams = {
  node?: string
  topicID: string
  payload: Uint8Array
  retain?: 'log' | 'mailbox'
  expectedHead?: string | null
  publishID?: string
  rotation?: string
  handover?: string
  delegation?: string
  proof?: string
}

export type SubscribeParams = {
  requireBound?: string
  topicID: string
  retention?: number
  proof?: string
}
export type UnsubscribeParams = { topicID: string; expectedGeneration?: string }
export type UploadKeyPackagesParams = { keyPackages: Array<string>; notAfter?: number }
export type UploadLastResortKeyPackageParams = { keyPackage: string }
export type FetchKeyPackagesParams = { did: string; count?: number }

export type FetchTopicParams = {
  requireBound?: string
  node?: string
  topicID: string
  after?: string
  limit?: number
  proof?: string
  liveHead?: true
}

export type FetchTopicResult = DataOf<HubProtocol['hub/v1/topic/fetch']['result']>

export type ReceiveOptions = {
  after?: string
}

export type RegisterWakeParams = {
  kind: string
  endpoint: string
  publicKey: string
  authSecret: string
  expiresAt?: number
}

export type WireTransition = NonNullable<ReceiveMessage['transition']>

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
            verifyReply: params.verifyReply,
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

  info(): RequestCall<{ storeID: string }> {
    return checkHubCall(this.#client.request('hub/v1/info', { param: {} }))
  }

  registerChain(params: RegisterChainParams): RequestCall<RegisterChainResult> {
    return checkHubCall(this.#client.request('hub/v1/chain/register', { param: params }))
  }

  bindChain(params: BindChainParams): RequestCall<BindChainResult> {
    return checkHubCall(this.#client.request('hub/v1/chain/bind', { param: params }))
  }

  proveChain(params: ProveChainParams): RequestCall<ProveChainResult> {
    return checkHubCall(this.#client.request('hub/v1/chain/prove', { param: params }))
  }

  chainInfo(params: ChainInfoParams): RequestCall<ChainInfoResult> {
    return checkHubCall(this.#client.request('hub/v1/chain/info', { param: params }))
  }

  controlChain(params: ControlChainParams): RequestCall<ControlChainResult> {
    return checkHubCall(this.#client.request('hub/v1/chain/control', { param: params }))
  }

  publish(params: PublishParams): RequestCall<{ sequenceID: string }> {
    return checkHubCall(
      this.#client.request('hub/v1/publish', {
        param: {
          topicID: params.topicID,
          payload: toB64(params.payload),
          node: params.node,
          retain: params.retain,
          ...('expectedHead' in params ? { expectedHead: params.expectedHead } : {}),
          publishID: params.publishID,
          rotation: params.rotation,
          handover: params.handover,
          delegation: params.delegation,
          proof: params.proof,
        },
      }),
    )
  }

  subscribe(params: SubscribeParams): RequestCall<{ subscribed: boolean; generation: string }> {
    return checkHubCall(
      this.#client.request('hub/v1/subscribe', {
        param: {
          topicID: params.topicID,
          retention: params.retention,
          proof: params.proof,
          requireBound: params.requireBound,
        },
      }),
    )
  }

  fetchTopic(params: FetchTopicParams): RequestCall<FetchTopicResult> {
    const call = this.#client.request('hub/v1/topic/fetch', {
      param: {
        topicID: params.topicID,
        requireBound: params.requireBound,
        after: params.after,
        node: params.node,
        limit: params.limit,
        proof: params.proof,
        liveHead: params.liveHead,
      },
    })
    return checkHubCall(call)
  }

  unsubscribe(params: UnsubscribeParams): RequestCall<{ unsubscribed: boolean }> {
    return checkHubCall(
      this.#client.request('hub/v1/unsubscribe', {
        param: { topicID: params.topicID, expectedGeneration: params.expectedGeneration },
      }),
    )
  }

  receive(
    options?: ReceiveOptions,
  ): ChannelCall<ReceiveMessage, ReceiveAck, Record<string, never>> {
    return checkHubReceive(
      this.#client.createChannel('hub/v1/receive', { param: { after: options?.after } }),
    )
  }

  uploadKeyPackages(params: UploadKeyPackagesParams): RequestCall<{ stored: number }> {
    return checkHubCall(
      this.#client.request('hub/v1/keypackage/upload', {
        param: {
          keyPackages: params.keyPackages,
          ...(params.notAfter != null ? { notAfter: params.notAfter } : {}),
        },
      }),
    )
  }

  uploadLastResortKeyPackage(
    params: UploadLastResortKeyPackageParams,
  ): RequestCall<{ stored: number }> {
    return checkHubCall(
      this.#client.request('hub/v1/keypackage/upload', {
        param: { keyPackages: [params.keyPackage], lastResort: true },
      }),
    )
  }

  keyPackageStatus(): RequestCall<{ count: number; lastResort: string | null }> {
    return checkHubCall(this.#client.request('hub/v1/keypackage/status', { param: {} }))
  }

  fetchKeyPackages(params: FetchKeyPackagesParams): RequestCall<{ keyPackages: Array<string> }> {
    const call = this.#client.request('hub/v1/keypackage/fetch', {
      param: { did: params.did, count: params.count },
    })
    return checkHubCall(call)
  }

  registerWake(params: RegisterWakeParams): RequestCall<{ registered: boolean }> {
    return checkHubCall(
      this.#client.request('hub/v1/wake/register', {
        param: {
          kind: params.kind,
          endpoint: params.endpoint,
          publicKey: params.publicKey,
          authSecret: params.authSecret,
          ...(params.expiresAt != null ? { expiresAt: params.expiresAt } : {}),
        },
      }),
    )
  }

  unregisterWake(): RequestCall<{ unregistered: boolean }> {
    return checkHubCall(this.#client.request('hub/v1/wake/unregister', { param: {} }))
  }
}
