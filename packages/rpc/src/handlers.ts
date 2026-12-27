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

import type { AppFrameRef } from './crypto.js'
import { createValueCheck, type ValueCheck } from './value-check.js'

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

export type ReplyCheckParams = {
  protocol: ProtocolDefinition
  prc: string
}

export function replyCheck({ protocol, prc }: ReplyCheckParams): ValueCheck {
  const definition = Object.hasOwn(protocol, prc) ? protocol[prc] : undefined
  return createValueCheck({
    schema: definition?.type === 'request' ? definition.result : undefined,
    subject: `reply to the request "${prc}"`,
  })
}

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
      const isValid = createValueCheck({
        schema: definition.data,
        subject: `data of the event "${prc}"`,
      })
      events.on(prc, (event) => {
        const { data, senderDID, frame } = event as typeof event & { frame?: AppFrameRef }
        if (!isValid(data)) {
          warnDropped(`Dropped invalid event "${prc}"`)
          return
        }
        return handler({
          data,
          message: busMessage(senderDID),
          ...(frame == null ? {} : { frame }),
        }) as void | Promise<void>
      })
    } else if (definition.type === 'request') {
      const isValid = createValueCheck({
        schema: definition.param,
        subject: `param of the request "${prc}"`,
      })
      const fn: BroadcastHandler = async ({ prm: param, context }) => {
        if (!isValid(param)) throw new Error('Invalid input')
        return handler({
          param,
          ...(context?.signal != null ? { signal: context.signal } : {}),
          message: busMessage(context?.senderDID),
        })
      }
      requestHandlers[prc] =
        Object.keys(suppress).length > 0
          ? suppressible({ handler: fn, acceptReply: replyCheck({ protocol, prc }), ...suppress })
          : fn
    }
  }

  return { events, requestHandlers }
}
