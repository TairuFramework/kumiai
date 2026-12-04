import type { EventProcedureDefinition, ProtocolDefinition } from '@enkaku/protocol'
import type { EventHandlerContext, ProcedureHandlers } from '@enkaku/server'
import {
  type BroadcastHandler,
  type BusEvents,
  type SuppressConfig,
  suppressible,
} from '@kumiai/broadcast'
import { EventEmitter } from '@sozai/event'
import { getReporter } from '@sozai/log'
import { createValidator, type Validator } from '@sozai/schema'

import type { AppFrameRef } from './crypto.js'

export type GroupProcedureHandlers<Protocol extends ProtocolDefinition> = {
  [Procedure in keyof Protocol & string]: Protocol[Procedure] extends EventProcedureDefinition
    ? (
        context: EventHandlerContext<Protocol, Procedure> & { frame?: AppFrameRef },
      ) => void | Promise<void>
    : ProcedureHandlers<Protocol>[Procedure]
}

export type BusHandlerMaps = {
  events: EventEmitter<BusEvents>
  requestHandlers: Record<string, BroadcastHandler>
}

const warnDropped = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

function busMessage(senderDID?: string): { payload: { iss?: string } } {
  return { payload: { iss: senderDID } }
}

type LooseHandler = (context: {
  data?: unknown
  param?: unknown
  signal?: AbortSignal
  message: { payload: { iss?: string } }
  frame?: AppFrameRef
}) => unknown

export type AdaptBusHandlersParams = {
  protocol: ProtocolDefinition
  handlers: Record<string, unknown>
  suppress?: SuppressConfig
}

export function adaptBusHandlers({
  protocol,
  handlers,
  suppress = {},
}: AdaptBusHandlersParams): BusHandlerMaps {
  const events = new EventEmitter<BusEvents>()
  const requestHandlers: BusHandlerMaps['requestHandlers'] = {}

  for (const [prc, definition] of Object.entries(protocol)) {
    const handler = handlers[prc] as LooseHandler | undefined
    if (handler == null) continue

    if (definition.type === 'event') {
      const validator: Validator<unknown> | undefined =
        definition.data != null ? createValidator(definition.data as never) : undefined
      events.on(prc, (event) => {
        const { data, senderDID, frame } = event as typeof event & { frame?: AppFrameRef }
        if (validator != null) {
          const result = validator(data)
          if (result instanceof Error) {
            warnDropped(`Dropped invalid event "${prc}": ${result.message}`)
            return
          }
        }
        return handler({
          data,
          message: busMessage(senderDID),
          ...(frame == null ? {} : { frame }),
        }) as void | Promise<void>
      })
    } else if (definition.type === 'request') {
      const validator: Validator<unknown> | undefined =
        definition.param != null ? createValidator(definition.param as never) : undefined
      const fn: BroadcastHandler = async ({ prm: param, context }) => {
        if (validator != null) {
          const result = validator(param)
          if (result instanceof Error) throw result
        }
        return handler({
          param,
          ...(context?.signal != null ? { signal: context.signal } : {}),
          message: busMessage(context?.senderDID),
        })
      }
      requestHandlers[prc] =
        Object.keys(suppress).length > 0 ? suppressible({ handler: fn, ...suppress }) : fn
    }
  }

  return { events, requestHandlers }
}
