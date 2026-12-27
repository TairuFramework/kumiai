import type { GroupAnchor } from '@kumiai/mls'

import type { DeviceProtocols, ServicesFor } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import type { TunnelDefinitions } from './tunnel-types.js'

export type ResolvedGroupServices<Protocols extends DeviceProtocols> = {
  protocols: Partial<Protocols>
  tunnels: TunnelDefinitions<Protocols>
  filterPresence: boolean
}

function selected<Definitions extends object>(params: {
  definitions: Definitions
  names: unknown
}): Partial<Definitions> {
  const { definitions, names } = params
  if (names === undefined) return { ...definitions }
  if (
    !Array.isArray(names) ||
    Array.from(names).some(
      (name) =>
        typeof name !== 'string' ||
        name.startsWith('device/') ||
        name.startsWith('kumiai/') ||
        name.startsWith('kumiai.') ||
        !Object.hasOwn(definitions, name),
    ) ||
    Object.keys(names).length !== names.length
  )
    throw DeviceErrors.create('GROUP_SERVICES_INVALID', { message: 'Invalid group service names' })
  const chosen = new Set(names)
  return Object.fromEntries(
    Object.entries(definitions).filter(([name]) => chosen.has(name)),
  ) as Partial<Definitions>
}

export function resolveGroupServices<Protocols extends DeviceProtocols>(params: {
  groupID: string
  anchor: GroupAnchor
  protocols: Protocols
  tunnels: TunnelDefinitions<Protocols>
  servicesFor?: ServicesFor<Protocols>
}): ResolvedGroupServices<Protocols> {
  const selection = params.servicesFor?.(
    structuredClone({ groupID: params.groupID, anchor: params.anchor }),
  )
  if (selection instanceof Promise) void selection.catch(() => {})
  if (
    params.servicesFor != null &&
    (selection == null ||
      typeof selection !== 'object' ||
      Array.isArray(selection) ||
      (Object.getPrototypeOf(selection) !== Object.prototype &&
        Object.getPrototypeOf(selection) !== null) ||
      Object.keys(selection).some((key) => key !== 'protocols' && key !== 'tunnels'))
  )
    throw DeviceErrors.create('GROUP_SERVICES_INVALID', {
      message: 'Invalid group service selection',
    })
  return {
    protocols: selected({ definitions: params.protocols, names: selection?.protocols }),
    tunnels: selected({
      definitions: params.tunnels,
      names: selection?.tunnels,
    }) as TunnelDefinitions<Protocols>,
    filterPresence: params.servicesFor != null,
  }
}
