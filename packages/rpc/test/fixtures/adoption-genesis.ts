import {
  deriveChainID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { toB64U } from '@sozai/codec'

export function adoptionGenesis(seed = 1): Uint8Array {
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  return encodeSignedHubStatement(
    signHubStatement({
      secretKey: key.secretKey,
      statement: {
        kind: 'genesis',
        chainID: deriveChainID(key.publicKey),
        rootEpoch: 0,
        rootKey: hubKeyPairFromSeed(new Uint8Array(32).fill(2)).publicKey,
        rendezvousKey: hubKeyPairFromSeed(new Uint8Array(32).fill(3)).publicKey,
        initialControllerKey: hubKeyPairFromSeed(new Uint8Array(32).fill(5)).publicKey,
        commitTag: toB64U(new Uint8Array(32).fill(8)),
        rendezvousTag: toB64U(new Uint8Array(32).fill(9)),
      },
    }),
  )
}
