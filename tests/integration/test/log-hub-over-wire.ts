import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { HubClient } from '@kumiai/hub-client'
import { type HubProtocol, hubErrorFromCode, type StoredMessage } from '@kumiai/hub-protocol'
import { type AuthorizeHook, createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'

/**
 * A {@link LogHub} over the REAL hub-server, reached over the real Enkaku wire.
 *
 * This is transport glue and nothing else: every publish, subscribe, fetch and delivery
 * crosses `hub/v1/publish`, `hub/v1/subscribe`, `hub/v1/topic/fetch` and `hub/v1/receive` on
 * an actual `createHub`, against an actual store. It substitutes no hub behaviour — the only
 * work here is the base64 the `hub/v1/receive` channel carries payloads as, which `LogHub`
 * states in bytes. `HubClient.publish` already takes bytes, so the publish side needs no
 * conversion.
 */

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

/**
 * The receive side, as a poll over `hub/v1/receive`'s channel. The channel is opened lazily on
 * first iteration because `createGroupPeer` calls `receive` during construction, and a peer
 * that is disposed before it ever reads must not leave a channel open.
 */
function receiveOverWire(client: HubClient): HubReceiveSubscription {
  let stopped = false
  let channel: ReturnType<HubClient['receive']> | undefined

  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<StoredMessage> {
      if (channel == null) {
        channel = client.receive()
        // The channel call itself rejects with 'Close' when the stream is closed, which is
        // the ordinary teardown path here and not an error anyone is waiting on.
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
      } catch {
        // Already closed by dispose.
      }
    },
    ack: async (sequenceID: string) => {
      // Ack requires the channel to exist — it is only ever called after the iterator
      // has yielded a message, which opens it above.
      await channel?.send({ ack: [sequenceID] })
    },
  }
}

/**
 * One member's connection: a {@link LogHub} plus the ability to drop the connection under it.
 *
 * `disconnect` is not a convenience. The hub binds ONE receive writer per DID and refuses a
 * second (`receive writer already bound`), which is right — two live push channels for one
 * member is a bug. So a member whose process died has to be modelled as a connection that went
 * away, not just a peer that stopped: leave the socket up and the restarted process is refused
 * its push channel, reads its backlog by pull, and then silently receives nothing live.
 */
export type WireConnection = LogHub & { disconnect: () => Promise<void> }

export function hubOverClient(params: {
  client: HubClient
  disconnect: () => Promise<void>
}): WireConnection {
  const { client, disconnect } = params
  const subscriptions: Array<HubReceiveSubscription> = []
  async function request<T>(call: PromiseLike<T>): Promise<T> {
    try {
      return await call
    } catch (error) {
      if (error instanceof RequestError)
        throw hubErrorFromCode({ code: error.code, message: error.message }) ?? error
      throw error
    }
  }
  return {
    subscribe: async ({ subscriberDID: _subscriberDID, topicID, ...subscribeOptions }) => {
      // The hub authenticates the subscriber from the connection, so the DID the caller
      // passes is not sent — it is already the connection's.
      await request(client.subscribe({ topicID, ...subscribeOptions }))
    },
    unsubscribe: async ({ subscriberDID: _subscriberDID, topicID }) => {
      await request(client.unsubscribe({ topicID }))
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
      const result = await request(
        client.fetchTopic({
          topicID: params.topicID,
          ...(params.after != null && { after: params.after }),
          ...(params.limit != null && { limit: params.limit }),
        }),
      )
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
      for (const subscription of subscriptions.splice(0)) subscription.return?.()
      await disconnect()
    },
  }
}

export type WireHub = {
  /** A LogHub for one member, over its own authenticated client connection. */
  connect: (identity: OwnIdentity) => WireConnection
  dispose: () => Promise<void>
}

export function createWireHub(
  options: { retentionSeconds?: number; maxDepth?: number; authorize?: AuthorizeHook } = {},
): WireHub {
  const crypto = createNapiCrypto()
  const store = createMemoryStore({
    retention: { max: options.retentionSeconds ?? 30 * 24 * 60 * 60 },
    maxDepth: options.maxDepth,
  })
  const hubIdentity = randomIdentity({ crypto })
  const firstTransports: HubTransports = new DirectTransports()
  const hub = createHub({
    crypto,
    identity: hubIdentity,
    store,
    transport: firstTransports.server,
    purge: false,
    authorize: options.authorize,
    receiveAuthCacheTTL: 0,
  })
  let firstUsed = false
  const connections = new Set<WireConnection>()

  function connect(identity: OwnIdentity): WireConnection {
    let transports: HubTransports
    if (firstUsed) {
      transports = new DirectTransports()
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

    const connection = hubOverClient({
      client,
      disconnect: async () => {
        connections.delete(connection)
        await transports.dispose()
      },
    })
    connections.add(connection)
    return connection
  }

  async function dispose(): Promise<void> {
    await Promise.all([...connections].map((connection) => connection.disconnect()))
    await hub.dispose()
    await firstTransports.dispose()
  }

  return { connect, dispose }
}
