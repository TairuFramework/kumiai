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

  test.each([408, 429, 500, 503])('reports status %i as a hub to try again', async (status) => {
    const { fetch } = routedFetch(() => new Response(null, { status }))

    await expect(fetchHubInfo({ hubURL: 'http://h.example', fetch })).rejects.toMatchObject({
      reason: 'HUB_INFO_UNAVAILABLE',
      category: 'unavailable',
      message: `hub /info at http://h.example/info responded with status ${status}`,
    })
  })

  test.each([
    ['a missing page', new Response(null, { status: 404 }), 'responded with status 404'],
    ['a body without a did', Response.json({ protocols: {} }), 'returned an unexpected shape'],
    [
      'null protocols',
      Response.json({ did: 'did:key:hub', protocols: null }),
      'returned an unexpected shape',
    ],
    [
      'a list of protocols',
      Response.json({ did: 'did:key:hub', protocols: ['/relay'] }),
      'returned an unexpected shape',
    ],
    [
      'a protocol without a path',
      Response.json({ did: 'did:key:hub', protocols: { relay: 2 } }),
      'returned an unexpected shape',
    ],
    ['a page that is not JSON', new Response('<html></html>'), 'returned invalid JSON'],
  ])('reports %s as an invalid answer', async (_label, response, message) => {
    const { fetch } = routedFetch(() => response)

    const error = await fetchHubInfo({ hubURL: 'http://h.example', fetch }).catch(
      (cause: unknown) => cause,
    )
    expect(error).toMatchObject({
      reason: 'HUB_INFO_INVALID',
      category: 'invalid',
      message: `hub /info at http://h.example/info ${message}`,
    })
    expect((error as Error).cause).toBeUndefined()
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

test.each(['http://hub.example/info', 'ftp://hub.example/info'])(
  'refuses HTTPS downgrade to %s',
  async (url) => {
    const response = Response.json({ did: 'did:key:hub', protocols: {} })
    Object.defineProperty(response, 'url', { value: url })
    await expect(
      fetchHubInfo({ hubURL: 'https://hub.example', fetch: async () => response }),
    ).rejects.toMatchObject({
      reason: 'HUB_INFO_INVALID',
      message: 'hub /info redirected away from HTTPS',
    })
  },
)
