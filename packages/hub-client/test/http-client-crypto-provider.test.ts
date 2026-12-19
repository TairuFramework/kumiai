import { decodeMessage } from '@enkaku/transport'
import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { randomIdentity } from '@kokuin/token'
import { expect, test, vi } from 'vitest'

import { createHTTPHubClient } from '../src/http-client.js'

test.each(['factory', 'dial'] as const)(
  'signed HTTP hub replies use only the injected %s crypto provider',
  async (scope) => {
    const original = { ...nobleCrypto }
    const verify = vi.fn(original.verify)
    const crypto: CryptoProvider = { ...original, verify }
    const unusedVerify = vi.fn(original.verify)
    const identity = randomIdentity({ crypto })
    const server = randomIdentity({ crypto: original })
    const defaults = Object.keys(original).map((key) => {
      return vi.spyOn(nobleCrypto, key as keyof CryptoProvider)
    })
    try {
      const params = {
        identity,
        crypto: scope === 'factory' ? crypto : { ...original, verify: unusedVerify },
        serverID: server.id,
        verifyReply: true,
        fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
          const request = decodeMessage<{ payload: { prc: string; rid: string; jti: string } }>(
            JSON.parse(String(init?.body)),
          )
          expect(request.payload.prc).toBe('hub/v1/info')
          return Response.json(
            await server.signToken({
              payload: {
                typ: 'result',
                rid: request.payload.rid,
                req: request.payload.jti,
                val: { storeID: 'provider-probe' },
              },
            }),
          )
        },
      }
      const client = await createHTTPHubClient(params)(
        'https://hub.example/rpc',
        scope === 'dial' ? { crypto } : undefined,
      )
      try {
        await expect(client.request('hub/v1/info', { param: {} })).resolves.toEqual({
          storeID: 'provider-probe',
        })
        expect(client.verifiedServerID).toBe(server.id)
        expect(verify).toHaveBeenCalled()
        expect(unusedVerify).not.toHaveBeenCalled()
        for (const spy of defaults) expect(spy).not.toHaveBeenCalled()
        await randomIdentity().signToken({ payload: { sub: 'instrument-check' } })
        expect(defaults.some((spy) => spy.mock.calls.length > 0)).toBe(true)
      } finally {
        await client.dispose()
      }
    } finally {
      for (const spy of defaults) spy.mockRestore()
    }
  },
)
