import { Client } from '@enkaku/client'
import {
  type ClientTransportOf,
  ErrorCodes,
  type ProtocolDefinition,
  type ServerTransportOf,
} from '@enkaku/protocol'
import { HandlerError, type ProcedureHandlers, Server } from '@enkaku/server'
import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import {
  createHubTunnelTransport,
  decodeFrame,
  encodeFrame,
  type HubFrame,
  type MailboxHub,
} from '@kumiai/hub-tunnel'
import { createRuntime, type Runtime } from '@sozai/runtime'

import { encodeAppAAD } from './app-aad.js'
import type { GroupCrypto, GroupUnwrapResult } from './crypto.js'
import {
  decodeDirectedPayload,
  encodeDirectedPayload,
  isLegacyDirectedPayload,
} from './directed-tag.js'
import type { HubMux } from './hub-mux.js'
import { createOpenOncePath, type DeliveryHold } from './open-once.js'
import type { SegmentFrame } from './peer-epoch.js'

export type OpenedInbound = {
  sequenceID: string
  senderDID: string
  topicID: string
  protocol: string
  payload: Uint8Array
}

export type InboundPath = (onOpened: (message: OpenedInbound) => void) => () => void

export type InboxPathParams = {
  mux: HubMux
  topicID: string
  unwrap: (bytes: Uint8Array) => GroupUnwrapResult | Promise<GroupUnwrapResult>
  retainOnFailure?: (message: StoredMessage, error: unknown) => boolean
  ingress?: (task: () => Promise<void>) => Promise<void>
  hold?: DeliveryHold
}

export function createInboxPath(params: InboxPathParams): InboundPath {
  const { mux, topicID, unwrap, retainOnFailure } = params
  return createOpenOncePath<OpenedInbound>({
    mux,
    topicID,
    unwrap,
    ...(params.ingress != null ? { ingress: params.ingress } : {}),
    ...(retainOnFailure != null ? { retainOnFailure } : {}),
    ...(params.hold != null ? { hold: params.hold } : {}),
    project: (message, opened) => {
      if (opened.senderDID == null) return undefined
      if (isLegacyDirectedPayload(opened.payload)) return undefined
      let decoded: { protocol: string; frame: Uint8Array }
      try {
        decoded = decodeDirectedPayload(opened.payload)
      } catch {
        return undefined
      }
      return {
        sequenceID: message.sequenceID,
        senderDID: normalizeDID(opened.senderDID),
        topicID: message.topicID,
        protocol: decoded.protocol,
        payload: decoded.frame,
      }
    },
  })
}

export const DEFAULT_DIRECTED_REQUEST_TIMEOUT_MS = 30_000

export type DirectedClientParams = {
  mux: HubMux
  localDID: string
  memberDID: string
  sendTopicID: string
  receiveTopicID: string
  inbound: InboundPath
  seal?: (params: { recipientDID: string; bytes: Uint8Array }) => Promise<SegmentFrame>
  wrap: GroupCrypto['wrap']
  runtime?: Runtime
  protocol: string
  requestTimeoutMs?: number
}

const CALL_TYPES = new Set(['request', 'stream', 'channel', 'event', 'send', 'abort'])
const REPLY_TYPES = new Set(['result', 'receive', 'error'])

export function createDirectedClient<Protocol extends ProtocolDefinition>(
  params: DirectedClientParams,
): { client: Client<Protocol>; dispose: () => Promise<void> } {
  const { mux, localDID, memberDID, sendTopicID, receiveTopicID, inbound, wrap, protocol } = params
  const requestTimeoutMs = params.requestTimeoutMs ?? DEFAULT_DIRECTED_REQUEST_TIMEOUT_MS
  const { getRandomID } = params.runtime ?? createRuntime()
  const sessionID = getRandomID()
  let unsubscribe: (() => void) | undefined
  const hub: MailboxHub = {
    ...(mux.mailbox.events == null ? {} : { events: mux.mailbox.events }),
    async publish(publishParams) {
      const tagged = encodeDirectedPayload(protocol, publishParams.payload)
      const sealed =
        params.seal == null
          ? {
              topicID: publishParams.topicID,
              payload: await wrap({
                bytes: tagged,
                aad: encodeAppAAD({ topicID: publishParams.topicID, intent: 'ephemeral' }),
              }),
            }
          : await params.seal({ recipientDID: memberDID, bytes: tagged })
      return mux.mailbox.publish({ senderDID: publishParams.senderDID, ...sealed })
    },
    subscribe() {},
    unsubscribe() {},
    receive(): ReturnType<MailboxHub['receive']> {
      const queue: Array<StoredMessage> = []
      let resolveNext: ((result: IteratorResult<StoredMessage>) => void) | undefined
      let closed = false
      const close = (): void => {
        closed = true
        unsubscribe?.()
        unsubscribe = undefined
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: undefined as unknown as StoredMessage, done: true })
        }
      }
      unsubscribe = inbound((message) => {
        if (
          closed ||
          message.topicID !== receiveTopicID ||
          message.protocol !== protocol ||
          message.senderDID !== memberDID
        )
          return
        let frame: HubFrame
        try {
          frame = decodeFrame(message.payload)
        } catch {
          return
        }
        if (frame.sessionID !== sessionID) return
        if (frame.kind === 'message' && !REPLY_TYPES.has(frame.body.payload.typ)) return
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: message, done: false })
        } else {
          queue.push(message)
        }
      })
      const iterator: AsyncIterator<StoredMessage> = {
        next() {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift() as StoredMessage, done: false })
          }
          if (closed) {
            return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
          }
          return new Promise((resolve) => {
            resolveNext = resolve
          })
        },
        return() {
          close()
          return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
        },
      }
      return {
        [Symbol.asyncIterator]: () => iterator,
        return: close,
      }
    },
  }
  const transport = createHubTunnelTransport({
    hub,
    sessionID,
    localDID,
    sendTopicID,
    receiveTopicID,
  }) as ClientTransportOf<Protocol>
  const client = new Client<Protocol>({ transport, serverID: memberDID, requestTimeoutMs })
  return {
    client,
    dispose: async () => {
      await client.dispose()
      unsubscribe?.()
      unsubscribe = undefined
    },
  }
}

export type InboxAcceptorParams<Protocol extends ProtocolDefinition> = {
  mux: HubMux
  localDID: string
  selfInboxTopic: string
  inbound: InboundPath
  resolveSendTopic: (senderDID: string) => string
  protocol: Protocol
  protocolName: string
  handlers: ProcedureHandlers<Protocol>
  seal?: (params: { recipientDID: string; bytes: Uint8Array }) => Promise<SegmentFrame>
  wrap: GroupCrypto['wrap']
}

type ServerSession = {
  senderDID: string
  feed: (frameBytes: Uint8Array) => void
  dispose: () => Promise<void>
}

const HEADER_SENDER_KEY = 'kumiai/senderDID'

function withHeaderSenderIss(handlers: Record<string, unknown>): Record<string, unknown> {
  const wrapped: Record<string, unknown> = {}
  for (const [procedure, handler] of Object.entries(handlers)) {
    const fn = handler as (context: {
      message?: { header?: Record<string, unknown>; payload?: Record<string, unknown> }
    }) => unknown
    wrapped[procedure] = (context: {
      message?: { header?: Record<string, unknown>; payload?: Record<string, unknown> }
    }) => {
      const message = context.message
      const senderDID = message?.header?.[HEADER_SENDER_KEY]
      return fn({
        ...context,
        message: { ...message, payload: { ...message?.payload, iss: senderDID } },
      })
    }
  }
  return wrapped
}

export function createInboxAcceptor<Protocol extends ProtocolDefinition>(
  params: InboxAcceptorParams<Protocol>,
): { dispose: () => Promise<void> } {
  const {
    mux,
    localDID,
    selfInboxTopic,
    inbound,
    resolveSendTopic,
    protocol,
    protocolName,
    handlers,
    wrap,
  } = params
  const server = new Server<Protocol>({
    protocol,
    handlers: withHeaderSenderIss(
      handlers as Record<string, unknown>,
    ) as ProcedureHandlers<Protocol>,
    requireAuth: false,
  })
  const sessions = new Map<string, ServerSession>()

  const createSession = (senderDID: string, sessionID: string): ServerSession => {
    const queue: Array<StoredMessage> = []
    let resolveNext: ((result: IteratorResult<StoredMessage>) => void) | undefined
    let closed = false
    const sessionHub: MailboxHub = {
      ...(mux.mailbox.events == null ? {} : { events: mux.mailbox.events }),
      async publish(publishParams) {
        const tagged = encodeDirectedPayload(protocolName, publishParams.payload)
        const sealed =
          params.seal == null
            ? {
                topicID: publishParams.topicID,
                payload: await wrap({
                  bytes: tagged,
                  aad: encodeAppAAD({ topicID: publishParams.topicID, intent: 'ephemeral' }),
                }),
              }
            : await params.seal({ recipientDID: senderDID, bytes: tagged })
        return mux.mailbox.publish({ senderDID: publishParams.senderDID, ...sealed })
      },
      subscribe() {},
      unsubscribe() {},
      receive() {
        const iter: AsyncIterator<StoredMessage> = {
          next() {
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift() as StoredMessage, done: false })
            }
            if (closed) {
              return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
            }
            return new Promise((resolve) => {
              resolveNext = resolve
            })
          },
          return() {
            closed = true
            if (resolveNext != null) {
              const resolve = resolveNext
              resolveNext = undefined
              resolve({ value: undefined as unknown as StoredMessage, done: true })
            }
            return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
          },
        }
        return {
          [Symbol.asyncIterator]: () => iter,
          return() {
            closed = true
            if (resolveNext != null) {
              const resolve = resolveNext
              resolveNext = undefined
              resolve({ value: undefined as unknown as StoredMessage, done: true })
            }
          },
        }
      },
    }
    const tunnel = createHubTunnelTransport({
      hub: sessionHub,
      sessionID: { auto: true },
      localDID,
      sendTopicID: resolveSendTopic(senderDID),
      receiveTopicID: selfInboxTopic,
    })
    const session: ServerSession = {
      senderDID,
      feed: (frameBytes) => {
        const message: StoredMessage = {
          sequenceID: '',
          senderDID,
          topicID: selfInboxTopic,
          payload: frameBytes,
        }
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: message, done: false })
        } else {
          queue.push(message)
        }
      },
      dispose: async () => {
        closed = true
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: undefined as unknown as StoredMessage, done: true })
        }
        await tunnel.dispose()
      },
    }
    const retire = () => {
      if (sessions.get(sessionID) === session) sessions.delete(sessionID)
    }
    void server.handle(tunnel as ServerTransportOf<Protocol>).then(retire, retire)
    return session
  }

  const unsubscribe = inbound((message) => {
    if (message.topicID !== selfInboxTopic || message.protocol !== protocolName) return
    const senderDID = message.senderDID
    let frame: HubFrame
    try {
      frame = decodeFrame(message.payload)
    } catch {
      return
    }
    const existing = sessions.get(frame.sessionID)
    if (frame.kind === 'session-end') {
      if (existing != null && existing.senderDID === senderDID) {
        sessions.delete(frame.sessionID)
        void existing.dispose()
      }
      return
    }
    if (frame.kind !== 'message' || !CALL_TYPES.has(frame.body.payload.typ)) return
    if (existing != null && existing.senderDID !== senderDID) return
    frame.body.header = { ...frame.body.header, [HEADER_SENDER_KEY]: senderDID }
    const stamped = encodeFrame(frame)
    if (existing != null) {
      existing.feed(stamped)
      return
    }
    const session = createSession(senderDID, frame.sessionID)
    sessions.set(frame.sessionID, session)
    session.feed(stamped)
  })

  return {
    dispose: async () => {
      unsubscribe()
      const pending = [...sessions.values()].map((session) => session.dispose())
      sessions.clear()
      await Promise.allSettled(pending)
      await server.dispose()
    },
  }
}

const REQUEST_LIKE = new Set(['request', 'stream', 'channel', 'send'])

export type UnroutedTagResponderParams = {
  mux: HubMux
  localDID: string
  inbound: InboundPath
  isRegistered: (protocol: string) => boolean
  sealReply: (recipientDID: string, taggedPayload: Uint8Array) => Promise<SegmentFrame>
}

export function createUnroutedTagResponder(params: UnroutedTagResponderParams): {
  dispose: () => void
} {
  const { mux, localDID, inbound, isRegistered, sealReply } = params
  let seq = 0
  let tail: Promise<void> = Promise.resolve()
  const unsubscribe = inbound((message) => {
    if (isRegistered(message.protocol)) return
    let frame: HubFrame
    try {
      frame = decodeFrame(message.payload)
    } catch {
      return
    }
    if (frame.kind !== 'message') return
    const payload = frame.body.payload
    const rid = payload.rid
    if (typeof rid !== 'string' || !REQUEST_LIKE.has(payload.typ)) return
    const errorPayload = new HandlerError({
      code: ErrorCodes.INVALID_MESSAGE,
      message: `No handler registered for protocol "${message.protocol}"`,
    }).toPayload(rid)
    const protocol = message.protocol
    const senderDID = message.senderDID
    tail = tail
      .then(async () => {
        const nack = encodeFrame({
          v: 1,
          sessionID: frame.sessionID,
          seq: seq++,
          kind: 'message',
          body: { header: {}, payload: errorPayload },
        })
        const tagged = encodeDirectedPayload(protocol, nack)
        const sealed = await sealReply(senderDID, tagged)
        await mux.mailbox.publish({ senderDID: localDID, ...sealed })
      })
      .catch(() => {})
  })
  return { dispose: unsubscribe }
}
