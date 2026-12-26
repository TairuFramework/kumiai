import { nobleCrypto } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'
import {
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeHubStatement,
  type HubKeyPair,
  type HubStatement,
  type SignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  decodeHubControllerChain,
  deriveHubEpochKey,
  type GroupHandle,
  HUB_CONTROLLER_EXTENSION_TYPE,
  type RecoveryDelegation,
  readHubAnchorKeys,
  signHubDelegation,
} from '@kumiai/mls'
import type {
  GroupCryptoSignHubDelegationParams,
  GroupCryptoSignHubProofParams,
  HubEpochKey,
  HubEpochSignature,
  PendingCommit,
  PendingRecoveryDelegation,
  RotationTranscript,
  SignedRotation,
} from '@kumiai/rpc'
import { concatBytes, equalBytes } from '@sozai/bytes'
import { LRUCache } from '@sozai/cache'
import { toB64U } from '@sozai/codec'

const SIGNED_HUB_PROOFS = new LRUCache<string, SignedHubStatement>({ maxEntries: 256 })

async function signHubProofStatement(params: {
  handle: GroupHandle
  statement: HubStatement
  secretKey: Uint8Array
}): Promise<SignedHubStatement> {
  const crypto = params.handle.crypto ?? nobleCrypto
  const input = concatBytes([params.secretKey, encodeHubStatement(params.statement)])
  const id = toB64U(await crypto.blake3({ input, dkLen: 32 }))
  input.fill(0)
  let signed = SIGNED_HUB_PROOFS.get(id)
  if (signed == null) {
    signed = signHubStatement({ statement: params.statement, secretKey: params.secretKey })
    SIGNED_HUB_PROOFS.set(id, signed)
  }
  return { statement: signed.statement.slice(), signature: signed.signature.slice() }
}

export async function readHubEpochKey(handle: GroupHandle): Promise<HubEpochKey> {
  const key = await deriveHubEpochKey({ handle })
  try {
    return { epoch: key.epoch, publicKey: key.publicKey }
  } finally {
    key.secretKey.fill(0)
  }
}

function assertSigningChain(handle: GroupHandle, chainID: Uint8Array): void {
  const anchor = readHubAnchorKeys(handle.anchor)
  if (anchor == null) throw new Error('Hub signing requires a hub anchor')
  if (!equalBytes(chainID, deriveChainID(anchor.genesisKey))) {
    throw new Error('Hub signing chain does not match the anchor')
  }
}

export type SignHubProofForHandleParams = GroupCryptoSignHubProofParams & { handle: GroupHandle }

export async function signHubProofForHandle({
  handle,
  audience,
  requesterDID,
  chainID,
  issuedAt,
}: SignHubProofForHandleParams): Promise<HubEpochSignature> {
  assertSigningChain(handle, chainID)
  const key = await deriveHubEpochKey({ handle })
  try {
    const node = deriveNodeID({ chainID, publicKey: key.publicKey })
    const signed = await signHubProofStatement({
      handle,
      secretKey: key.secretKey,
      statement: {
        kind: 'proof',
        audience,
        requesterDID: normalizeDID(requesterDID),
        chainID,
        node,
        issuedAt,
      },
    })
    return { epoch: key.epoch, node, signed }
  } finally {
    key.secretKey.fill(0)
  }
}

export type SignHubDelegationForHandleParams = GroupCryptoSignHubDelegationParams & {
  handle: GroupHandle
}

export async function signHubDelegationForHandle({
  handle,
  chainID,
  delegateKey,
  requesterDID,
  notAfter,
  nonce,
}: SignHubDelegationForHandleParams): Promise<HubEpochSignature> {
  const { epoch, parent, signed } = await signHubDelegation({
    handle,
    chainID,
    delegateKey,
    requesterDID,
    notAfter,
    nonce,
  })
  return { epoch, node: parent, signed }
}

function readControllerChain(handle: Pick<GroupHandle, 'extensions'>) {
  const extension = handle.extensions().find(({ type }) => type === HUB_CONTROLLER_EXTENSION_TYPE)
  return extension == null ? [] : decodeHubControllerChain(extension.data)
}

type RotationHandover = { statement: SignedHubStatement; digest: Uint8Array }

export function rotationHandover(
  parent: Pick<GroupHandle, 'extensions'>,
  child: Pick<GroupHandle, 'extensions'>,
): RotationHandover | null {
  const before = readControllerChain(parent)
  const after = readControllerChain(child)
  if (
    (after.length !== before.length && after.length !== before.length + 1) ||
    before.some((entry, index) => {
      const next = after[index]
      if (next == null) return true
      const digest = digestSignedHubStatement(entry)
      const nextDigest = digestSignedHubStatement(next)
      return !equalBytes(digest, nextDigest)
    })
  ) {
    throw new Error('signRotation: invalid hub controller chain transition')
  }
  const gained = after[before.length]
  return gained == null ? null : { statement: gained, digest: digestSignedHubStatement(gained) }
}

export type CreateRotationSignerParams = { parent: GroupHandle; child: GroupHandle }

export type RotationSigner = {
  signRotation(transcript: RotationTranscript): Promise<SignedRotation>
  close(): void
}

export function createRotationSigner({
  parent,
  child,
}: CreateRotationSignerParams): RotationSigner {
  let closed = false
  return {
    async signRotation(transcript) {
      if (closed) throw new Error('signRotation: the commit was discarded or accepted')
      assertSigningChain(parent, transcript.chainID)
      assertSigningChain(child, transcript.chainID)
      const parentKey = await deriveHubEpochKey({ handle: parent })
      try {
        const childKey = await deriveHubEpochKey({ handle: child })
        try {
          if (closed) throw new Error('signRotation: the commit was discarded or accepted')
          if (childKey.epoch !== parentKey.epoch + 1) {
            throw new Error('signRotation: child epoch must follow parent epoch')
          }
          const parentNode = deriveNodeID({
            chainID: transcript.chainID,
            publicKey: parentKey.publicKey,
          })
          const childNode = deriveNodeID({
            chainID: transcript.chainID,
            publicKey: childKey.publicKey,
          })
          const handover = rotationHandover(parent, child)
          const signed = signHubStatement({
            secretKey: parentKey.secretKey,
            statement: {
              kind: 'rotation',
              chainID: transcript.chainID,
              parent: parentNode,
              epoch: childKey.epoch,
              childKey: childKey.publicKey,
              committerDID: normalizeDID(transcript.committerDID),
              commitTopic: transcript.commitTopic,
              expectedHead: transcript.expectedHead,
              publishID: transcript.publishID,
              handover: handover?.digest ?? null,
            },
          })
          return {
            handover: handover?.statement ?? null,
            epoch: childKey.epoch,
            parent: parentNode,
            child: childNode,
            childKey: childKey.publicKey,
            signed,
          }
        } finally {
          childKey.secretKey.fill(0)
        }
      } finally {
        parentKey.secretKey.fill(0)
      }
    },
    close() {
      closed = true
    },
  }
}

export type WithRotationSignerParams = {
  parent: GroupHandle
  child: GroupHandle
  pending: Omit<PendingCommit, 'signRotation' | 'onDiscarded' | 'hubWitness'> & {
    onDiscarded?: () => void
  }
}

export function withRotationSigner({
  parent,
  child,
  pending,
}: WithRotationSignerParams): PendingCommit {
  const signer = createRotationSigner({ parent, child })
  const self = normalizeDID(parent.credential.id)
  const parentDIDs = new Set(parent.listMembers().map(({ id }) => normalizeDID(id)))
  const childDIDs = new Set(child.listMembers().map(({ id }) => normalizeDID(id)))
  const hubWitness =
    readHubAnchorKeys(parent.anchor) == null
      ? null
      : { needsController: ![...childDIDs].some((did) => did !== self && parentDIDs.has(did)) }
  return {
    ...pending,
    hubWitness,
    signRotation: signer.signRotation,
    onDiscarded: () => {
      signer.close()
      pending.onDiscarded?.()
    },
    onAccepted: async () => {
      signer.close()
      await pending.onAccepted()
    },
  }
}

export type CreateDelegatedRotationSignerParams = {
  child: GroupHandle
  delegation: RecoveryDelegation | null
  key: HubKeyPair | null
}

type DelegationData = Pick<
  PendingRecoveryDelegation,
  'chainID' | 'parent' | 'delegation' | 'notAfter'
>

function copyDelegation({ chainID, parent, delegation, notAfter }: DelegationData): DelegationData {
  return {
    chainID: chainID.slice(),
    parent: parent.slice(),
    delegation: delegation.slice(),
    notAfter,
  }
}

export async function createDelegatedRotationSigner({
  child,
  delegation,
  key,
}: CreateDelegatedRotationSignerParams): Promise<
  RotationSigner & { delegated: PendingRecoveryDelegation | null }
> {
  let closed = false
  let claimed = false
  const close = () => {
    if (closed) return
    closed = true
    key?.secretKey.fill(0)
  }
  const held = delegation == null ? null : copyDelegation(delegation)
  const committerDID = normalizeDID(child.credential.id)
  const childKey = held == null ? null : await readHubEpochKey(child)
  const delegated =
    held == null || childKey == null
      ? null
      : {
          ...held,
          child: deriveNodeID({ chainID: held.chainID, publicKey: childKey.publicKey }),
          childKey: childKey.publicKey,
        }
  return {
    delegated:
      delegated == null
        ? null
        : {
            ...copyDelegation(delegated),
            child: delegated.child.slice(),
            childKey: delegated.childKey.slice(),
          },
    close,
    async signRotation(transcript) {
      if (closed || claimed) throw new Error('signRotation: recovery signer is closed')
      claimed = true
      try {
        const signingTranscript = { ...transcript, chainID: transcript.chainID.slice() }
        if (delegated == null || key == null || childKey == null)
          throw new Error('signRotation: missing recovery delegation')
        if (!equalBytes(signingTranscript.chainID, delegated.chainID))
          throw new Error('signRotation: delegation chain mismatch')
        if (normalizeDID(signingTranscript.committerDID) !== committerDID)
          throw new Error('signRotation: candidate DID mismatch')
        await Promise.resolve()
        if (closed) throw new Error('signRotation: recovery signer is closed')
        const signed = signHubStatement({
          secretKey: key.secretKey,
          statement: {
            kind: 'rotation',
            chainID: delegated.chainID,
            parent: delegated.parent,
            epoch: childKey.epoch,
            childKey: childKey.publicKey,
            committerDID,
            commitTopic: signingTranscript.commitTopic,
            expectedHead: signingTranscript.expectedHead,
            publishID: signingTranscript.publishID,
            handover: null,
          },
        })
        return {
          epoch: childKey.epoch,
          parent: delegated.parent.slice(),
          child: delegated.child.slice(),
          childKey: childKey.publicKey.slice(),
          signed,
          handover: null,
        }
      } finally {
        close()
      }
    },
  }
}
