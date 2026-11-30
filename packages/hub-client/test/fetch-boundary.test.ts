import { createServer } from 'node:http'
import { afterEach, expect, test, vi } from 'vitest'

import { createHubFetch, HubResponseError } from '../src/index.js'

afterEach(() => vi.restoreAllMocks())

test('refuses a redirect by default before reaching the target', async () => {
  let targetRequests = 0
  const server = createServer((request, response) => {
    if (request.url === '/rpc') {
      response.writeHead(307, { location: '/target' }).end()
    } else {
      targetRequests++
      response.end('{}')
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (address == null || typeof address === 'string') throw new Error('Missing server port')
    await expect(createHubFetch()(`http://127.0.0.1:${address.port}/rpc`)).rejects.toThrow()
    expect(targetRequests).toBe(0)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error == null ? resolve() : reject(error)))
    })
  }
})

test.each(['follow', 'manual', 'error'] as const)(
  'preserves explicit init redirect %s over Request redirect',
  async (redirect) => {
    const hostFetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}'))
    const request = new Request('https://hub.example/rpc', { redirect: 'manual' })
    await createHubFetch({ fetch: hostFetch })(request, { redirect })
    expect(hostFetch.mock.calls[0]?.[1]?.redirect).toBe(redirect)
  },
)

test.each(['follow', 'manual', 'error'] as const)(
  'preserves Request redirect %s when init does not override it',
  async (redirect) => {
    const hostFetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}'))
    const request = new Request('https://hub.example/rpc', { redirect })
    await createHubFetch({ fetch: hostFetch })(request)
    expect(hostFetch.mock.calls[0]?.[1]?.redirect).toBe(redirect)
  },
)

test.each(['opaque', 'opaqueredirect', 'error'] as const)(
  'rejects response type %s with a typed error before reading the body',
  async (type) => {
    const response = new Response('{}')
    vi.spyOn(response, 'type', 'get').mockReturnValue(type)
    const body = vi.spyOn(response, 'body', 'get')
    const fetch = createHubFetch({ fetch: async () => response })
    await expect(fetch('https://hub.example/rpc')).rejects.toBeInstanceOf(HubResponseError)
    expect(body).not.toHaveBeenCalled()
  },
)

test('rejects status zero with a typed error independently of response type', async () => {
  const response = Response.error()
  vi.spyOn(response, 'type', 'get').mockReturnValue('default')
  const body = vi.spyOn(response, 'body', 'get')
  await expect(
    createHubFetch({ fetch: async () => response })('https://hub.example/rpc'),
  ).rejects.toBeInstanceOf(HubResponseError)
  expect(body).not.toHaveBeenCalled()
})

test.each([201, 429])(
  'preserves status %s, status text, headers and bounded body',
  async (status) => {
    const source = new Response('{"ok":true}', {
      status,
      statusText: 'Hub status',
      headers: { 'content-type': 'application/json', 'enkaku-session-id': 'session-boundary' },
    })
    const response = await createHubFetch({ fetch: async () => source })('https://hub.example/rpc')
    expect(response.status).toBe(status)
    expect(response.statusText).toBe('Hub status')
    expect([...response.headers]).toEqual([...source.headers])
    expect(await response.json()).toEqual({ ok: true })
  },
)
