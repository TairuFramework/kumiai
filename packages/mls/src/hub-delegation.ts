import { normalizeDID } from '@kokuin/token'
import {
  deriveChainID,
  deriveNodeID,
  type SignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { equalBytes } from '@sozai/bytes'

import { readHubAnchorKeys } from './anchor.js'
import type { GroupHandle } from './group.js'
import { deriveHubEpochKey } from './hub-epoch-key.js'

export type SignHubDelegationParams = {
  handle: GroupHandle
  chainID: Uint8Array
  delegateKey: Uint8Array
  requesterDID: string
  notAfter: number
  nonce: Uint8Array
}

export type HubDelegation = {
  epoch: number
  parent: Uint8Array
  parentKey: Uint8Array
  signed: SignedHubStatement
}

export async function signHubDelegation({
  handle,
  chainID,
  delegateKey,
  requesterDID,
  notAfter,
  nonce,
}: SignHubDelegationParams): Promise<HubDelegation> {
  const anchor = readHubAnchorKeys(handle.anchor)
  if (anchor == null) throw new Error('Hub signing requires a hub anchor')
  if (!equalBytes(chainID, deriveChainID(anchor.genesisKey)))
    throw new Error('Hub signing chain does not match the anchor')
  const key = await deriveHubEpochKey({ handle })
  try {
    const parent = deriveNodeID({ chainID, publicKey: key.publicKey })
    const signed = signHubStatement({
      secretKey: key.secretKey,
      statement: {
        kind: 'delegation',
        chainID,
        parent,
        delegateKey,
        requesterDID: normalizeDID(requesterDID),
        notAfter,
        nonce,
      },
    })
    return { epoch: key.epoch, parent, parentKey: key.publicKey, signed }
  } finally {
    key.secretKey.fill(0)
  }
}
