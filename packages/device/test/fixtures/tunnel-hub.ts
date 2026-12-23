import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type {
  HubBaseSubscribeParams,
  HubPublishParams,
  HubReceiveSubscription,
  LogHub,
  MailboxHubEvent,
} from '@kumiai/hub-tunnel'
import { EventEmitter } from '@sozai/event'

type Receiver = { did: string; topicID?: string; push(message: StoredMessage): void; end(): void }
type Claim = { did: string; topicID: string; signal?: AbortSignal }
export type TunnelHubRequest = {
  kind: 'publish' | 'subscribe' | 'unsubscribe'
  did: string
  topicID: string
}

export function createTunnelHub() {
  const receivers = new Set<Receiver>()
  const claims = new Set<Claim>()
  const events = new EventEmitter<{ status: MailboxHubEvent }>()
  const requests: Array<TunnelHubRequest> = []
  const acknowledged: Array<string> = []
  const published: Array<HubPublishParams> = []
  let sequence = 0

  const hub = {
    requests,
    published,
    acknowledged,
    events,
    route: (message: StoredMessage): Array<StoredMessage> => [message],
    beforePublish: async (_params: HubPublishParams): Promise<void> => {},
    afterPublish: async (_params: HubPublishParams): Promise<void> => {},
    beforeSubscribe: async (_params: HubBaseSubscribeParams): Promise<void> => {},
    beforeUnsubscribe: async (_topicID: string): Promise<void> => {},
    fire: (event: MailboxHubEvent) => events.fire('status', event),
    topics: (did: string) =>
      [...claims].filter((claim) => claim.did === normalizeDID(did)).map((claim) => claim.topicID),
    held: () => claims.size + receivers.size,
    count: (kind: TunnelHubRequest['kind'], did: string) =>
      requests.filter((request) => request.kind === kind && request.did === normalizeDID(did))
        .length,
    endReceivers: (did: string) => {
      for (const receiver of receivers) if (receiver.did === normalizeDID(did)) receiver.end()
    },
    deliver: (message: StoredMessage) => {
      for (const receiver of receivers) {
        const subscribed = [...claims].some(
          (claim) => claim.did === receiver.did && claim.topicID === message.topicID,
        )
        if (
          subscribed &&
          receiver.did !== normalizeDID(message.senderDID) &&
          (receiver.topicID == null || receiver.topicID === message.topicID)
        )
          receiver.push(message)
      }
    },
    connect: (localDID: string): LogHub => {
      const did = normalizeDID(localDID)
      const own = (candidate: string) => {
        if (normalizeDID(candidate) !== did) throw new Error('Request for another DID')
      }
      return {
        events,
        publish: async (params) => {
          own(params.senderDID)
          if (params.retain === 'log') throw new Error('Tunnel messages use the mailbox')
          requests.push({ kind: 'publish', did, topicID: params.topicID })
          published.push(params)
          await hub.beforePublish(params)
          const sequenceID = String(++sequence)
          const message: StoredMessage = {
            sequenceID,
            senderDID: localDID,
            topicID: params.topicID,
            payload: params.payload.slice(),
          }
          for (const routed of hub.route(message)) hub.deliver(routed)
          await hub.afterPublish(params)
          return { sequenceID }
        },
        fetchTopic: async () => {
          throw new Error('Tunnels do not read logs')
        },
        subscribe: async (params) => {
          own(params.subscriberDID)
          params.ownerSignal?.throwIfAborted()
          requests.push({ kind: 'subscribe', did, topicID: params.topicID })
          await hub.beforeSubscribe(params)
          params.ownerSignal?.throwIfAborted()
          if ([...claims].some((claim) => claim.did === did && claim.topicID === params.topicID))
            throw new Error('The topic is held twice')
          claims.add({ did, topicID: params.topicID, signal: params.ownerSignal })
        },
        unsubscribe: async ({ subscriberDID, topicID, ownerSignal }) => {
          own(subscriberDID)
          const claim = [...claims].find((claim) => claim.did === did && claim.topicID === topicID)
          if (claim == null || claim.signal !== ownerSignal) return
          if (ownerSignal?.aborted) throw new Error('The topic was given up before its release')
          requests.push({ kind: 'unsubscribe', did, topicID })
          await hub.beforeUnsubscribe(topicID)
          claims.delete(claim)
        },
        receive: ({ subscriberDID, topicID }): HubReceiveSubscription => {
          own(subscriberDID)
          const queue: Array<StoredMessage> = []
          let waiting: PromiseWithResolvers<IteratorResult<StoredMessage>> | undefined
          let ended = false
          const end = () => {
            ended = true
            receivers.delete(receiver)
            waiting?.resolve({ done: true, value: undefined })
            waiting = undefined
          }
          const receiver: Receiver = {
            did,
            topicID,
            end,
            push: (message) => {
              if (waiting == null) queue.push(message)
              else waiting.resolve({ done: false, value: message })
              waiting = undefined
            },
          }
          receivers.add(receiver)
          return {
            ack: (sequenceID) => {
              acknowledged.push(sequenceID)
            },
            return: end,
            [Symbol.asyncIterator]: () => ({
              next: async () => {
                const value = queue.shift()
                if (value != null) return { done: false, value }
                if (ended) return { done: true, value: undefined }
                waiting = Promise.withResolvers()
                return waiting.promise
              },
              return: async () => {
                end()
                return { done: true, value: undefined }
              },
            }),
          }
        },
      }
    },
  }
  return hub
}
export type TunnelHub = ReturnType<typeof createTunnelHub>
