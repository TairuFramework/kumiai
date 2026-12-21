import { type HubStore, NotSubscribedError } from '@kumiai/hub-protocol'

export type ReapedSubscription = { topicID: string; subscriberDID: string }

type ReapingStore = HubStore & {
  purgeSubscriptions?: (params: { olderThan: number }) => Promise<Array<ReapedSubscription>>
}

export function createReapingStore(params: {
  store: HubStore
  purgeSubscriptions?: ReapingStore['purgeSubscriptions']
}): ReapingStore {
  const base = params.store
  const reaped = new Map<string, Set<string>>()
  const purgeSubscriptions = params.purgeSubscriptions
  let pending: Promise<unknown> = Promise.resolve()

  function serialise<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = pending.then(operation, operation)
    pending = next.catch(() => {})
    return next
  }

  return {
    events: base.events,
    findAcceptedRotation: (input) => base.findAcceptedRotation(input),
    adoptByController: (input) => base.adoptByController(input),
    registerChain: (input) => base.registerChain(input),
    bindTopics: (input) => base.bindTopics(input),
    getTopicBinding: (input) => base.getTopicBinding(input),
    getChainVersion: (input) => base.getChainVersion(input),
    getChainView: (input) => base.getChainView(input),
    fetchPending: (input) => serialise(() => base.fetchPending(input)),
    listPendingChains: (input) => base.listPendingChains(input),
    getChain: (input) => base.getChain(input),
    getNode: (input) => base.getNode(input),
    recordProof: (input) => base.recordProof(input),
    recordRendezvousProof: (input) => base.recordRendezvousProof(input),
    getProof: (input) => base.getProof(input),
    publish: (input) =>
      serialise(async () => {
        const result = await base.publish(input)
        if (!result.deduped) {
          for (const recipientDID of reaped.get(input.topicID) ?? []) {
            await base.ack({ recipientDID, sequenceIDs: [result.sequenceID] })
          }
        }
        return result
      }),
    fetch: (input) => serialise(() => base.fetch(input)),
    fetchTopic: (input) =>
      serialise(async () => {
        if (input.liveHead == null && reaped.get(input.topicID)?.has(input.subscriberDID))
          throw new NotSubscribedError('Subscription was reaped')
        return await base.fetchTopic(input)
      }),
    ack: (input) => base.ack(input),
    consumeQuota: (input) => base.consumeQuota(input),
    purge: (input) => base.purge(input),
    trim: (input) => base.trim(input),
    subscribe: (input) =>
      serialise(async () => {
        const generation = await base.subscribe(input)
        reaped.get(input.topicID)?.delete(input.subscriberDID)
        return generation
      }),
    unsubscribe: (input) =>
      serialise(async () => {
        if (input.expectedGeneration != null && reaped.get(input.topicID)?.has(input.subscriberDID))
          return false
        const removed = await base.unsubscribe(input)
        if (removed || input.expectedGeneration == null)
          reaped.get(input.topicID)?.delete(input.subscriberDID)
        return removed
      }),
    getDiscoveryOwner: (input) => base.getDiscoveryOwner(input),
    getSubscribers: async (input) => {
      return (await base.getSubscribers(input)).filter(
        (did) => !reaped.get(input.topicID)?.has(did),
      )
    },
    storeKeyPackage: (input) => base.storeKeyPackage(input),
    fetchKeyPackages: (input) => base.fetchKeyPackages(input),
    countKeyPackages: (input) => base.countKeyPackages(input),
    storeLastResortKeyPackage: (input) => base.storeLastResortKeyPackage(input),
    fetchLastResortKeyPackage: (input) => base.fetchLastResortKeyPackage(input),
    occupancy: base.occupancy?.bind(base),
    storeID: base.storeID.bind(base),
    purgeSubscriptions:
      purgeSubscriptions == null
        ? undefined
        : (input) =>
            serialise(async () => {
              const removed = await purgeSubscriptions(input)
              for (const { topicID, subscriberDID } of removed) {
                const recipients = reaped.get(topicID) ?? new Set<string>()
                recipients.add(subscriberDID)
                reaped.set(topicID, recipients)
              }
              return removed
            }),
  }
}
