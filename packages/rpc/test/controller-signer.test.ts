import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { testControllerSignerConformance } from '@kumiai/rpc-conformance'
import { ed25519 } from '@noble/curves/ed25519.js'
import { toB64U } from '@sozai/codec'

import type { ControllerSigner } from '../src/index.js'

function signerFixture() {
  const secrets = new Map<string, Uint8Array>()
  const controllers = new Map<string, Uint8Array>()
  const open = (): ControllerSigner => ({
    async controllerKey({ genesisKey }) {
      if (genesisKey.alg !== 'Ed25519') throw new Error('unsupported algorithm')
      const id = toB64U(genesisKey.bytes)
      let publicKey = controllers.get(id)
      if (publicKey == null) {
        const key = hubKeyPairFromSeed(crypto.getRandomValues(new Uint8Array(32)))
        secrets.set(toB64U(key.publicKey), key.secretKey.slice())
        controllers.set(id, key.publicKey.slice())
        publicKey = key.publicKey
      }
      return { alg: 'Ed25519', bytes: publicKey.slice() }
    },
    async signController({ genesisKey, controllerKey, statement }) {
      if (genesisKey.alg !== 'Ed25519' || controllerKey.alg !== 'Ed25519')
        throw new Error('unsupported algorithm')
      const secret = secrets.get(toB64U(controllerKey.bytes))
      return secret == null ? null : { alg: 'Ed25519', bytes: ed25519.sign(statement, secret) }
    },
  })
  return { signer: open(), restart: open }
}

testControllerSignerConformance({ label: 'durable host signer', createSigner: signerFixture })
