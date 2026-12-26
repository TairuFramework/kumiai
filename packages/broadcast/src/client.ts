import type { TransportType } from '@enkaku/transport'
import { Disposer } from '@sozai/async'
import { createRuntime, type Runtime } from '@sozai/runtime'

import { buildEventMessage } from './event-frame.js'
import { sendWhile } from './send-condition.js'
import type { BroadcastMessage } from './transport.js'
import { type AcceptReply, isAcceptedReply } from './utils.js'

export type RequestData = { kind: 'req'; rid: string; prm: unknown; gather?: boolean }
export type ReplyData = { kind: 'res'; rid: string; ok?: unknown; err?: string }

export type RequestOptions = { errorThreshold?: number; timeoutMs?: number }
export type GatherOptions<T = unknown> = {
  quorum?: number
  timeoutMs?: number
  onReply?(reply: GatheredReply<T>): void
  signal?: AbortSignal
}
export type GatheredReply<T = unknown> = { senderDID: string; value: T }

export type BroadcastLogger = {
  debug(message: string, properties: Record<string, unknown>): void
}

export type BroadcastClientParams = {
  transport: TransportType<BroadcastMessage, BroadcastMessage>
  logger?: BroadcastLogger
  runtime?: Runtime
  waitForReplies?: () => Promise<void> | undefined
}

const DEFAULT_TIMEOUT_MS = 5000

type ReceivedReply = { kind: 'res'; rid: string; ok?: unknown; err?: string | null }

function isReply(value: unknown): value is ReceivedReply {
  if (typeof value !== 'object' || value == null) return false
  const { kind, rid, err } = value as Record<string, unknown>
  return kind === 'res' && typeof rid === 'string' && (err == null || typeof err === 'string')
}

type PendingEntry = {
  collect: (reply: ReceivedReply, senderDID: string) => void
  onDispose: () => void
}

type AcceptsParams = { prc: string; reply: ReceivedReply; acceptReply: AcceptReply | undefined }

type SendParams = {
  prc: string
  data: RequestData
  entry: PendingEntry
}

export type BroadcastClientDispatchParams = {
  prc: string
  data?: Record<string, unknown>
}

export type BroadcastClientRequestParams = {
  prc: string
  prm?: unknown
  signal?: AbortSignal
  acceptReply?: AcceptReply
} & RequestOptions

export type BroadcastClientGatherParams = {
  prc: string
  prm?: unknown
  acceptReply?: AcceptReply
} & GatherOptions

export class BroadcastClient extends Disposer {
  #transport: TransportType<BroadcastMessage, BroadcastMessage>
  #logger: BroadcastLogger | undefined
  #getRandomID: () => string
  #pending: Map<string, PendingEntry> = new Map()
  #waitForReplies: () => Promise<void> | undefined

  constructor(params: BroadcastClientParams) {
    super({
      dispose: async (reason?: unknown) => {
        const entries = [...this.#pending.values()]
        this.#pending.clear()
        for (const entry of entries) {
          entry.onDispose()
        }
        await this.#transport.dispose(reason)
      },
    })
    this.#transport = params.transport
    this.#logger = params.logger
    this.#getRandomID = (params.runtime ?? createRuntime()).getRandomID
    this.#waitForReplies = params.waitForReplies ?? (() => undefined)
    void this.#read().catch(() => {})
  }

  async #read(): Promise<void> {
    for await (const msg of this.#transport) {
      const payload = msg?.payload
      if (payload?.typ !== 'ctrl') {
        continue
      }
      const { data } = payload
      if (!isReply(data)) {
        continue
      }
      const senderDID = (msg as { senderDID?: unknown }).senderDID
      if (typeof senderDID !== 'string' || senderDID === '') {
        continue
      }
      this.#pending.get(data.rid)?.collect(data, senderDID)
    }
  }

  #accepts({ prc, reply, acceptReply }: AcceptsParams): boolean {
    if (isAcceptedReply(acceptReply, reply.ok)) return true
    try {
      this.#logger?.debug('Broadcast reply refused', { procedure: prc })
    } catch {}
    return false
  }

  #isPending(rid: string, entry: PendingEntry): boolean {
    return this.#pending.get(rid) === entry
  }

  #forget(rid: string, entry: PendingEntry): void {
    if (this.#isPending(rid, entry)) this.#pending.delete(rid)
  }

  async #send({ prc, data, entry }: SendParams): Promise<void> {
    const waiting = this.#waitForReplies()
    if (waiting != null) {
      await waiting
      if (!this.#isPending(data.rid, entry)) return
    }
    await this.#transport.write(
      sendWhile({ payload: { typ: 'ctrl', prc, data } }, () => this.#isPending(data.rid, entry)),
    )
  }

  async dispatch({ prc, data = {} }: BroadcastClientDispatchParams): Promise<void> {
    await this.#transport.write(buildEventMessage({ prc, data }))
  }

  async request({ prc, prm = {}, ...options }: BroadcastClientRequestParams): Promise<unknown> {
    const rid = this.#getRandomID()
    const errorThreshold = options.errorThreshold ?? Number.POSITIVE_INFINITY
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const { signal } = options
    signal?.throwIfAborted()

    return new Promise<unknown>((resolve, reject) => {
      let errorCount = 0
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`Broadcast request "${prc}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        this.#forget(rid, entry)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        reject(signal?.reason)
      }
      const entry: PendingEntry = {
        collect: (reply) => {
          if (reply.err != null) {
            errorCount += 1
            if (errorCount >= errorThreshold) {
              cleanup()
              reject(new Error(`Broadcast request "${prc}" failed after ${errorCount} errors`))
            }
            return
          }
          if (!this.#accepts({ prc, reply, acceptReply: options.acceptReply })) return
          cleanup()
          resolve(reply.ok)
        },
        onDispose: () => {
          cleanup()
          reject(new Error('BroadcastClient disposed'))
        },
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(rid, entry)
      this.#send({ prc, data: { kind: 'req', rid, prm }, entry }).catch((error) => {
        cleanup()
        reject(error)
      })
    })
  }

  async gather({
    prc,
    prm = {},
    ...options
  }: BroadcastClientGatherParams): Promise<Array<GatheredReply>> {
    if (options.signal?.aborted) return []
    const rid = this.#getRandomID()
    const quorum = options.quorum ?? Number.POSITIVE_INFINITY
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const signal = options.signal

    return new Promise<Array<GatheredReply>>((resolve, reject) => {
      const replies: Array<GatheredReply> = []
      const seen = new Set<string>()
      let settled = false
      const settle = (outcome: { ok: true } | { ok: false; error: unknown }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.#forget(rid, entry)
        signal?.removeEventListener('abort', onAbort)
        if (outcome.ok) resolve(replies)
        else reject(outcome.error)
      }
      const onAbort = () => settle({ ok: true })
      const timer = setTimeout(onAbort, timeoutMs)
      const entry: PendingEntry = {
        collect: (reply, senderDID) => {
          if (settled || reply.err != null || seen.has(senderDID)) {
            return
          }
          if (!this.#accepts({ prc, reply, acceptReply: options.acceptReply })) return
          seen.add(senderDID)
          const gathered = { senderDID, value: reply.ok }
          replies.push(gathered)
          try {
            options.onReply?.(gathered)
          } catch {}
          if (replies.length >= quorum) {
            settle({ ok: true })
          }
        },
        onDispose: onAbort,
      }
      this.#pending.set(rid, entry)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        settle({ ok: true })
        return
      }
      this.#send({ prc, data: { kind: 'req', rid, prm, gather: true }, entry }).catch((error) =>
        settle({ ok: false, error }),
      )
    })
  }
}
