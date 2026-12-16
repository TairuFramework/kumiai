import { ed25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'
import { LRUCache } from '@sozai/cache'
import { fromB64U, fromUTF, toB64U } from '@sozai/codec'

const CHAIN_LABEL = fromUTF('kumiai/hub-chain/v1')
const NODE_LABEL = fromUTF('kumiai/hub-node/v1')
const TOPIC_LABEL = fromUTF('kumiai/hub-topic/v1')
const RENDEZVOUS_LABEL = fromUTF('kumiai/hub-rendezvous/v1')
const CONTROLLER_LABEL = fromUTF('kumiai/hub-controller/v1')
const VALID_HUB_PUBLIC_KEYS = new LRUCache<string, true>({ maxEntries: 1024 })

export type HubKeyPair = {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export type DeriveNodeIDParams = {
  chainID: Uint8Array
  publicKey: Uint8Array
}

export type DeriveBoundTopicIDParams = {
  chainID: Uint8Array
  tag: string
}

export type DeriveControllerKeyPairParams = {
  secret: Uint8Array
  genesisKey: Uint8Array
}

export function assertHubPublicKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new TypeError('Hub public key must be 32 bytes')
  }

  const cacheKey = toB64U(key)
  if (VALID_HUB_PUBLIC_KEYS.has(cacheKey)) return

  try {
    const point = ed25519.Point.fromBytes(key, false)
    if (point.isSmallOrder() || !point.isTorsionFree()) {
      throw new TypeError('Hub public key must have prime order')
    }
  } catch (cause) {
    throw new TypeError('Invalid hub public key', { cause })
  }
  VALID_HUB_PUBLIC_KEYS.set(cacheKey, true)
}

export function hubKeyPairFromSeed(seed: Uint8Array): HubKeyPair {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new TypeError('Hub key seed must be 32 bytes')
  }

  return { publicKey: ed25519.getPublicKey(seed), secretKey: new Uint8Array(seed) }
}

export function deriveChainID(genesisKey: Uint8Array): Uint8Array {
  assertHubPublicKey(genesisKey)

  return sha256(concatBytes([CHAIN_LABEL, genesisKey]))
}

export function deriveNodeID({ chainID, publicKey }: DeriveNodeIDParams): Uint8Array {
  if (!(chainID instanceof Uint8Array) || chainID.length !== 32) {
    throw new TypeError('Chain ID must be 32 bytes')
  }

  assertHubPublicKey(publicKey)

  return sha256(concatBytes([NODE_LABEL, chainID, publicKey]))
}

export function deriveBoundTopicID({ chainID, tag }: DeriveBoundTopicIDParams): string {
  if (!(chainID instanceof Uint8Array) || chainID.length !== 32) {
    throw new TypeError('Chain ID must be 32 bytes')
  }

  if (!/^[A-Za-z0-9_-]{43}$/.test(tag)) {
    throw new TypeError('Topic tag must be a canonical 32-byte base64url string')
  }

  let tagBytes: Uint8Array

  try {
    tagBytes = fromB64U(tag)
  } catch (cause) {
    throw new TypeError('Invalid topic tag', { cause })
  }

  if (tagBytes.length !== 32) {
    throw new TypeError('Topic tag must decode to 32 bytes')
  }

  return toB64U(sha256(concatBytes([TOPIC_LABEL, chainID, tagBytes])))
}

export function deriveRendezvousKeyPair(recoverySecret: Uint8Array): HubKeyPair {
  if (!(recoverySecret instanceof Uint8Array) || recoverySecret.length < 32) {
    throw new TypeError('Recovery secret must be at least 32 bytes')
  }

  const seed = hkdf(sha256, recoverySecret, undefined, RENDEZVOUS_LABEL, 32)
  try {
    return hubKeyPairFromSeed(seed)
  } finally {
    seed.fill(0)
  }
}

export function deriveControllerKeyPair({
  secret,
  genesisKey,
}: DeriveControllerKeyPairParams): HubKeyPair {
  if (!(secret instanceof Uint8Array) || secret.length < 32) {
    throw new TypeError('Controller secret must be at least 32 bytes')
  }

  assertHubPublicKey(genesisKey)

  const seed = hkdf(sha256, secret, genesisKey, CONTROLLER_LABEL, 32)
  try {
    return hubKeyPairFromSeed(seed)
  } finally {
    seed.fill(0)
  }
}
