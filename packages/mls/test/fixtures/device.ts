import { deriveCompositeKeyPair } from '@kokuin/crypto'
import {
  type CryptoOptions,
  createIdentity as createKokuinIdentity,
  createMultiKeyIdentity,
  type MultiKeyIdentity,
} from '@kokuin/token'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, randomBytes } from '@noble/hashes/utils.js'

const identities = new Map<string, MultiKeyIdentity>()

export function remember(identity: MultiKeyIdentity): MultiKeyIdentity {
  identities.set(identity.id, identity)
  return identity
}

export async function createSigningIdentity(
  params: { privateKey: Uint8Array } & CryptoOptions,
): Promise<MultiKeyIdentity> {
  return remember(
    await createMultiKeyIdentity({
      writeSeed: params.privateKey,
      authoritySeed: sha256(concatBytes(params.privateKey, new Uint8Array([1]))),
      agreementSeed: sha256(concatBytes(params.privateKey, new Uint8Array([2]))),
      crypto: params.crypto,
    }),
  )
}

export const createFullIdentity = createSigningIdentity

export async function randomIdentity(options: CryptoOptions = {}): Promise<MultiKeyIdentity> {
  return remember(
    await createMultiKeyIdentity({
      writeSeed: randomBytes(32),
      authoritySeed: randomBytes(32),
      agreementSeed: randomBytes(32),
      ...options,
    }),
  )
}

export async function createFixtureIdentity(
  input: {
    writeSeed?: Uint8Array
    agreementKey?: Uint8Array
    authorityKey?: Uint8Array
  } & CryptoOptions = {},
): Promise<MultiKeyIdentity> {
  const seed = input.writeSeed ?? randomBytes(32)
  return remember(
    await createKokuinIdentity({
      crypto: input.crypto,
      didMethod: 'peer:4',
      keys: [
        { purpose: 'write', alg: 'EdDSA', privateKey: seed },
        {
          purpose: 'kem',
          alg: 'X-Wing',
          privateKey: input.agreementKey ?? sha256(concatBytes(seed, new Uint8Array([2]))),
        },
        {
          purpose: 'authority',
          alg: 'ML-DSA-65-Ed25519',
          privateKey:
            input.authorityKey ??
            deriveCompositeKeyPair({
              seed: sha256(concatBytes(seed, new Uint8Array([1]))),
            }).privateKey,
        },
      ],
    }),
  )
}

export function identityForGroup(group: { credential: { id: string } }): MultiKeyIdentity {
  const identity = identities.get(group.credential.id)
  if (identity == null) throw new Error(`Missing fixture identity for ${group.credential.id}`)
  return identity
}
