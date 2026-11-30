/// <reference lib="dom" />

export type HubFetchParams = {
  fetch?: typeof globalThis.fetch
  /** Maximum JSON body or SSE event bytes. Defaults to 16 MiB. */
  maxResponseBytes?: number
}

export type HubResponseErrorParams = {
  status: number
  type: ResponseType
}

/** The HTTP response cannot expose a readable hub RPC result. */
export class HubResponseError extends Error {
  constructor(params: HubResponseErrorParams) {
    super(`Unreadable hub response: type ${params.type}, status ${params.status}`)
    this.name = 'HubResponseError'
  }
}

const MAX_COLLECTION_LENGTH = 500
const MAX_DEPTH = 16
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024

// Count containers without materialising attacker-controlled arrays or objects.
function createCollectionGuard(): (text: string) => void {
  const stack: Array<{ length: number; next: boolean }> = []
  let quoted = false
  let escaped = false
  return (text) => {
    for (const char of text) {
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
        continue
      }
      if (char === ' ' || char === '\n' || char === '\r' || char === '\t') continue
      if (char === ']' || char === '}') {
        stack.pop()
        continue
      }
      const container = stack.at(-1)
      if (char === ',') {
        if (container != null) container.next = true
        continue
      }
      if (container?.next) {
        container.next = false
        if (++container.length > MAX_COLLECTION_LENGTH) {
          throw new Error('Hub response exceeds collection limit')
        }
      }
      if (char === '"') quoted = true
      else if (char === '[' || char === '{') {
        if (stack.length >= MAX_DEPTH) throw new Error('Hub response exceeds nesting limit')
        stack.push({ length: 0, next: true })
      }
    }
  }
}

function guardJSON(response: Response, maxBytes: number): ReadableStream<Uint8Array> | null {
  if (response.body == null) return null
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const encoder = new TextEncoder()
  const guard = createCollectionGuard()
  let bytes = 0
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          if (Number(response.headers.get('content-length')) > maxBytes) {
            throw new Error('Hub response exceeds byte limit')
          }
          // Keep incomplete UTF-8 behind the validation boundary.
          while (true) {
            const { done, value } = await reader.read()
            if (!done) {
              bytes += value.byteLength
              if (bytes > maxBytes) throw new Error('Hub response exceeds byte limit')
            }
            const text = done ? decoder.decode() : decoder.decode(value, { stream: true })
            guard(text)
            if (text !== '') controller.enqueue(encoder.encode(text))
            if (done) {
              controller.close()
              reader.releaseLock()
            }
            if (done || text !== '') return
          }
        } catch (error) {
          // A hostile body's cancellation must not hold up refusal.
          void reader.cancel().catch(() => {})
          reader.releaseLock()
          controller.error(error)
        }
      },
      cancel(reason) {
        const cancelled = reader.cancel(reason)
        reader.releaseLock()
        return cancelled
      },
    },
    { highWaterMark: 0 },
  )
}

function guardSSE(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const encoder = new TextEncoder()
  let guard = createCollectionGuard()
  let bytes = 0
  let line = ''
  let firstLine = true
  let afterCR = false
  let resetAfterCR = false
  const countByte = () => {
    if (++bytes > maxBytes) throw new Error('Hub response exceeds byte limit')
  }
  const finishLine = () => {
    if (firstLine) {
      // Match Enkaku's decoder BOM removal, then eventsource-parser's extra removal.
      line = line.replace(/^\uFEFF/, '').replace(/^(?:\uFEFF|\xEF\xBB\xBF)/, '')
      firstLine = false
    }
    if (line === '') {
      guard = createCollectionGuard()
      return true
    }
    if (line === 'data' || line.startsWith('data:')) {
      const data = line.slice(5)
      guard(data.startsWith(' ') ? data.slice(1) : data)
      guard('\n')
    }
    line = ''
    return false
  }
  return new TransformStream({
    transform(chunk, controller) {
      let decoded = ''
      let start = 0
      for (let index = 0; index < chunk.byteLength; index++) {
        const byte = chunk[index]
        if (afterCR) {
          afterCR = false
          if (byte === 10) {
            countByte()
            decoded += decoder.decode(chunk.subarray(start, index + 1), { stream: true })
            if (resetAfterCR) bytes = 0
            resetAfterCR = false
            start = index + 1
            continue
          }
          if (resetAfterCR) bytes = 0
          resetAfterCR = false
        }
        countByte()
        if (byte === 10 || byte === 13) {
          const text = decoder.decode(chunk.subarray(start, index + 1), { stream: true })
          decoded += text
          line += text.slice(0, -1)
          const empty = finishLine()
          afterCR = byte === 13
          resetAfterCR = empty && afterCR
          if (empty && !afterCR) bytes = 0
          start = index + 1
        }
      }
      const tail = decoder.decode(chunk.subarray(start), { stream: true })
      decoded += tail
      line += tail
      // Re-encode only validated text so an incomplete UTF-8 sequence never reaches Enkaku.
      if (decoded !== '') controller.enqueue(encoder.encode(decoded))
    },
    flush() {
      line += decoder.decode()
      finishLine()
    },
  })
}

/** Guard HTTP JSON bodies and SSE events before Enkaku parses them. */
export function createHubFetch(params: HubFetchParams = {}): typeof globalThis.fetch {
  const fetch = params.fetch ?? globalThis.fetch.bind(globalThis)
  const maxBytes = params.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('Hub response byte limit must be a positive safe integer')
  }
  return async (input, init) => {
    const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'error')
    const response = await fetch(input, { ...init, redirect })
    if (
      response.status === 0 ||
      response.type === 'opaque' ||
      response.type === 'opaqueredirect' ||
      response.type === 'error'
    ) {
      throw new HubResponseError({ status: response.status, type: response.type })
    }
    // SSE can carry replies for concurrent requests as well as receive frames.
    const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined)
    const accept = new Headers(headers).get('accept')?.toLowerCase()
    const contentType = response.headers.get('content-type')?.toLowerCase()
    const isSSE =
      accept?.includes('text/event-stream') || contentType?.includes('text/event-stream')
    const boundedBody =
      isSSE && response.body != null
        ? response.body.pipeThrough(guardSSE(maxBytes))
        : guardJSON(response, maxBytes)
    return new Response(boundedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }
}
