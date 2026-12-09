import type { HubStore } from '@kumiai/hub-protocol'

type ReapingStore = HubStore & {
  purgeSubscriptions?: (params: { olderThan: number }) => Promise<Array<unknown>>
}

export function createReapingStore(params: {
  store: HubStore
  purgeSubscriptions?: ReapingStore['purgeSubscriptions']
}): ReapingStore {
  const base = params.store
  return {
    events: base.events,
    findAcceptedRotation: (input) => base.findAcceptedRotation(input),
    adoptByController: (input) => base.adoptByController(input),
    registerChain: (input) => base.registerChain(input),
    bindTopics: (input) => base.bindTopics(input),
    getTopicBinding: (input) => base.getTopicBinding(input),
    getChainVersion: (input) => base.getChainVersion(input),
    getChainView: (input) => base.getChainView(input),
    fetchPending: (input) => base.fetchPending(input),
    listPendingChains: (input) => base.listPendingChains(input),
    getChain: (input) => base.getChain(input),
    getNode: (input) => base.getNode(input),
    recordProof: (input) => base.recordProof(input),
    recordRendezvousProof: (input) => base.recordRendezvousProof(input),
    getProof: (input) => base.getProof(input),
    publish: (input) => base.publish(input),
    fetch: (input) => base.fetch(input),
    fetchTopic: (input) => base.fetchTopic(input),
    ack: (input) => base.ack(input),
    purge: (input) => base.purge(input),
    trim: (input) => base.trim(input),
    subscribe: (input) => base.subscribe(input),
    unsubscribe: (input) => base.unsubscribe(input),
    getSubscribers: (input) => base.getSubscribers(input),
    storeKeyPackage: (input) => base.storeKeyPackage(input),
    fetchKeyPackages: (input) => base.fetchKeyPackages(input),
    countKeyPackages: (input) => base.countKeyPackages(input),
    storeLastResortKeyPackage: (input) => base.storeLastResortKeyPackage(input),
    fetchLastResortKeyPackage: (input) => base.fetchLastResortKeyPackage(input),
    occupancy: base.occupancy?.bind(base),
    storeID: base.storeID?.bind(base),
    purgeSubscriptions: params.purgeSubscriptions,
  }
}
