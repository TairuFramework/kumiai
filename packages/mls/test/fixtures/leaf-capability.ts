import { audienceConfirmation, type ConfirmationClaim } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  type InceptionEvent,
  type SignedEvent,
} from '@kokuin/controller'
import {
  createSigningIdentity,
  type DIDString,
  type FullIdentity,
  type SigningIdentity,
  stringifyToken,
} from '@kokuin/token'
import { ed25519 } from '@noble/curves/ed25519.js'
import { fromUTF, toB64U } from '@sozai/codec'
import { b64uFromJSON } from '@sozai/json'
import type { Credential } from 'ts-mls'
import { defaultCredentialTypes } from 'ts-mls'

import { asControllerLog } from '../../src/controller-log.js'
import { rememberToken } from './capability-tokens.js'
import { fixtureHead } from './controller-head.js'

export type LeafCapabilityFixtureOptions = {
  child?: Record<string, unknown>
  parent?: Record<string, unknown>
  wrongSigner?: boolean
  depth?: boolean
}

export type LeafCapabilityFixture = {
  controller: FullIdentity
  trusted: SigningIdentity
  device: SigningIdentity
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
  const trusted = createSigningIdentity({ privateKey: trustedSeed })
  const device = createSigningIdentity({ privateKey: new Uint8Array(32).fill(41) })
  const parentPayload = {
    sub: controller.id,
    aud: trusted.id,
    act: 'authenticate',
    res: 'kumiai/mls-leaf',
    cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: trusted.publicKey }),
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
    cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: device.publicKey }),
    iat: 2000,
    nbf: 2000,
    exp: 3000,
    capDigest: rememberToken(parent),
    ...options.child,
  }
  const signer = options.wrongSigner ? device : trusted
  const token = stringifyToken(await signer.signToken({ payload: childPayload }))
  const holderGrant = stringifyToken(
    await controller.signToken({
      payload: {
        sub: controller.id,
        aud: device.id,
        act: 'authenticate',
        res: 'kumiai/mls-leaf',
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: device.publicKey }),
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
    const header = b64uFromJSON({ typ: 'JWT', alg: 'EdDSA' })
    const payload = toB64U(fromUTF(claims))
    const data = `${header}.${payload}`
    return `${data}.${toB64U(ed25519.sign(fromUTF(data), signingSeed))}`
  }
  return { controller, trusted, device, parent, credential, childPayload, rawChild, inception }
}
