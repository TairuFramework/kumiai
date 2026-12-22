import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { randomIdentity, type SigningIdentity } from '@kokuin/token'
import { HubClient, type ReceiveMessage } from '@kumiai/hub-client'
import { type HubProtocol, hubErrorFromCode, type StoredMessage } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'
import { fromB64, toB64 } from '@sozai/codec'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

function decodeMessage(message: ReceiveMessage): StoredMessage {
  return {
    sequenceID: message.sequenceID,
    senderDID: message.senderDID,
    topicID: message.topicID,
    payload: fromB64(message.payload),
    ...(message.node != null ? { nodeID: message.node } : {}),
    ...(message.logPosition != null ? { logPosition: message.logPosition } : {}),
    ...(message.transition != null
      ? {
          transition: {
            rotation: fromB64(message.transition.rotation),
            handover:
              message.transition.handover != null ? fromB64(message.transition.handover) : null,
            delegation:
              message.transition.delegation != null ? fromB64(message.transition.delegation) : null,
          },
        }
      : {}),
  }
}

async function request<T>(call: PromiseLike<T>): Promise<T> {
  try {
    return await call
  } catch (error) {
    if (error instanceof RequestError)
      throw hubErrorFromCode({ code: error.code, message: error.message }) ?? error
    throw error
  }
}

function receiveOverWire(client: HubClient): HubReceiveSubscription {
  let stopped = false
  let channel: ReturnType<HubClient['receive']> | undefined

  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<StoredMessage> {
      if (channel == null) {
        channel = client.receive()
        void Promise.resolve(channel).catch(() => {})
      }
      const reader = channel.readable.getReader()
      try {
        while (!stopped) {
          const next = await reader.read()
          if (next.done || next.value == null) return
          yield decodeMessage(next.value)
        }
      } finally {
        reader.releaseLock()
      }
    },
    return: () => {
      stopped = true
      try {
        channel?.close()
      } catch {}
    },
    ack: async (sequenceID: string) => {
      await channel?.send({ ack: [sequenceID] })
    },
  }
}

export type WireConnection = LogHub & { disconnect: () => Promise<void> }

export type WireHub = {
  connect: (identity: SigningIdentity) => WireConnection
  dispose: () => Promise<void>
}

const crypto = createNapiCrypto()

export function createWireHub(
  options: { retentionSeconds?: number; authenticated?: boolean; authorize?: AuthorizeHook } = {},
): WireHub {
  const store = createMemoryStore({
    retention: { max: options.retentionSeconds ?? 30 * 24 * 60 * 60 },
  })
  const hubIdentity = randomIdentity({ crypto })
  const firstTransports: HubTransports = new DirectTransports()
  const allTransports: Array<HubTransports> = [firstTransports]
  const hub = createHub({
    authorize: options.authorize,
    crypto,
    identity: hubIdentity,
    store,
    transport: firstTransports.server,
    purge: false,
    signReply: options.authenticated === true,
    ...(options.authenticated
      ? {
          rateLimits: {
            perDID: { rate: 10000, burst: 10000 },
            perTopic: { rate: 10000, burst: 10000 },
          },
        }
      : {}),
  })
  let firstUsed = false
  const subscriptions: Array<HubReceiveSubscription> = []

  function connect(identity: SigningIdentity): WireConnection {
    let transports: HubTransports
    if (firstUsed) {
      transports = new DirectTransports()
      allTransports.push(transports)
      hub.server.handle(transports.server)
    } else {
      transports = firstTransports
      firstUsed = true
    }
    const client = new HubClient({
      client: new Client<HubProtocol>({
        transport: transports.client,
        identity,
        serverID: hubIdentity.id,
      }),
    })

    return {
      info: async () => await client.info(),
      chain: options.authenticated
        ? {
            audience: hubIdentity.id,
            register: ({ genesisKey, genesis }) =>
              request(
                client.registerChain({ genesisKey: toB64(genesisKey), genesis: toB64(genesis) }),
              ),
            prove: ({ proof }) => request(client.proveChain({ proof: toB64(proof) })),
            bind: (params) => request(client.bindChain(params)),
            control: ({ statement }) =>
              request(client.controlChain({ statement: toB64(statement) })),
            info: async (params) => {
              const result = await request(client.chainInfo(params))
              return {
                ...result,
                genesis: fromB64(result.genesis),
                controllerKey: result.controllerKey == null ? null : fromB64(result.controllerKey),
                handovers: result.handovers.map((handover) => fromB64(handover)),
              }
            },
          }
        : undefined,
      subscribe: async ({ topicID, retention, proof, requireBound }) => {
        const signedProof = await proof?.()
        await request(client.subscribe({ topicID, retention, proof: signedProof, requireBound }))
      },
      unsubscribe: async ({ subscriberDID: _subscriberDID, topicID }) => {
        await client.unsubscribe({ topicID })
      },
      publish: async (params) => {
        const proof = await params.proof?.()
        return await request(
          client.publish({
            topicID: params.topicID,
            payload: params.payload,
            node: params.node,
            retain: params.retain,
            ...('expectedHead' in params ? { expectedHead: params.expectedHead } : {}),
            publishID: params.publishID,
            proof,
            ...(params.transition != null ? { rotation: toB64(params.transition.rotation) } : {}),
            ...(params.transition?.handover != null
              ? { handover: toB64(params.transition.handover) }
              : {}),
            ...(params.transition?.delegation != null
              ? { delegation: toB64(params.transition.delegation) }
              : {}),
          }),
        )
      },
      fetchTopic: async (params) => {
        const proof = await params.proof?.()
        const result = await request(
          client.fetchTopic({
            topicID: params.topicID,
            node: params.node,
            after: params.after,
            limit: params.limit,
            liveHead: params.liveHead,
            requireBound: params.requireBound,
            proof,
          }),
        )
        return {
          ...result,
          messages: result.messages.map((message) =>
            decodeMessage({ ...message, logPosition: message.sequenceID }),
          ),
        }
      },
      receive: () => {
        const subscription = receiveOverWire(client)
        subscriptions.push(subscription)
        return subscription
      },
      disconnect: async () => {
        const index = allTransports.indexOf(transports)
        if (index >= 0) allTransports.splice(index, 1)
        await transports.dispose()
      },
    }
  }

  async function dispose(): Promise<void> {
    for (const subscription of subscriptions) subscription.return?.()
    await hub.server.dispose()
    await Promise.all(allTransports.map((transports) => transports.dispose()))
  }

  return { connect, dispose }
}
