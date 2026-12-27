import { Client, ConnectionError } from '@enkaku/client'
import {
  type ClientTransportOf,
  EnkakuErrors,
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

export type DirectedClientParams<Protocol extends ProtocolDefinition = ProtocolDefinition> = {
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
  definition?: Protocol
  requestTimeoutMs?: number
}

const CALL_TYPES = new Set(['request', 'stream', 'channel', 'event', 'send', 'abort'])
const REPLY_TYPES = new Set(['result', 'receive', 'error'])
const OPENING_CALL_TYPES = new Set(['request', 'stream', 'channel'])
const FINAL_REPLY_TYPES = new Set(['result', 'error'])

function isFinalReply(bytes: Uint8Array): boolean {
  const frame = decodeFrame(bytes)
  return frame.kind === 'message' && FINAL_REPLY_TYPES.has(frame.body.payload.typ)
}

function createInboxQueue(onClose: () => void) {
  const queue: Array<StoredMessage> = []
  let resolveNext: ((result: IteratorResult<StoredMessage>) => void) | undefined
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    queue.length = 0
    resolveNext?.({ done: true, value: undefined })
    resolveNext = undefined
    onClose()
  }
  const iterator: AsyncIterator<StoredMessage> = {
    next() {
      if (closed) return Promise.resolve({ done: true, value: undefined })
      const value = queue.shift()
      if (value != null) return Promise.resolve({ done: false, value })
      return new Promise((resolve) => {
        resolveNext = resolve
      })
    },
    async return() {
      close()
      return { done: true, value: undefined }
    },
  }
  return {
    subscription: { [Symbol.asyncIterator]: () => iterator, return: close },
    feed(value: StoredMessage) {
      if (closed) return
      if (resolveNext == null) queue.push(value)
      else {
        resolveNext({ done: false, value })
        resolveNext = undefined
      }
    },
  }
}

type DirectedCall = { ended: boolean }

type QueuedMessage = {
  typ: string
  rid?: string
  call?: DirectedCall
}

export type DirectedClient<Protocol extends ProtocolDefinition> = {
  client: Client<Protocol>
  readonly closed: boolean
  dispose: () => Promise<void>
}

export function createDirectedClient<Protocol extends ProtocolDefinition>(
  params: DirectedClientParams<Protocol>,
): DirectedClient<Protocol> {
  const { mux, localDID, memberDID, sendTopicID, receiveTopicID, inbound, wrap, protocol } = params
  const requestTimeoutMs = params.requestTimeoutMs ?? DEFAULT_DIRECTED_REQUEST_TIMEOUT_MS
  const { getRandomID } = params.runtime ?? createRuntime()
  const sessionID = getRandomID()
  let closed = false
  let unsubscribe: (() => void) | undefined
  const pending = new Map<string, Array<DirectedCall>>()
  const writing: Array<QueuedMessage> = []
  const unsent = new Set<string>()
  const isStillWanted = ({ typ, rid, call }: QueuedMessage): boolean => {
    if (rid == null) return true
    if (call != null) {
      if (call.ended) unsent.add(rid)
      else unsent.delete(rid)
      return !call.ended
    }
    if (!unsent.has(rid)) return true
    if (typ === 'abort') unsent.delete(rid)
    return false
  }
  const hub: MailboxHub = {
    publishSignal: mux.mailbox.publishSignal,
    ...(mux.mailbox.events == null ? {} : { events: mux.mailbox.events }),
    async publish(publishParams) {
      const message =
        decodeFrame(publishParams.payload).kind === 'message' ? writing.shift() : undefined
      if (message != null && !isStillWanted(message)) return { sequenceID: '' }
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
      if (message != null && !isStillWanted(message)) return { sequenceID: '' }
      return mux.mailbox.publish({ senderDID: publishParams.senderDID, ...sealed })
    },
    subscribe() {},
    unsubscribe() {},
    receive(): ReturnType<MailboxHub['receive']> {
      const inbox = createInboxQueue(() => {
        closed = true
        unsubscribe?.()
        unsubscribe = undefined
      })
      unsubscribe = inbound((message) => {
        if (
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
        inbox.feed(message)
      })
      return inbox.subscription
    },
  }
  const transport = createHubTunnelTransport({
    hub,
    sessionID,
    localDID,
    sendTopicID,
    receiveTopicID,
  }) as ClientTransportOf<Protocol>
  const write = transport.write.bind(transport)
  transport.write = (message) => {
    const { typ, rid } = message.payload as { typ: string; rid?: string }
    const call = rid != null && OPENING_CALL_TYPES.has(typ) ? pending.get(rid)?.at(-1) : undefined
    writing.push({ typ, rid, call })
    return write(message)
  }
  const read = transport.read.bind(transport)
  transport.read = async () => {
    const next = await read()
    if (next.done)
      client.abort(
        new ConnectionError(
          EnkakuErrors.params('CONNECTION_LOST', { message: 'Transport disposed' }),
        ),
      )
    return next
  }
  const client = new Client<Protocol>({
    transport,
    serverID: memberDID,
    requestTimeoutMs,
    protocol: params.definition,
  })
  client.events.on('requestStart', ({ rid }) => {
    const calls = pending.get(rid) ?? []
    calls.push({ ended: false })
    pending.set(rid, calls)
  })
  client.events.on('requestEnd', ({ rid }) => {
    const calls = pending.get(rid)
    const ended = calls?.shift()
    if (ended != null) ended.ended = true
    if (calls?.length === 0) pending.delete(rid)
  })
  return {
    client,
    get closed() {
      return closed || client.signal.aborted
    },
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
  const retired = new Set<string>()

  const createSession = (senderDID: string, sessionID: string): ServerSession => {
    const inbox = createInboxQueue(() => {
      if (sessions.get(sessionID) !== session) return
      sessions.delete(sessionID)
      retired.add(JSON.stringify([senderDID, sessionID]))
      if (retired.size > 64) {
        const oldest = retired.values().next()
        if (!oldest.done) retired.delete(oldest.value)
      }
    })
    const sessionHub: MailboxHub = {
      publishSignal: mux.mailbox.publishSignal,
      ...(mux.mailbox.events == null ? {} : { events: mux.mailbox.events }),
      async publish(publishParams) {
        const tagged = encodeDirectedPayload(protocolName, publishParams.payload)
        let sealed: SegmentFrame
        try {
          sealed =
            params.seal == null
              ? {
                  topicID: publishParams.topicID,
                  payload: await wrap({
                    bytes: tagged,
                    aad: encodeAppAAD({ topicID: publishParams.topicID, intent: 'ephemeral' }),
                  }),
                }
              : await params.seal({ recipientDID: senderDID, bytes: tagged })
        } catch (error) {
          if (isFinalReply(publishParams.payload)) return { sequenceID: '' }
          throw error
        }
        return mux.mailbox.publish({ senderDID: publishParams.senderDID, ...sealed })
      },
      subscribe() {},
      unsubscribe() {},
      receive: () => inbox.subscription,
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
        inbox.feed(message)
      },
      dispose: async () => {
        inbox.subscription.return()
        await tunnel.dispose()
      },
    }
    void server
      .handle(tunnel as ServerTransportOf<Protocol>)
      .then(inbox.subscription.return, inbox.subscription.return)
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
    if (retired.has(JSON.stringify([senderDID, frame.sessionID]))) return
    const existing = sessions.get(frame.sessionID)
    if (frame.kind === 'session-end') {
      if (existing != null && existing.senderDID === senderDID) {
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
    const errorPayload = new HandlerError(
      EnkakuErrors.params('INVALID_MESSAGE', {
        message: `No handler registered for protocol "${message.protocol}"`,
      }),
    ).toPayload(rid)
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
