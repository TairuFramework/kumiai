import { Client, type ClientParams } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { CryptoProvider } from '@kokuin/crypto'
import type { Identity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { Fetch } from '@sozai/runtime'

export type CreateHubClientOptions = {
  crypto?: CryptoProvider
  serverID?: string
}

export type CreateHubClient = (
  hubURL: string,
  opts?: CreateHubClientOptions,
) => Promise<Client<HubProtocol>>

export type CreateHTTPHubClientParams = {
  crypto?: CryptoProvider
  verifyReply?: ClientParams<HubProtocol>['verifyReply']
  identity: Identity
  fetch?: Fetch
  serverID?: string
}

export function createHTTPHubClient(params: CreateHTTPHubClientParams): CreateHubClient {
  return async (hubURL: string, opts?: CreateHubClientOptions) => {
    const transport = new ClientTransport<HubProtocol>({ url: hubURL, fetch: params.fetch })
    return new Client<HubProtocol>({
      crypto: opts?.crypto ?? params.crypto,
      transport,
      identity: params.identity,
      serverID: opts?.serverID ?? params.serverID,
      embedLongForm: true,
      verifyReply: params.verifyReply,
    })
  }
}
