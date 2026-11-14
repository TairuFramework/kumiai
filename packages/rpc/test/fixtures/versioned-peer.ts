import { versionedPeerFactory } from '@kumiai/rpc-conformance/testing'

import { createGroupPeer, createGroupPeerWithControlWalk } from '../../src/peer.js'
export const createVersionedGroupPeer = versionedPeerFactory(createGroupPeer)
export const createVersionedGroupPeerWithControlWalk = versionedPeerFactory(
  createGroupPeerWithControlWalk,
)
