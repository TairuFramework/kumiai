import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { Identity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { Fetch } from '@sozai/runtime'

export type CreateHubClientOptions = {
  /**
   * The hub's DID, the audience of every token this client signs; a hub refuses a token naming
   * nobody. Absent only when discovery failed: the hub's refusal then triggers the next discovery.
   */
  serverID?: string
}

export type CreateHubClient = (
  hubURL: string,
  opts?: CreateHubClientOptions,
) => Promise<Client<HubProtocol>>

export type CreateHTTPHubClientParams = {
  identity: Identity
  fetch?: Fetch
  /** Fallback audience for every client built here. Per-call `serverID` wins. */
  serverID?: string
}

export function createHTTPHubClient(params: CreateHTTPHubClientParams): CreateHubClient {
  return async (hubURL: string, opts?: CreateHubClientOptions) => {
    const transport = new ClientTransport<HubProtocol>({ url: hubURL, fetch: params.fetch })
    return new Client<HubProtocol>({
      transport,
      identity: params.identity,
      serverID: opts?.serverID ?? params.serverID,
      // The hub has no roster and no reliable DID cache across reconnects: without the long form,
      // a `did:peer:4` short-form `iss` throws `Unknown DID` there.
      embedLongForm: true,
    })
  }
}
