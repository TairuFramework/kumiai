import type { Client } from '@enkaku/client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { fromB64, toB64 } from '@sozai/codec'

import { HubClient } from './client.js'
import { rethrowHubError } from './hub-errors.js'
import type { RunHubConnectionRequest } from './hub-like-types.js'
import { pacedRequest } from './paced-request.js'
import type { RequestPacer } from './request-pacer.js'

type CreateChainParams = {
  runOnConnection: RunHubConnectionRequest
  ready: () => Promise<Client<HubProtocol>>
  track: <TResult>(task: Promise<TResult>) => Promise<TResult>
  assertCurrent: (client: Client<HubProtocol>, connection: number) => void
  getConnection: () => number
  getAudience: () => string
  pacer: RequestPacer
  signal: AbortSignal
}

export function createChain(params: CreateChainParams): HubChainCapability {
  function request<Result>(invoke: (client: HubClient) => Promise<Result>): Promise<Result> {
    return params.track(run(invoke))
  }
  async function run<Result>(invoke: (client: HubClient) => Promise<Result>): Promise<Result> {
    const client = await params.ready()
    const connection = params.getConnection()
    return await pacedRequest({
      pacer: params.pacer,
      signal: params.signal,
      request: async () => {
        params.assertCurrent(client, connection)
        return await params
          .runOnConnection({ client, connection, request: () => invoke(new HubClient({ client })) })
          .finally(() => params.assertCurrent(client, connection))
          .catch(rethrowHubError)
      },
    })
  }
  return {
    get audience() {
      return params.getAudience()
    },
    register: ({ genesisKey, genesis }) =>
      request((client) =>
        client.registerChain({ genesisKey: toB64(genesisKey), genesis: toB64(genesis) }),
      ),
    bind: (input) => request((client) => client.bindChain(input)),
    prove: ({ proof }) => request((client) => client.proveChain({ proof: toB64(proof) })),
    info: async (input) => {
      const result = await request((client) => client.chainInfo(input))
      return {
        ...result,
        genesis: fromB64(result.genesis),
        controllerKey: result.controllerKey == null ? null : fromB64(result.controllerKey),
        handovers: result.handovers.map((handover) => fromB64(handover)),
      }
    },
    control: ({ statement }) =>
      request((client) => client.controlChain({ statement: toB64(statement) })),
  }
}
