import type { Fetch } from '@sozai/runtime'
import { describe, expect, test } from 'vitest'

import { fetchHubInfo } from '../src/hub-info.js'

function routedFetch(reply: (url: string) => Response | null): {
  fetch: Fetch
  reads: Array<string>
} {
  const reads: Array<string> = []
  const fetch: Fetch = (input, init) => {
    const request = new Request(input, init)
    reads.push(request.url)
    const response = reply(request.url)
    if (response != null) return Promise.resolve(response)
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      if (signal == null) return
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  return { fetch, reads }
}

describe('fetchHubInfo', () => {
  test('reads /info against the origin of a mounted hub URL', async () => {
    const { fetch, reads } = routedFetch((url) =>
      url === 'http://h.example:4321/info'
        ? Response.json({ did: 'did:key:hub', protocols: { relay: '/relay' } })
        : new Response(null, { status: 404 }),
    )

    const info = await fetchHubInfo({ hubURL: 'http://h.example:4321/relay', fetch })

    expect(info).toEqual({ did: 'did:key:hub', protocols: { relay: '/relay' } })
    expect(reads).toEqual(['http://h.example:4321/info'])
  })

  test('rejects a non-2xx reply', async () => {
    const { fetch } = routedFetch(() => new Response(null, { status: 503 }))

    await expect(fetchHubInfo({ hubURL: 'http://h.example', fetch })).rejects.toThrow(
      'hub /info at http://h.example/info responded with status 503',
    )
  })

  test('rejects a body without a did', async () => {
    const { fetch } = routedFetch(() => Response.json({ protocols: {} }))

    await expect(fetchHubInfo({ hubURL: 'http://h.example', fetch })).rejects.toThrow(
      'hub /info at http://h.example/info returned an unexpected shape',
    )
  })

  test("aborts on the caller's signal", async () => {
    const { fetch } = routedFetch(() => null)
    const controller = new AbortController()
    const reason = new Error('disposed')

    const pending = fetchHubInfo({
      hubURL: 'http://h.example',
      fetch,
      timeoutMs: 60_000,
      signal: controller.signal,
    })
    controller.abort(reason)

    await expect(pending).rejects.toBe(reason)
  })

  test('times out after timeoutMs', async () => {
    const { fetch } = routedFetch(() => null)

    await expect(
      fetchHubInfo({ hubURL: 'http://h.example', fetch, timeoutMs: 20 }),
    ).rejects.toMatchObject({ name: 'TimeoutError' })
  })
})

test.each(['the request', 'the response body'] as const)(
  'reports a hub that is lost during %s as unreachable',
  async (phase) => {
    const failure = new TypeError('fetch failed')
    const fetch = async (): Promise<Response> => {
      if (phase === 'the request') throw failure
      return new Response(new ReadableStream({ start: (controller) => controller.error(failure) }))
    }
    await expect(fetchHubInfo({ hubURL: 'http://h.example', fetch })).rejects.toMatchObject({
      reason: 'HUB_UNREACHABLE',
      category: 'unavailable',
      cause: failure,
    })
  },
)

test('rejects null protocols', async () => {
  await expect(
    fetchHubInfo({
      hubURL: 'https://hub.example',
      fetch: async () => Response.json({ did: 'did:key:hub', protocols: null }),
    }),
  ).rejects.toThrow('unexpected shape')
})

test.each(['http://hub.example/info', 'ftp://hub.example/info'])(
  'refuses HTTPS downgrade to %s',
  async (url) => {
    const response = Response.json({ did: 'did:key:hub', protocols: {} })
    Object.defineProperty(response, 'url', { value: url })
    await expect(
      fetchHubInfo({ hubURL: 'https://hub.example', fetch: async () => response }),
    ).rejects.toThrow('HTTPS')
  },
)
