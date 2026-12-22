import type { AppDeliveryStalled, GroupProtocolDefinition, ProtocolSurface } from '@kumiai/rpc'

import type { DeviceGroupCommits } from './commits.js'
import type { DeviceGroup, DeviceProtocols } from './device-types.js'
import type { GroupRuntime } from './group-runtime.js'
import type { GroupRecord } from './records.js'
import type { GroupSnapshot } from './snapshot.js'

export type CreateDeviceGroupViewParams<Protocols extends DeviceProtocols> = {
  commits: DeviceGroupCommits
  record(): GroupRecord
  currentRecord(): Promise<GroupRecord>
  runtime(): GroupRuntime<Protocols>
  snapshot(): Promise<GroupSnapshot>
  stalled: Map<string, AppDeliveryStalled>
}
export function createDeviceGroupView<Protocols extends DeviceProtocols>({
  record,
  runtime,
  snapshot,
  stalled,
  currentRecord,
  commits,
}: CreateDeviceGroupViewParams<Protocols>): DeviceGroup<Protocols> {
  return {
    get id() {
      return record().groupID
    },
    get anchored() {
      return record().anchored
    },
    get hubURL() {
      return record().designatedHubURL
    },
    snapshot,
    protocol: (name) =>
      deferredProtocol({ current: (fn) => runtime().run((peer) => fn(peer.protocol(name))) }),
    invite: (request, input) => runtime().commit((peer) => commits.invite(peer, request, input)),
    commit: (input) => runtime().commit((peer) => commits.commit(peer, input)),
    commitLedger: (input) => runtime().commit((peer) => commits.commitLedger(peer, input)),
    remove: (memberDID, input) =>
      runtime().commit((peer) => commits.remove(peer, memberDID, input)),
    stalledFrames: () => structuredClone([...stalled.values()]),
    retryDelivery: (topicID) => runtime().run((peer) => peer.retryAppDelivery(topicID)),
    dropFrame: (frame) =>
      runtime().run(async (peer) => {
        const record = await currentRecord()
        if (
          frame.membership !== record.membership ||
          frame.source !== record.source?.logSource ||
          ![...stalled.values()].some(
            (value) => value.topicID === frame.topicID && value.position === frame.position,
          )
        )
          throw new Error('Unknown stalled frame')
        await peer.dropAppFrame({ topicID: frame.topicID, position: frame.position })
      }),
  }
}

type DeferredProtocolParams<Protocol extends GroupProtocolDefinition> = {
  current<TValue>(fn: (surface: ProtocolSurface<Protocol>) => Promise<TValue>): Promise<TValue>
}
function deferredProtocol<Protocol extends GroupProtocolDefinition>({
  current,
}: DeferredProtocolParams<Protocol>): ProtocolSurface<Protocol> {
  return {
    dispatch: (prc, ...args) => current((surface) => surface.dispatch(prc, ...args)),
    request: (prc, ...args) => current((surface) => surface.request(prc, ...args)),
    gather: (prc, ...args) => current((surface) => surface.gather(prc, ...args)),
    to: (did) => current((surface) => surface.to(did)),
  }
}
