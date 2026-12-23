import type { AppDeliveryStalled, GroupProtocolDefinition, ProtocolSurface } from '@kumiai/rpc'

import type { DeviceGroupCommits } from './commits.js'
import type { DeviceGroup, DeviceProtocols, GroupHealth, GroupPresence } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { GroupForgottenError } from './errors.js'
import type { GroupRuntime } from './group-runtime.js'
import type { GroupRecord } from './records.js'
import type { GroupSnapshot } from './snapshot.js'

export type CreateDeviceGroupViewParams<Protocols extends DeviceProtocols> = {
  members: GroupPresence
  health(): GroupHealth
  recover(): Promise<{ advanced: boolean }>
  forget?(): Promise<void>
  setHub?(hub: string): Promise<void>
  commits: DeviceGroupCommits
  record(): GroupRecord
  currentRecord(): Promise<GroupRecord>
  runtime(): GroupRuntime<Protocols>
  snapshot(): Promise<GroupSnapshot>
  stalled: Map<string, AppDeliveryStalled>
}
export function createDeviceGroupView<Protocols extends DeviceProtocols>({
  members,
  record,
  runtime,
  snapshot,
  stalled,
  currentRecord,
  commits,
  forget,
  setHub,
  health,
  recover,
}: CreateDeviceGroupViewParams<Protocols>): DeviceGroup<Protocols> {
  const check = () => {
    if (record().status === 'forgotten') throw new GroupForgottenError()
  }
  const active = () => {
    check()
    return runtime()
  }
  return {
    members,
    health,
    recover: async () => {
      check()
      const status = runtime().status()
      if (status.stopped) throw status.error
      return recover()
    },
    get status() {
      check()
      return record().status === 'removed' ? 'removed' : 'active'
    },
    forget: async () => {
      check()
      if (forget == null)
        throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', { message: 'Forget unavailable' })
      await forget()
    },
    setHub: async ({ hub }) => {
      check()
      if (setHub == null)
        throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
          message: 'Hub change unavailable',
        })
      await setHub(hub)
    },
    get id() {
      return record().groupID
    },
    get anchored() {
      return record().anchored
    },
    get hubURL() {
      return record().designatedHubURL
    },
    snapshot: async () => {
      check()
      return snapshot()
    },
    protocol: (name) => {
      check()
      return deferredProtocol({
        current: async (fn) => active().run((peer) => fn(peer.protocol(name))),
        send: commits.send,
      })
    },
    invite: async (request, input) =>
      active().commit((peer) => commits.invite(peer, request, input)),
    commit: async (input) => active().commit((peer) => commits.commit(peer, input)),
    commitLedger: async (input) => active().commit((peer) => commits.commitLedger(peer, input)),
    remove: async (memberDID, input) =>
      active().commit((peer) => commits.remove(peer, memberDID, input)),
    stalledFrames: () => {
      check()
      return structuredClone([...stalled.values()])
    },
    retryDelivery: async (topicID) => active().run((peer) => peer.retryAppDelivery(topicID)),
    dropFrame: async (frame) =>
      active().run(async (peer) => {
        const record = await currentRecord()
        if (
          frame.membership !== record.membership ||
          frame.source !== record.source?.logSource ||
          ![...stalled.values()].some(
            (value) => value.topicID === frame.topicID && value.position === frame.position,
          )
        )
          throw DeviceErrors.create('STALLED_FRAME_UNKNOWN', { message: 'Unknown stalled frame' })
        await peer.dropAppFrame({ topicID: frame.topicID, position: frame.position })
      }),
  }
}

type DeferredProtocolParams<Protocol extends GroupProtocolDefinition> = {
  current<TValue>(fn: (surface: ProtocolSurface<Protocol>) => Promise<TValue>): Promise<TValue>
  send: DeviceGroupCommits['send']
}
function deferredProtocol<Protocol extends GroupProtocolDefinition>({
  current,
  send,
}: DeferredProtocolParams<Protocol>): ProtocolSurface<Protocol> {
  return {
    dispatch: (prc, ...args) => send(() => current((surface) => surface.dispatch(prc, ...args))),
    request: (prc, ...args) => current((surface) => surface.request(prc, ...args)),
    gather: (prc, ...args) => current((surface) => surface.gather(prc, ...args)),
    to: (did) => current((surface) => surface.to(did)),
  }
}
