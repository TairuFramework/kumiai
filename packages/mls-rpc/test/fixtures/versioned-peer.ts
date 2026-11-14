import { createGroupPeer } from '@kumiai/rpc'
import { createGroupPeerWithControlWalk } from '@kumiai/rpc/testing'
import { versionedPeerFactory } from '@kumiai/rpc-conformance/testing'
export const createVersionedGroupPeer = versionedPeerFactory(createGroupPeer)
export const createVersionedGroupPeerWithControlWalk = versionedPeerFactory(
  createGroupPeerWithControlWalk,
)
