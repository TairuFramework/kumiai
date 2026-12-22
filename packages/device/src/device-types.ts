import type { CryptoProvider } from '@kokuin/crypto'
import type { MultiKeyIdentity } from '@kokuin/token'
import type {
  AppDeliveryStalled,
  GroupProcedureHandlers,
  GroupProtocolDefinition,
  ProtocolSurface,
} from '@kumiai/rpc'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { RegistryDeviceHooks, StateChange } from './group-registry.js'
import type { GroupSnapshot } from './snapshot.js'
import type { DeviceStorage } from './storage.js'

export type DeviceProtocols = Record<string, GroupProtocolDefinition>
export type DeviceHandlers<Protocols extends DeviceProtocols> = (group: DeviceGroup<Protocols>) => {
  [Name in keyof Protocols]: GroupProcedureHandlers<Protocols[Name]>
}
export type DeviceHooks<TScope> = RegistryDeviceHooks<TScope>
export type CreateDeviceParams<TScope, Protocols extends DeviceProtocols> = {
  identity: MultiKeyIdentity
  storage: DeviceStorage<TScope>
  runtime: Runtime
  crypto?: CryptoProvider
  protocols: Protocols
  handlers: DeviceHandlers<Protocols>
  hooks?: DeviceHooks<TScope>
  logger?: Logger
}
export type CreateDeviceGroupParams = {
  groupID?: string
  ledgerEntries?: (snapshot: GroupSnapshot) => Promise<Array<string>>
  appData?: Uint8Array
}
export type DeviceFrameRef = {
  source: string
  membership: number
  topicID: string
  position: string
}
export type DeviceGroup<Protocols extends DeviceProtocols> = {
  id: string
  anchored: boolean
  hubURL: string | null
  snapshot(): Promise<GroupSnapshot>
  protocol<Name extends keyof Protocols>(name: Name): ProtocolSurface<Protocols[Name]>
  stalledFrames(): Array<AppDeliveryStalled>
  retryDelivery(topicID?: string): Promise<void>
  dropFrame(frame: DeviceFrameRef): Promise<void>
}
export type DeviceEventMap = {
  groupJoined: {
    cause: 'create' | 'join' | 'rejoin'
    snapshot: GroupSnapshot
    appData?: Uint8Array
  }
  stateChanged: StateChange
  groupLeft: { groupID: string }
  deliveryStalled: AppDeliveryStalled
  deliveryResumed: Omit<AppDeliveryStalled, 'error'>
  groupFailed: { groupID: string; error: unknown }
}
export type DeviceEvents = {
  on<Name extends keyof DeviceEventMap>(
    name: Name,
    listener: (event: DeviceEventMap[Name]) => void,
  ): () => void
}
export type Device<Protocols extends DeviceProtocols> = {
  did: string
  events: DeviceEvents
  groups(): Array<DeviceGroup<Protocols>>
  group(groupID: string): DeviceGroup<Protocols> | undefined
  failedGroups(): Array<{ groupID: string; error: unknown }>
  createGroup(params?: CreateDeviceGroupParams): Promise<DeviceGroup<Protocols>>
  dispose(): Promise<void>
}
