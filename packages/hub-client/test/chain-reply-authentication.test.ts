import { ServerAuthenticationError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, isSignedToken, randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createHubLike } from '../src/hub-like.js'

const operations = [
  {
    name: 'register',
    call: (chain: HubChainCapability) =>
      chain.register({ genesisKey: new Uint8Array(32), genesis: new Uint8Array([1]) }),
    result: { chainID: 'A'.repeat(43) },
  },
  {
    name: 'bind',
    call: (chain: HubChainCapability) =>
      chain.bind({ chainID: 'A'.repeat(43), tags: ['B'.repeat(43)] }),
    result: { topicIDs: ['C'.repeat(43)] },
  },
  {
    name: 'prove',
    call: (chain: HubChainCapability) => chain.prove({ proof: new Uint8Array([2]) }),
    result: { node: null, live: true, adoptedChild: null },
  },
  {
    name: 'info',
    call: (chain: HubChainCapability) => chain.info({ chainID: 'A'.repeat(43) }),
    result: {
      genesis: 'AQ==',
      controllerKey: null,
      controllerSeq: 0,
      controllerIndex: 0,
      handovers: [],
    },
  },
  {
    name: 'control',
    call: (chain: HubChainCapability) => chain.control({ statement: new Uint8Array([3]) }),
    result: { adopted: true as const },
  },
]

for (const form of ['unsigned', 'other signer', 'other request'] as const) {
  for (const errorReply of [false, true]) {
    test.each(operations)(
      `$name refuses ${form} ${errorReply ? 'errors' : 'results'} with a live receive channel`,
      async ({ call, result }) => {
        const wire = new DirectTransports<
          AnyServerMessageOf<HubProtocol>,
          AnyClientMessageOf<HubProtocol>
        >()
        const identity = randomIdentity()
        const signer = form === 'other signer' ? randomIdentity() : identity
        const adapter = createHubLike({
          runtime: createRuntime(),
          localDID: randomIdentity().id,
          authenticatedHub: {
            identity: randomIdentity(),
            getHubDID: () => identity.id,
            createTransport: () => wire.client,
          },
        })
        const responding = (async () => {
          for (;;) {
            const message = (await wire.server.read()).value
            if (message == null) return
            if (message.payload.typ !== 'request') continue
            if (!isSignedToken(message) || typeof message.payload.jti !== 'string')
              throw new Error('Expected signed request')
            const binding = {
              rid: message.payload.rid,
              req: form === 'other request' ? 'another-request' : message.payload.jti,
            }
            const payload = errorReply
              ? {
                  ...binding,
                  typ: 'error' as const,
                  code: 'HUB_RATE_LIMITED',
                  msg: 'untrusted rate limit',
                  data: {},
                }
              : { ...binding, typ: 'result' as const, val: result }
            await wire.server.write(
              form === 'unsigned'
                ? createUnsignedToken({ payload })
                : await signer.signToken({ payload }),
            )
          }
        })().catch(() => {})
        try {
          const chain = adapter.chain
          if (chain == null) throw new Error('Missing chain')
          await expect(call(chain)).rejects.toBeInstanceOf(ServerAuthenticationError)
        } finally {
          await adapter.dispose()
          await wire.dispose()
          await responding
        }
      },
    )
  }
}
