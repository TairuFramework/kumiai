import type { ProtocolDefinition } from '@enkaku/protocol'

export type GroupProtocolDefinition = ProtocolDefinition

export function defineGroupProtocol<Definition extends GroupProtocolDefinition>(
  definition: Definition,
): Definition {
  return definition
}
