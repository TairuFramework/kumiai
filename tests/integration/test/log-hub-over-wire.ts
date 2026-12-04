import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { HubClient } from '@kumiai/hub-client'
import { type HubProtocol, hubErrorFromCode, type StoredMessage } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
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
          const message = next.value
          yield {
            sequenceID: message.sequenceID,
            senderDID: message.senderDID,
            topicID: message.topicID,
            payload: fromBase64(message.payload),
            ...(message.logPosition != null && { logPosition: message.logPosition }),
          } as StoredMessage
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
  connect: (identity: OwnIdentity) => WireConnection
  dispose: () => Promise<void>
}

const crypto = createNapiCrypto()

export function createWireHub(options: { retentionSeconds?: number } = {}): WireHub {
  const store = createMemoryStore({
    retention: { max: options.retentionSeconds ?? 30 * 24 * 60 * 60 },
  })
  const hubIdentity = randomIdentity({ crypto })
  const firstTransports: HubTransports = new DirectTransports()
  const allTransports: Array<HubTransports> = [firstTransports]
  const hub = createHub({
    crypto,
    identity: hubIdentity,
    store,
    transport: firstTransports.server,
    purge: false,
  })
  let firstUsed = false
  const subscriptions: Array<HubReceiveSubscription> = []

  function connect(identity: OwnIdentity): WireConnection {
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
      subscribe: async ({ subscriberDID: _subscriberDID, topicID, ...subscribeOptions }) => {
        await client.subscribe({ topicID, ...subscribeOptions })
      },
      unsubscribe: async ({ subscriberDID: _subscriberDID, topicID }) => {
        await client.unsubscribe({ topicID })
      },
      publish: async (params) => {
        try {
          return await client.publish({
            topicID: params.topicID,
            payload: params.payload,
            ...(params.retain != null && { retain: params.retain }),
            ...('expectedHead' in params && { expectedHead: params.expectedHead }),
            ...(params.publishID != null && { publishID: params.publishID }),
          })
        } catch (error) {
          if (error instanceof RequestError)
            throw hubErrorFromCode({ code: error.code, message: error.message }) ?? error
          throw error
        }
      },
      fetchTopic: async (params) => {
        const result = await client.fetchTopic({
          topicID: params.topicID,
          ...(params.after != null && { after: params.after }),
          ...(params.limit != null && { limit: params.limit }),
        })
        return {
          messages: result.messages.map(
            (message) =>
              ({
                sequenceID: message.sequenceID,
                senderDID: message.senderDID,
                topicID: message.topicID,
                payload: fromBase64(message.payload),
              }) as StoredMessage,
          ),
          head: result.head ?? null,
          oldest: result.oldest ?? null,
          gap: result.gap,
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
