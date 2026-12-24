import { Transport, type TransportType } from '@enkaku/transport'
import { type Deferred, defer } from '@sozai/async'

import { TunnelClosedError } from './errors.js'
import { UNREAD_BYTES, UNREAD_MESSAGES } from './tunnel-limits.js'

export type TunnelStreamsParams = {
  write(value: unknown): Promise<void>
  close(): Promise<void>
}
export type TunnelStreams = {
  transport: TransportType<unknown, unknown>
  push(value: unknown, size: number): boolean
  endReading(): void
  stopWriting(): Promise<void>
  failWriting(error: unknown): void
  fail(error: unknown): void
  read: Promise<void>
}

type UnreadMessage = { value: unknown; size: number }

export function createTunnelStreams(params: TunnelStreamsParams): TunnelStreams {
  const unread: Array<UnreadMessage> = []
  const read = defer<void>()
  const written = defer<void>()
  let reader: ReadableStreamDefaultController<unknown> | undefined
  let writer: WritableStreamDefaultController | undefined
  let waiting: Deferred<void> | undefined
  let bytes = 0
  let ending = false
  let readingDone = false
  let writingDone = false
  let accepted = 0
  let settled = 0
  let limit = Number.POSITIVE_INFINITY

  const dropUnread = () => {
    readingDone = true
    unread.length = 0
    waiting?.resolve()
    read.resolve()
  }
  const checkWritten = () => {
    if (settled >= limit) written.resolve()
  }
  const closeWriting = () => {
    writingDone = true
    limit = Math.min(limit, settled)
    checkWritten()
    return params.close()
  }
  const failWriting = (error: unknown) => {
    if (writingDone) return
    writingDone = true
    writer?.error(error)
  }
  const finishReading = () => {
    if (readingDone || unread.length > 0) return
    reader?.close()
    dropUnread()
  }
  const readable = new ReadableStream<unknown>(
    {
      start: (controller) => {
        reader = controller
      },
      pull: (controller) => {
        const message = unread.shift()
        if (message != null) {
          bytes -= message.size
          controller.enqueue(message.value)
          if (ending) finishReading()
          return
        }
        if (readingDone) return
        waiting = defer<void>()
        return waiting.promise
      },
      cancel: () => {
        dropUnread()
        return params.close()
      },
    },
    { highWaterMark: 0 },
  )
  const writable = new WritableStream<unknown>(
    {
      start: (controller) => {
        writer = controller
      },
      write: async (value) => {
        if (settled >= limit) throw new TunnelClosedError('ended')
        try {
          await params.write(value)
        } finally {
          settled++
          checkWritten()
        }
      },
      close: closeWriting,
      abort: closeWriting,
    },
    {
      highWaterMark: 1,
      size: () => {
        accepted++
        return 1
      },
    },
  )
  return {
    transport: new Transport<unknown, unknown>({ stream: { readable, writable } }),
    read: read.promise,
    push: (value, size) => {
      if (readingDone || ending) return true
      if (waiting != null) {
        const delivered = waiting
        waiting = undefined
        reader?.enqueue(value)
        delivered.resolve()
        return true
      }
      if (unread.length >= UNREAD_MESSAGES || bytes + size > UNREAD_BYTES) return false
      unread.push({ value, size })
      bytes += size
      return true
    },
    endReading: () => {
      ending = true
      finishReading()
    },
    stopWriting: () => {
      limit = Math.min(limit, accepted)
      checkWritten()
      return written.promise
    },
    failWriting,
    fail: (error) => {
      if (!readingDone) {
        reader?.error(error)
        dropUnread()
      }
      failWriting(error)
    },
  }
}
