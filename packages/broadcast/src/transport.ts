import { Transport, type TransportParams, type TransportType } from '@enkaku/transport'
import { fromUTF, toUTF } from '@sozai/codec'

import type { BroadcastBus } from './bus.js'
import { isStillWanted } from './send-condition.js'

export const BROADCAST_VERSION = 2

export type BroadcastMessage = {
  payload: { typ: string; prc?: string; data?: unknown; [key: string]: unknown }
  senderDID?: string
}

export type ByteTransform = (bytes: Uint8Array) => Uint8Array | Promise<Uint8Array>

export type UnwrapResult = { payload: Uint8Array; senderDID?: string }

export type Unwrap = (
  bytes: Uint8Array,
) => Uint8Array | UnwrapResult | Promise<Uint8Array | UnwrapResult>

export type BroadcastTransportParams = {
  topicID: string
  bus: BroadcastBus
  wrap?: ByteTransform
  unwrap?: Unwrap
  signal?: AbortSignal
}

const identityWrap: ByteTransform = (bytes) => bytes
const identityUnwrap: Unwrap = (bytes) => bytes

function encode(value: unknown): Uint8Array {
  return fromUTF(JSON.stringify(value))
}

export function encodeFrame(message: BroadcastMessage): Uint8Array {
  return encode({ ...message, v: BROADCAST_VERSION })
}

export function decodeFrame(bytes: Uint8Array): BroadcastMessage {
  const { v, ...message } = JSON.parse(toUTF(bytes)) as BroadcastMessage & { v?: unknown }
  if (v !== BROADCAST_VERSION) {
    throw new Error(
      `Unsupported broadcast frame version ${String(v)}; this build reads v${BROADCAST_VERSION}`,
    )
  }
  return message
}

function normalizeUnwrap(result: Uint8Array | UnwrapResult): UnwrapResult {
  return result instanceof Uint8Array ? { payload: result } : result
}

type SendOutcome = { ok: true } | { ok: false; error: unknown }

class BroadcastTransport<R, W> extends Transport<R, W> {
  #outcomes: Array<SendOutcome>

  constructor({ outcomes, ...params }: TransportParams<R, W> & { outcomes: Array<SendOutcome> }) {
    super(params)
    this.#outcomes = outcomes
  }

  override async write(value: W): Promise<void> {
    await super.write(value)
    const outcome = this.#outcomes.shift()
    if (outcome?.ok === false) throw outcome.error
  }
}

export function createBroadcastTransport<R = BroadcastMessage, W = BroadcastMessage>(
  params: BroadcastTransportParams,
): TransportType<R, W> {
  const { topicID, bus, wrap = identityWrap, unwrap = identityUnwrap, signal } = params
  const authenticating = params.unwrap != null

  let unsubscribe: (() => void) | undefined
  let readableController: ReadableStreamDefaultController<R> | undefined
  let readerClosed = false

  function closeReadable() {
    if (!readerClosed) {
      readerClosed = true
      try {
        readableController?.close()
      } catch {}
    }
  }

  const readable = new ReadableStream<R>({
    start(controller) {
      readableController = controller
      unsubscribe = bus.subscribe({
        topicID,
        onMessage: (payload, ack) => {
          let handled = true
          Promise.resolve(unwrap(payload))
            .then((result) => {
              const { payload: bytes, senderDID } = normalizeUnwrap(result)
              const message = decodeFrame(bytes)
              if (authenticating) {
                if (senderDID == null) delete message.senderDID
                else message.senderDID = senderDID
              }
              try {
                controller.enqueue(message as R)
              } catch (error) {
                handled = false
                throw error
              }
            })
            .catch(() => {})
            .finally(() => {
              if (handled) ack?.()
            })
        },
      })
    },
    cancel() {
      unsubscribe?.()
      unsubscribe = undefined
      readerClosed = true
    },
  })

  const send = async (value: W): Promise<void> => {
    const typ = (value as BroadcastMessage | undefined)?.payload?.typ
    if (typ !== 'event' && typ !== 'ctrl') {
      throw new Error(
        `Broadcast transport only carries 'event' and 'ctrl' payloads; got '${typ ?? 'undefined'}'`,
      )
    }
    const message = value as BroadcastMessage
    if (!isStillWanted(message)) return
    const bytes = await wrap(encodeFrame(message))
    if (!isStillWanted(message)) return
    await bus.publish({ topicID, payload: bytes })
  }

  const outcomes: Array<SendOutcome> = []
  const writable = new WritableStream<W>({
    async write(value) {
      try {
        await send(value)
        outcomes.push({ ok: true })
      } catch (error) {
        outcomes.push({ ok: false, error })
      }
    },
    close() {
      unsubscribe?.()
      unsubscribe = undefined
      closeReadable()
    },
  })

  return new BroadcastTransport<R, W>({ stream: { readable, writable }, signal, outcomes })
}
