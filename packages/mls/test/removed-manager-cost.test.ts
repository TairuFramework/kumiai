import { createAdd, createRemove, createRevoke, digestOf } from '@kokuin/controller'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { encodePublicKey } from '@kokuin/token'
import { expect, test } from 'vitest'

import { createControllerHeadCache } from '../src/embedded-resolver.js'
import { verifyLeafCredential } from '../src/engine/authentication.js'
import { makeEngineCredential } from '../src/engine/credential.js'
import { registryForLog } from '../src/registry.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'

test('credentials share one verification of the recorded events', async () => {
  const f = await buildEpoch({ members: 20 })
  const native = createNapiCrypto()
  for (const member of f.members) {
    const removal = await createRemove({
      crypto: native,
      did: f.did,
      head: f.head,
      parents: [member.add],
      signer: f.root,
      add: member.add,
    })
    const add = await createAdd({
      crypto: native,
      ...f.root.root,
      did: f.did,
      head: f.head,
      parents: [digestOf(removal.event)],
      member: {
        did: member.did,
        key: encodePublicKey({ publicKey: member.identity.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 2000,
      },
    })
    f.log.events.push(removal, add)
    member.add = digestOf(add.event)
  }
  for (let index = 0; index < 200; index++)
    f.log.events.push(
      await createRevoke({
        crypto: native,
        did: f.did,
        head: f.head,
        parents: [f.head.epoch],
        signer: f.root,
        target: `did:key:cost-${index}`,
      }),
    )
  const registry = await registryForLog({ controller: f.did, log: f.log, crypto: native })
  let verifications = 0
  const crypto = {
    ...native,
    verify: async (item: Parameters<typeof native.verify>[0]) => {
      verifications++
      return native.verify(item)
    },
    verifyBatch: async (items: Parameters<typeof native.verifyBatch>[0]) => {
      verifications += items.length
      return native.verifyBatch(items)
    },
  }
  const controllerHeadCache = createControllerHeadCache()
  for (const member of f.members)
    await verifyLeafCredential({
      credential: makeEngineCredential({
        identity: member.identity,
        controller: {
          id: f.did,
          head: fixtureHead(f.log.chain),
          member: { add: member.add, g: 0 },
          iat: 100,
        },
      }),
      signaturePublicKey: member.identity.writeKey.publicKey,
      deps: {
        crypto,
        controllerHeadCache,
        directGrantsOnly: () => false,
        tokens: fixtureLookup,
        resolveControllerChain: fixtureResolveControllerChain,
        judging: () => ({ registry, stage: 'full', mode: 'retain' }),
      },
    })
  expect(verifications).toBeLessThan(2 * f.log.events.length)
})
