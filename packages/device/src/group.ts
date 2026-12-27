import type {
  AppDeliveryStalled,
  GroupPeer,
  GroupProtocolDefinition,
  ProtocolSurface,
} from '@kumiai/rpc'

import type { DeviceGroupCommits } from './commits.js'
import { isCreatorManaged } from './creator-managed.js'
import type {
  DeviceGroup,
  DeviceProtocols,
  GroupCatchUp,
  GroupHealth,
  GroupPresence,
} from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { GroupForgottenError, HubChangingError } from './errors.js'
import type { GroupRuntime } from './group-runtime.js'
import type { ResolvedGroupServices } from './group-services.js'
import type { HostCalls } from './host-calls.js'
import type { GroupRecord } from './records.js'
import type { GroupSnapshot } from './snapshot.js'

export type CreateDeviceGroupViewParams<Protocols extends DeviceProtocols> = {
  services(): ResolvedGroupServices<Protocols> | undefined
  members: GroupPresence
  health(): GroupHealth
  recover(): Promise<{ advanced: boolean }>
  catchUp(): Promise<GroupCatchUp>
  builders: HostCalls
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
  services,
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
  catchUp,
  builders,
}: CreateDeviceGroupViewParams<Protocols>): DeviceGroup<Protocols> {
  const check = () => {
    if (record().status === 'forgotten') throw new GroupForgottenError()
  }
  const active = () => {
    check()
    return runtime()
  }
  const command = async <TValue>(
    fn: (peer: GroupPeer<Protocols>, signal: AbortSignal) => Promise<TValue>,
  ): Promise<TValue> => {
    const current = active()
    const refused = commits.refusal()
    if (refused != null) throw refused
    return current.commit(fn)
  }
  return {
    members,
    health,
    recover: async () => {
      check()
      if (runtime().status().stopped) throw runtime().refusal()
      if (runtime().status().closed) throw new HubChangingError(record().groupID)
      return recover()
    },
    catchUp: async () => {
      check()
      return catchUp()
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
    get creatorManaged() {
      return isCreatorManaged(record())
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
      const selected = () => {
        const current = services()
        if (current != null && !Object.hasOwn(current.protocols, name))
          throw DeviceErrors.create('PROTOCOL_NOT_IN_GROUP', {
            message: `Protocol not in group: ${String(name)}`,
          })
      }
      selected()
      return deferredProtocol({
        current: async (fn) => {
          selected()
          return active().run((peer) => {
            selected()
            return fn(peer.protocol(name))
          })
        },
        send: commits.send,
      })
    },
    invite: (request, input) => command((peer) => commits.invite(peer, request, input)),
    commit: (input) =>
      command((peer) =>
        commits.commit(peer, {
          ...input,
          build: (params) => builders.run(() => input.build(params)),
        }),
      ),
    leave: () => command((peer) => commits.leave(peer)),
    removeLeaving: () => command((peer) => commits.removeLeaving(peer)),
    dependentsOf: async (add) => {
      check()
      return commits.dependentsOf(add)
    },
    applyReset: (input) => {
      const params = structuredClone(input)
      return command((peer) => commits.applyReset(peer, params))
    },
    revoke: (input) => {
      const params = structuredClone(input)
      return command((peer) => commits.revoke(peer, params))
    },
    publishLog: (input) => {
      const params = structuredClone(input)
      return command((peer) => commits.publishLog(peer, params))
    },
    attestTime: (input) => {
      const params = structuredClone(input)
      return command((peer) => commits.attestTime(peer, params))
    },
    removeLapsed: (input) => {
      const params = structuredClone(input)
      return command((peer) => commits.removeLapsed(peer, params))
    },
    renewBinding: (input) => {
      const params = structuredClone(input)
      return command((peer, signal) => commits.renew({ peer, params, signal }))
    },
    commitLedger: (input) => command((peer) => commits.commitLedger(peer, input)),
    remove: (memberDID, input) => command((peer) => commits.remove(peer, memberDID, input)),
    tunnel: async (request) => {
      check()
      const { tunnels } = runtime()
      if (tunnels == null)
        throw DeviceErrors.create('GROUP_PEER_MISSING', { message: 'Group has no active peer' })
      return tunnels.open(request)
    },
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
