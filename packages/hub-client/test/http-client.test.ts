import { Client } from '@enkaku/client'
import { decodeMessage } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { Fetch } from '@sozai/runtime'
import { describe, expect, type Mock, test, vi } from 'vitest'

import { createHTTPHubClient } from '../src/http-client.js'

function req<T>(value: T | undefined): T {
  if (value == null) throw new Error('expected value to be defined')
  return value
}

type ResultPayload = {
  typ: 'result'
  rid: string
  val: unknown
}

function resultResponse(rid: string, val: unknown): Response {
  const token = {
    header: { typ: 'JWT', alg: 'none' },
    payload: { typ: 'result', rid, val } satisfies ResultPayload,
  }
  return new Response(JSON.stringify(token), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

type FetchMock = Mock & Fetch

function createResultFetch(): FetchMock {
  const fn = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = decodeMessage<{ payload: { rid: string } }>(JSON.parse(String(init?.body)))
    return resultResponse(body.payload.rid, { stored: 0 })
  })
  return fn as unknown as FetchMock
}

describe('createHTTPHubClient', () => {
  test('returns an async function that produces a Client instance', async () => {
    const identity = randomIdentity()
    const factory = createHTTPHubClient({ identity, fetch: createResultFetch() })
    expect(typeof factory).toBe('function')

    const client = await factory('https://hub.example/')
    expect(client).toBeInstanceOf(Client)
    await client.dispose()
  })

  test('forwards fetch to the transport; request hits the configured URL', async () => {
    const identity = randomIdentity()
    const fetchMock = createResultFetch()
    const factory = createHTTPHubClient({ identity, fetch: fetchMock })

    const client = await factory('https://hub.example/rpc')
    const result = await client.request('hub/v1/keypackage/upload', {
      param: { keyPackages: [] },
    })

    expect(result).toEqual({ stored: 0 })
    expect(fetchMock).toHaveBeenCalled()
    const firstCall = req(fetchMock.mock.calls[0])
    expect(firstCall[0]).toBe('https://hub.example/rpc')

    await client.dispose()
  })

  test('construct succeeds with serverID present and without it', async () => {
    const identity = randomIdentity()

    const withServerID = createHTTPHubClient({
      identity,
      fetch: createResultFetch(),
      serverID: 'did:example:hub',
    })
    const c1 = await withServerID('https://hub.example/')
    expect(c1).toBeInstanceOf(Client)
    await c1.dispose()

    const withoutServerID = createHTTPHubClient({
      identity,
      fetch: createResultFetch(),
    })
    const c2 = await withoutServerID('https://hub.example/')
    expect(c2).toBeInstanceOf(Client)
    await c2.dispose()
  })

  test('per-call URL independence: distinct URLs route through distinct clients', async () => {
    const identity = randomIdentity()
    const fetchMock = createResultFetch()
    const factory = createHTTPHubClient({ identity, fetch: fetchMock })

    const clientA = await factory('https://a.example/')
    const clientB = await factory('https://b.example/')

    await clientA.request('hub/v1/keypackage/upload', { param: { keyPackages: [] } })
    await clientB.request('hub/v1/keypackage/upload', { param: { keyPackages: [] } })

    const urls = fetchMock.mock.calls.map((call) => call[0])
    expect(urls).toContain('https://a.example/')
    expect(urls).toContain('https://b.example/')
    expect(urls.filter((u) => u === 'https://a.example/')).toHaveLength(1)
    expect(urls.filter((u) => u === 'https://b.example/')).toHaveLength(1)

    await clientA.dispose()
    await clientB.dispose()
  })
})
