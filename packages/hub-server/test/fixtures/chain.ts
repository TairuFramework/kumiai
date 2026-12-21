import type { HubKeyPair, HubStatement } from '@kumiai/hub-chain'
import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { toB64U } from '@sozai/codec'

export const DID = 'did:key:publisher'
export const WITNESS = 'did:key:witness'
export const SERVER = 'did:key:hub'
export const NOW = 1_800_000_000
export const key = (seed: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
export const genesisKey = key(1)
export const root = key(2)
export const child = key(3)
export const controller = key(4)
export const nextController = key(5)
export const rendezvous = key(6)
export const delegate = key(7)
export const chainBytes = deriveChainID(genesisKey.publicKey)
export const chainID = toB64U(chainBytes)
export const rootBytes = deriveNodeID({ chainID: chainBytes, publicKey: root.publicKey })
export const rootID = toB64U(rootBytes)
export const childID = toB64U(deriveNodeID({ chainID: chainBytes, publicKey: child.publicKey }))
export const commitTag = toB64U(key(8).publicKey)
export const rendezvousTag = toB64U(key(9).publicKey)
export const memberTag = toB64U(key(10).publicKey)
export const commitTopic = deriveBoundTopicID({ chainID: chainBytes, tag: commitTag })
export const rendezvousTopic = deriveBoundTopicID({ chainID: chainBytes, tag: rendezvousTag })
export const memberTopic = deriveBoundTopicID({ chainID: chainBytes, tag: memberTag })

export function signed(statement: HubStatement, signer: HubKeyPair): Uint8Array {
  return encodeSignedHubStatement(signHubStatement({ statement, secretKey: signer.secretKey }))
}

export function genesis(overrides: Partial<Extract<HubStatement, { kind: 'genesis' }>> = {}) {
  return signed(
    {
      kind: 'genesis',
      chainID: chainBytes,
      rootEpoch: 7,
      rootKey: root.publicKey,
      rendezvousKey: rendezvous.publicKey,
      initialControllerKey: controller.publicKey,
      commitTag,
      rendezvousTag,
      ...overrides,
    },
    genesisKey,
  )
}

export function proof(
  overrides: Partial<Extract<HubStatement, { kind: 'proof' }>> = {},
  signer = root,
) {
  return signed(
    {
      kind: 'proof',
      audience: SERVER,
      requesterDID: DID,
      chainID: chainBytes,
      node: rootBytes,
      issuedAt: NOW,
      ...overrides,
    },
    signer,
  )
}

export function rotation(
  overrides: Partial<Extract<HubStatement, { kind: 'rotation' }>> = {},
  signer = root,
) {
  return signed(
    {
      kind: 'rotation',
      chainID: chainBytes,
      parent: rootBytes,
      epoch: 8,
      childKey: child.publicKey,
      committerDID: DID,
      commitTopic,
      expectedHead: null,
      publishID: 'rotation-1',
      handover: null,
      ...overrides,
    },
    signer,
  )
}
