import { bindAppDrainGiveUp, type GroupPeer, type GroupProtocolDefinition } from '@kumiai/rpc'
import { expect } from 'vitest'

type Peer = GroupPeer<Record<string, GroupProtocolDefinition>>
export function createPeerDouble(onDrain: () => Promise<void> = async () => {}): Peer {
  let disposed = false
  let fenced = false
  const unavailable = () => {
    throw new Error('No application work expected')
  }
  const mailbox: Peer['mailbox'] = {
    get events() {
      return unavailable()
    },
    publish: unavailable,
    subscribe: unavailable,
    unsubscribe: unavailable,
    receive: unavailable,
  }
  const peer: Peer = {
    get mailbox() {
      return mailbox
    },
    status: () => ({ kind: disposed ? 'disposed' : 'running' }),
    drainSource: async (report) => {
      if (disposed) return { kind: 'aborted', reason: 'disposed' }
      if (fenced) return { kind: 'aborted', reason: 'fenced' }
      return {
        kind: 'proven',
        token: {
          ...report,
          basis: 'coverage',
          version: 0,
          observationHealth: 0,
          durable: { writeVersion: 0, retainedIngress: 0 },
        },
      }
    },
    appDrain: () => null,
    skipAppDrain: async () => {},
    listAppDrainNotices: async () => [],
    ackAppDrainNotice: async () => {},
    protocol: unavailable,
    retryAppDelivery: unavailable,
    dropAppFrame: unavailable,
    enqueue: unavailable,
    outcomes: unavailable,
    ack: unavailable,
    abandon: unavailable,
    commit: unavailable,
    replay: async () => ({}),
    recover: unavailable,
    resync: unavailable,
    anchorEpoch: () => 0,
    reauthorize: unavailable,
    dispose: async () => {
      disposed = true
    },
    drainOpened: async () => {},
    drained: async () => {
      expect(disposed).toBe(true)
      await onDrain()
    },
  }
  bindAppDrainGiveUp(peer, async () => {
    fenced = true
  }, [])
  return peer
}
