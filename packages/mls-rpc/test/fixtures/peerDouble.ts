import type { GroupPeer, GroupProtocolDefinition } from '@kumiai/rpc'
import { expect } from 'vitest'

type Peer = GroupPeer<Record<string, GroupProtocolDefinition>>
export function createPeerDouble(onDrain: () => Promise<void> = async () => {}): Peer {
  let disposed = false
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
  return {
    get mailbox() {
      return mailbox
    },
    status: () => ({ kind: disposed ? 'disposed' : 'running' }),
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
}
