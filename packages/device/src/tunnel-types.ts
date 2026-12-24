import type { ProtocolDefinition, ServerTransportOf } from '@enkaku/protocol'

import type { DeviceGroup, DeviceProtocols } from './device-types.js'

export type TunnelServer = { dispose(): Promise<void> }
export type TunnelAcceptParams<Protocols extends DeviceProtocols> = {
  group: DeviceGroup<Protocols>
  memberDID: string
  protocol: string
  signal: AbortSignal
}
export type TunnelServeParams<
  Protocols extends DeviceProtocols,
  Tunnel extends ProtocolDefinition = ProtocolDefinition,
> = {
  group: DeviceGroup<Protocols>
  memberDID: string
  transport: ServerTransportOf<Tunnel>
}
export type TunnelDefinition<
  Protocols extends DeviceProtocols,
  Tunnel extends ProtocolDefinition = ProtocolDefinition,
> = {
  serve?(params: TunnelServeParams<Protocols, Tunnel>): TunnelServer
  accept?(params: TunnelAcceptParams<Protocols>): boolean | Promise<boolean>
  idleTimeoutMs?: number
}
export type AnyTunnelDefinition<Protocols extends DeviceProtocols> = Omit<
  TunnelDefinition<Protocols>,
  'serve'
> & {
  serve?(
    params: Omit<TunnelServeParams<Protocols>, 'transport'> & { transport: never },
  ): TunnelServer
}
export type TunnelDefinitions<Protocols extends DeviceProtocols> = Record<
  string,
  AnyTunnelDefinition<Protocols>
>
export type OpenTunnelRequest = {
  protocol: string
  memberDID: string
  signal?: AbortSignal
}
