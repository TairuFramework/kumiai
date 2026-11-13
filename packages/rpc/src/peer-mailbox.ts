import { normalizeDID } from '@kokuin/token'
import type { MailboxHub, MailboxHubEvents } from '@kumiai/hub-tunnel'
import { getReporter } from '@sozai/log'

import type { HubMux } from './hub-mux.js'

export type PeerMailbox = MailboxHub & { readonly events: MailboxHubEvents }

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

/** A fixed-identity mailbox sharing the peer's receive lane and delivery claims. */
export function createPeerMailbox(params: { mux: HubMux; localDID: string }): PeerMailbox {
  const { mux } = params
  const localDID = normalizeDID(params.localDID)
  const holds = new Map<string, Array<() => Promise<void>>>()
  const assertIdentity = (did: string): void => {
    if (normalizeDID(did) !== localDID) {
      throw new TypeError('peer mailbox DID must match the peer identity')
    }
  }
  return {
    events: mux.events,
    publish: async (request) => {
      assertIdentity(request.senderDID)
      return await mux.mailbox.publish(request)
    },
    subscribe: async ({ subscriberDID, topicID, ...options }) => {
      assertIdentity(subscriberDID)
      const hold = mux.subscribeMailbox(topicID, options)
      let owned = holds.get(topicID)
      if (owned == null) {
        owned = []
        holds.set(topicID, owned)
      }
      owned.push(hold.release)
      try {
        await hold.ready
      } catch (error) {
        const index = owned.indexOf(hold.release)
        if (index !== -1) owned.splice(index, 1)
        if (owned.length === 0 && holds.get(topicID) === owned) holds.delete(topicID)
        await hold.release()
        throw error
      }
    },
    unsubscribe: async ({ subscriberDID, topicID }) => {
      assertIdentity(subscriberDID)
      const owned = holds.get(topicID)
      const release = owned?.shift()
      if (owned?.length === 0) holds.delete(topicID)
      await release?.()
    },
    receive: ({ subscriberDID, topicID }) => {
      assertIdentity(subscriberDID)
      if (topicID == null) throw new TypeError('peer mailbox receive requires topicID')
      return mux.receiveMailbox({
        topicID,
        maxQueueSize: 1000,
        onOverflow: () => report(`peer mailbox sink overflow on ${topicID}; delivery abandoned`),
      })
    },
  }
}
