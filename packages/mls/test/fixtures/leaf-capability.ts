import { audienceConfirmation, type ConfirmationClaim } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  type InceptionEvent,
  type SignedEvent,
} from '@kokuin/controller'
import { compositeSign, deriveCompositeKeyPair } from '@kokuin/crypto'
import {
  type DIDString,
  type FullIdentity,
  type MultiKeyIdentity,
  stringifyToken,
} from '@kokuin/token'
import { fromUTF, toB64U } from '@sozai/codec'
import { b64uFromJSON } from '@sozai/json'
import type { Credential } from 'ts-mls'
import { defaultCredentialTypes } from 'ts-mls'

import { asControllerLog } from '../../src/controller-log.js'
import { rememberToken } from './capability-tokens.js'
import { fixtureHead } from './controller-head.js'
import { createSigningIdentity } from './device.js'

export type LeafCapabilityFixtureOptions = {
  child?: Record<string, unknown>
  parent?: Record<string, unknown>
  wrongSigner?: boolean
  depth?: boolean
}

export type LeafCapabilityFixture = {
  controller: FullIdentity
  trusted: MultiKeyIdentity
  device: MultiKeyIdentity
  parent: string
  credential: (capability?: string, id?: string) => Credential
  childPayload: {
    sub: DIDString
    aud: DIDString
    act: string
    res: string
    cnf: ConfirmationClaim
    iat: number
    nbf: number
    exp: number
    capDigest: string
  }
  rawChild: (claims: string, signingSeed?: Uint8Array<ArrayBuffer>) => string
  inception: SignedEvent<InceptionEvent>
}

export async function leafCapabilityFixture(
  options: LeafCapabilityFixtureOptions = {},
): Promise<LeafCapabilityFixture> {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed: seed, profile: 0 })
  const controller = await createControllerIdentity({
    seed,
    profile: 0,
    log: asControllerLog([inception]),
  })
  const trustedSeed = new Uint8Array(32).fill(61)
  const trusted = await createSigningIdentity({ privateKey: trustedSeed })
  const device = await createSigningIdentity({ privateKey: new Uint8Array(32).fill(41) })
  const parentPayload = {
    sub: controller.id,
    aud: trusted.id,
    act: 'authenticate',
    res: 'kumiai/mls-leaf',
    cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: trusted.writeKey.publicKey }),
    iat: 1000,
    nbf: 1000,
    exp: 10000,
    ...options.parent,
    ...(options.depth ? { capDigest: 'a'.repeat(64) } : {}),
  }
  const parent = stringifyToken(await controller.signToken({ payload: parentPayload }))
  const childPayload = {
    sub: controller.id,
    aud: device.id,
    act: 'authenticate',
    res: 'kumiai/mls-leaf',
    cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: device.writeKey.publicKey }),
    iat: 2000,
    nbf: 2000,
    exp: 3000,
    capDigest: rememberToken(parent),
    ...options.child,
  }
  const signer = options.wrongSigner ? device : trusted
  const token = stringifyToken(
    await signer.signAuthorityToken({ embedLongForm: true, payload: childPayload }),
  )
  const holderGrant = stringifyToken(
    await controller.signToken({
      payload: {
        sub: controller.id,
        aud: device.id,
        act: 'authenticate',
        res: 'kumiai/mls-leaf',
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: device.writeKey.publicKey }),
        iat: childPayload.iat,
        exp: childPayload.exp,
      },
    }),
  )
  const credential = (capability = token, id: string = device.id): Credential => ({
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(
      JSON.stringify({
        id,
        longForm: id === trusted.id ? trusted.longForm : device.longForm,
        controller: {
          id: controller.id,
          head: fixtureHead([inception]),
          capabilityDigest: rememberToken(capability),
          holderGrantDigest: rememberToken(holderGrant),
        },
      }),
    ),
  })
  const rawChild = (claims: string, signingSeed = trustedSeed) => {
    const header = b64uFromJSON({ typ: 'JWT', alg: 'ML-DSA-65-Ed25519', kid: '#key-2' })
    const payload = toB64U(fromUTF(claims.replace(trusted.id, trusted.longForm)))
    const data = `${header}.${payload}`
    const authorityKey =
      signingSeed === trustedSeed
        ? trusted.authorityKey
        : deriveCompositeKeyPair({ seed: signingSeed })
    if (authorityKey == null) throw new Error('Missing trusted authority key')
    return `${data}.${toB64U(compositeSign({ message: fromUTF(data), privateKey: authorityKey.privateKey }))}`
  }
  return { controller, trusted, device, parent, credential, childPayload, rawChild, inception }
}
