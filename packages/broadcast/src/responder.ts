import type { TransportType } from '@enkaku/transport'
import type { EventEmitter } from '@sozai/event'

import { isReply, type ReplyData, type RequestData } from './client.js'
import type { BroadcastMessage } from './transport.js'
import {
  type AcceptReply,
  defaultJitter,
  defaultSleep,
  isAcceptedReply,
  isRecord,
  isSuppressible,
} from './utils.js'

export type BusEvent = { data: unknown; senderDID?: string }
export type BusEvents = Record<string, BusEvent>

export type BroadcastHandlerParams = {
  prm: unknown
  context?: { senderDID?: string; signal?: AbortSignal }
}

export type BroadcastHandler = (params: BroadcastHandlerParams) => unknown | Promise<unknown>
export type SuppressConfig = { jitterMs?: number; suppressTtlMs?: number }
export type SuppressibleHandler = BroadcastHandler & {
  suppress: SuppressConfig
  acceptReply?: AcceptReply
}

const DEFAULT_JITTER_MS = 250
const DEFAULT_SUPPRESS_TTL_MS = 30_000

export type SuppressibleParams = {
  handler: BroadcastHandler
  acceptReply?: AcceptReply
} & SuppressConfig

export function suppressible({
  handler,
  acceptReply,
  ...config
}: SuppressibleParams): SuppressibleHandler {
  return Object.assign(handler.bind(null) as BroadcastHandler, { suppress: config, acceptReply })
}

type RepliedRequest = { prc: string; rid: string }

function requestKey({ prc, rid }: RepliedRequest): string {
  return JSON.stringify([prc, rid])
}

export type BroadcastResponderParams = {
  transport: TransportType<BroadcastMessage, BroadcastMessage>
  from: string
  requestHandlers: Record<string, BroadcastHandler | SuppressibleHandler>
  events?: EventEmitter<BusEvents>
  sleep?: (ms: number) => Promise<void>
  getJitterMs?: (maxMs: number) => number
}

function isRequest(value: unknown): value is RequestData {
  return isRecord(value) && value.kind === 'req' && typeof value.rid === 'string'
}

export function createBroadcastResponder(params: BroadcastResponderParams): {
  dispose: () => Promise<void>
} {
  const { transport, from, requestHandlers, events } = params
  const sleep = params.sleep ?? defaultSleep
  const getJitterMs = params.getJitterMs ?? defaultJitter

  const suppressTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const inFlight = new Set<AbortController>()
  let running = true

  const markReplied = (request: RepliedRequest, ttlMs: number) => {
    const key = requestKey(request)
    if (suppressTimers.has(key)) {
      return
    }
    const timer = setTimeout(() => {
      suppressTimers.delete(key)
    }, ttlMs)
    suppressTimers.set(key, timer)
  }

  type HandleRequestParams = {
    prc: string
    request: RequestData
    handler: BroadcastHandler | SuppressibleHandler
    senderDID?: string
  }

  const handleRequest = async ({
    prc,
    request,
    handler,
    senderDID,
  }: HandleRequestParams): Promise<void> => {
    const isGather = request.gather === true
    if (!isGather && isSuppressible(handler)) {
      const { jitterMs = DEFAULT_JITTER_MS } = handler.suppress
      await sleep(getJitterMs(jitterMs))
      if (suppressTimers.has(requestKey({ prc, rid: request.rid }))) {
        return
      }
    }

    if (!running) {
      return
    }

    const controller = new AbortController()
    inFlight.add(controller)
    let reply: ReplyData
    try {
      const ok = await handler({
        prm: request.prm,
        context: { senderDID, signal: controller.signal },
      })
      reply = { kind: 'res', rid: request.rid, ok }
    } catch (error) {
      reply = {
        kind: 'res',
        rid: request.rid,
        err: error instanceof Error ? error.message : String(error),
      }
    } finally {
      inFlight.delete(controller)
    }
    if (!running) {
      return
    }
    const ttlMs = isSuppressible(handler)
      ? (handler.suppress.suppressTtlMs ?? DEFAULT_SUPPRESS_TTL_MS)
      : DEFAULT_SUPPRESS_TTL_MS
    if (!isGather && reply.err == null) {
      markReplied({ prc, rid: request.rid }, ttlMs)
    }
    await transport
      .write({ payload: { typ: 'ctrl', prc, data: reply }, senderDID: from })
      .catch(() => {})
  }

  function handlerFor(prc: string): (typeof requestHandlers)[string] | undefined {
    return Object.hasOwn(requestHandlers, prc) ? requestHandlers[prc] : undefined
  }

  void (async () => {
    for await (const msg of transport) {
      if (!running) {
        break
      }
      const payload = msg?.payload
      const typ = payload?.typ
      if (typ !== 'event' && typ !== 'ctrl') {
        continue
      }
      const prc = payload.prc
      if (typeof prc !== 'string') {
        continue
      }
      if (typ === 'ctrl') {
        const { data } = payload
        if (isReply(data)) {
          const handler = handlerFor(prc)
          if (
            handler != null &&
            isSuppressible(handler) &&
            data.err == null &&
            isAcceptedReply(handler.acceptReply, data.ok)
          ) {
            markReplied({ prc, rid: data.rid }, DEFAULT_SUPPRESS_TTL_MS)
          }
          continue
        }
        if (isRequest(data)) {
          const handler = handlerFor(prc)
          if (handler != null) {
            void handleRequest({
              prc,
              request: data,
              handler,
              senderDID: msg.senderDID,
            })
          }
        }
        continue
      }
      void events?.emit(prc, { data: payload.data, senderDID: msg.senderDID }).catch(() => {})
    }
  })().catch(() => {})

  return {
    dispose: async () => {
      running = false
      for (const controller of inFlight) {
        controller.abort()
      }
      inFlight.clear()
      for (const timer of suppressTimers.values()) {
        clearTimeout(timer)
      }
      suppressTimers.clear()
      await transport.dispose()
    },
  }
}
