import { ServerAuthenticationError } from '@enkaku/client'
import { randomIdentity } from '@kokuin/token'
import { expect, test } from 'vitest'

import { HubClient } from '../src/client.js'
import { createHTTPHubClient } from '../src/http-client.js'

const fetchUnsigned = async () => new Response('unavailable', { status: 503 })

for (const wrapper of ['HubClient', 'createHTTPHubClient'] as const) {
  test(`${wrapper} forwards verification and refuses unsigned HTTP failures`, async () => {
    const params = {
      identity: randomIdentity(),
      serverID: randomIdentity().id,
      verifyReply: true,
      fetch: fetchUnsigned,
    }
    if (wrapper === 'HubClient') {
      const client = new HubClient({ ...params, url: 'https://hub.invalid' })
      try {
        await expect(client.chainInfo({ chainID: 'A'.repeat(43) })).rejects.toBeInstanceOf(
          ServerAuthenticationError,
        )
      } finally {
        await client.dispose()
      }
    } else {
      const client = await createHTTPHubClient(params)('https://hub.invalid')
      try {
        await expect(
          client.request('hub/v1/chain/info', { param: { chainID: 'A'.repeat(43) } }),
        ).rejects.toBeInstanceOf(ServerAuthenticationError)
      } finally {
        await client.dispose()
      }
    }
  })
}
