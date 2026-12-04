import type {
  ChannelProcedureDefinition,
  EventProcedureDefinition,
  RequestProcedureDefinition,
  StreamProcedureDefinition,
} from '@enkaku/protocol'

export type Retention = 'log' | 'ephemeral'

export type RetainableEventProcedureDefinition = EventProcedureDefinition & { retain?: Retention }

export type EphemeralProcedureDefinition = (
  | RequestProcedureDefinition
  | StreamProcedureDefinition
  | ChannelProcedureDefinition
) & { retain?: 'ephemeral' }

export type GroupProcedureDefinition =
  | RetainableEventProcedureDefinition
  | EphemeralProcedureDefinition

export type GroupProtocolDefinition = Record<string, GroupProcedureDefinition>

/**
 * Identity helper that returns the protocol definition unchanged while preserving its literal
 * type for downstream inference.
 *
 * The retention guardrail lives in {@link GroupProcedureDefinition}, not here: each member of that
 * union carries the retention its kind is allowed, so a retained request matches no member and is
 * refused by the constraint itself. An earlier shape enforced it with a mapped type over the
 * parameter, and that mapped type referenced the type parameter it was constraining — read while
 * inference was still running, so every procedure was treated as a non-event and every retain-free
 * `request` was rejected. Nothing caught it: the only request in the suite carried a
 * `@ts-expect-error` aimed at `retain`, which absorbed the error meant for `type`. Prefer a
 * constraint the discriminant can enforce over a rule applied on top of one.
 *
 * The throw survives for the caller who never met the type — plain JS, or types erased across a
 * boundary. It fires only on `retain: 'log'`, since `'ephemeral'` is legal on every kind.
 */
export function defineGroupProtocol<const Definition extends GroupProtocolDefinition>(
  definition: Definition,
): Definition {
  for (const [name, procedure] of Object.entries(definition)) {
    const proc = procedure as { type?: unknown; retain?: unknown }
    if (proc.retain === 'log' && proc.type !== 'event') {
      throw new Error(
        `defineGroupProtocol: procedure "${name}" has type "${String(proc.type)}" and declares retain: 'log'; only 'event' procedures may be retained, request/stream/channel traffic is always ephemeral`,
      )
    }
  }
  return definition
}

export type RetentionOfParams = {
  protocol: GroupProtocolDefinition
  procedureName: string
}

export function retentionOf({ protocol, procedureName }: RetentionOfParams): Retention {
  const procedure = protocol[procedureName] as { type?: unknown; retain?: unknown } | undefined
  return procedure?.type === 'event' && procedure.retain === 'log' ? 'log' : 'ephemeral'
}
