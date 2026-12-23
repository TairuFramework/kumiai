import { Client } from '@enkaku/client'
import type { ClientTransportOf, ProtocolDefinition } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { expect, expectTypeOf, test, vi } from 'vitest'

import type { DeviceProtocols } from '../src/device-types.js'
import type { TunnelDefinition, TunnelDefinitions } from '../src/tunnel-types.js'
import { setupTunnelHost } from './fixtures/tunnel-host.js'

const filesProtocol = {
  'files/size': {
    type: 'request',
    param: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    },
    result: { type: 'number' },
  },
} as const satisfies ProtocolDefinition
type FilesProtocol = typeof filesProtocol

const files: TunnelDefinition<DeviceProtocols, FilesProtocol> = {
  accept: ({ memberDID }) => memberDID.startsWith('did:'),
  serve: ({ transport }) =>
    serve<FilesProtocol>({
      transport,
      protocol: filesProtocol,
      requireAuth: false,
      handlers: { 'files/size': ({ param }) => param.name.length },
    }),
}

test('a definition for one protocol fits and carries a client and a server', async () => {
  const definitions: TunnelDefinitions<DeviceProtocols> = { files }
  expectTypeOf<ClientTransportOf<FilesProtocol>>().toExtend<
    ConstructorParameters<typeof Client<FilesProtocol>>[0]['transport']
  >()
  const f = await setupTunnelHost(definitions)
  const transport = (await f.open(1, 'files').transport) as ClientTransportOf<FilesProtocol>
  const client = new Client<FilesProtocol>({ transport })
  expect(await client.request('files/size', { param: { name: 'notes' } })).toBe(5)
  await client.dispose()
  await vi.waitFor(() => expect(f.acceptor.entries()).toHaveLength(0))
  expect(f.world.hub.held()).toBe(2)
  await f.release()
})
