import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { Identity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'

export type CreateHubClientOptions = {
  /**
   * The hub's DID, resolved per (re)connect by the spawning caller — from the
   * local hub row when it records one, otherwise from the hub's `/info`. Every
   * token this client signs names it as the audience, and a hub always refuses a
   * token that names nobody. Absent only when discovery failed: the connection
   * is then attempted anyway and refused by the hub, which is what triggers the
   * next discovery.
   */
  serverID?: string
}

export type CreateHubClient = (
  hubURL: string,
  opts?: CreateHubClientOptions,
) => Promise<Client<HubProtocol>>

export type CreateHTTPHubClientParams = {
  identity: Identity
  fetch?: typeof globalThis.fetch
  /**
   * Fallback audience for every client this factory builds, for a caller that
   * knows the hub's DID up front. Per-call `serverID` wins when set.
   */
  serverID?: string
}

export function createHTTPHubClient(params: CreateHTTPHubClientParams): CreateHubClient {
  return async (hubURL: string, opts?: CreateHubClientOptions) => {
    const transport = new ClientTransport<HubProtocol>({ url: hubURL, fetch: params.fetch })
    return new Client<HubProtocol>({
      transport,
      identity: params.identity,
      serverID: opts?.serverID ?? params.serverID,
      // The hub is a blind relay: no MLS roster, and a `Server` whose DID cache
      // cannot be relied on across this client's reconnect churn. Embed the long
      // form on every hub-facing token so a `did:peer:4` device's short-form
      // `iss` self-resolves at the hub instead of throwing `Unknown DID`.
      embedLongForm: true,
    })
  }
}
