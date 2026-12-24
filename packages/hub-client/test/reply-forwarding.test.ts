import { RequestError } from '@enkaku/client'
import { randomIdentity } from '@kokuin/token'
import { expect, test } from 'vitest'

import { HubClient } from '../src/client.js'
import { createHTTPHubClient } from '../src/http-client.js'

async function assertHTTPFailure(call: PromiseLike<unknown>, status: number) {
  const error = await Promise.resolve(call).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(RequestError)
  expect(error).toMatchObject({ code: 'EK09', data: { reason: 'HTTP_OUTCOME_UNKNOWN', status } })
}

for (const wrapper of ['HubClient', 'createHTTPHubClient'] as const) {
  test.each([503, 403])(`${wrapper} forwards verification for HTTP %i`, async (status) => {
    const params = {
      identity: randomIdentity(),
      serverID: randomIdentity().id,
      verifyReply: true,
      fetch: async () => new Response('unavailable', { status }),
    }
    if (wrapper === 'HubClient') {
      const client = new HubClient({ ...params, url: 'https://hub.invalid' })
      try {
        await assertHTTPFailure(client.chainInfo({ chainID: 'A'.repeat(43) }), status)
      } finally {
        await client.dispose()
      }
    } else {
      const client = await createHTTPHubClient(params)('https://hub.invalid')
      try {
        await assertHTTPFailure(
          client.request('hub/v1/chain/info', { param: { chainID: 'A'.repeat(43) } }),
          status,
        )
      } finally {
        await client.dispose()
      }
    }
  })
}
