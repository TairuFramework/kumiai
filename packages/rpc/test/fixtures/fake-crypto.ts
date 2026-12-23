import {
  assertHubPublicKey,
  deriveChainID,
  deriveNodeID,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { equalBytes } from '@sozai/bytes'
import { fromUTF, toUTF } from '@sozai/codec'

import type { PendingCommit, RotationTranscript, SignedRotation } from '../../src/commit.js'
import {
  AppFrameStorageError,
  FrameEpochError,
  type GroupCrypto,
  type HubAnchorKeys,
  type PendingAppFrame,
  type PendingAppFrames,
  sortPendingAppFrames,
} from '../../src/crypto.js'
import { decodeMemoryCommit } from './memory-group-mls.js'

export type FakeCryptoOptions = {
  hubEpochSeed?: (epoch: number) => Uint8Array
  hubAnchor?: HubAnchorKeys | null
  epoch?: number
  secret?: Uint8Array
  key?: number
  localDID?: string
  state?: Uint8Array
  pending?: {
    persistOpened(state: Uint8Array, record: PendingAppFrame): Promise<void>
    list(): Promise<Array<PendingAppFrame>>
    complete(id: string): Promise<void>
  }
}

export type FakeCryptoSignRotationParams = {
  childEpoch: number
  transcript: RotationTranscript
}

export type FakeCrypto = GroupCrypto & {
  signRotation: (params: FakeCryptoSignRotationParams) => SignedRotation
  setEpoch: (n: number) => void
  saveState: () => Uint8Array
  forceUnnamedSender: () => () => void
}

export const FAKE_BASE_SECRET = new Uint8Array(32).fill(0xab)

const GENERATION_BYTES = 4
const FRAMED_HEADER_BYTES = GENERATION_BYTES + 2
const AAD_LEN_BYTES = 4
const TAG_BYTES = 8
const ENTRY_TAG_BYTES = 16

type FrameTagParams = {
  epoch: number
  body: Uint8Array
  key: number
  secret: Uint8Array
}

function frameTag({ epoch, body, key, secret }: FrameTagParams): Uint8Array {
  const material = new Uint8Array(secret.length + 1 + 2 + body.length)
  material.set(secret, 0)
  material[secret.length] = key & 0xff
  new DataView(material.buffer).setUint16(secret.length + 1, epoch, true)
  material.set(body, secret.length + 1 + 2)
  return sha256(material).subarray(0, TAG_BYTES)
}

const FAKE_ENTRY_LABEL = 'kumiai/fake-entries/v1'

export type FakeEpochSecretParams = {
  epoch: number
  label: string
  length?: number
  base?: Uint8Array
}

export function fakeEpochSecret({
  epoch,
  label,
  length = FAKE_BASE_SECRET.length,
  base = FAKE_BASE_SECRET,
}: FakeEpochSecretParams): Uint8Array {
  const epochKey = hmac(sha256, base, fromUTF(`epoch:${epoch}`))
  const out = new Uint8Array(length)
  for (let offset = 0, block = 0; offset < length; offset += 32, block++) {
    out.set(
      hmac(sha256, epochKey, fromUTF(`${label}:${length}:${block}`)).subarray(0, length - offset),
      offset,
    )
  }
  return out
}

const HUB_EPOCH_KEY_LABEL = 'kumiai/hub-epoch-key/v1'

function assertFakeSigningChain(
  anchor: HubAnchorKeys | null | undefined,
  chainID: Uint8Array,
): void {
  if (anchor == null) throw new Error('Hub signing requires a hub anchor')
  if (!equalBytes(chainID, deriveChainID(anchor.genesisKey)))
    throw new Error('Hub signing chain does not match the anchor')
}

export type SignFakeRotationParams = {
  hubAnchor?: HubAnchorKeys | null
  epoch: number
  childEpoch: number
  transcript: RotationTranscript
  base?: Uint8Array
}

export function signFakeRotation({
  hubAnchor,
  epoch,
  childEpoch,
  transcript,
  base,
}: SignFakeRotationParams): SignedRotation {
  assertFakeSigningChain(hubAnchor, transcript.chainID)
  if (childEpoch !== epoch + 1)
    throw new Error('signRotation: child epoch must follow parent epoch')
  const parentKey = hubKeyPairFromSeed(
    fakeEpochSecret({ epoch, label: HUB_EPOCH_KEY_LABEL, length: 32, base }),
  )
  const childKey = hubKeyPairFromSeed(
    fakeEpochSecret({ epoch: epoch + 1, label: HUB_EPOCH_KEY_LABEL, length: 32, base }),
  )
  try {
    const parent = deriveNodeID({ chainID: transcript.chainID, publicKey: parentKey.publicKey })
    const child = deriveNodeID({ chainID: transcript.chainID, publicKey: childKey.publicKey })
    const signed = signHubStatement({
      secretKey: parentKey.secretKey,
      statement: {
        kind: 'rotation',
        chainID: transcript.chainID,
        parent,
        epoch: epoch + 1,
        childKey: childKey.publicKey,
        committerDID: transcript.committerDID,
        commitTopic: transcript.commitTopic,
        expectedHead: transcript.expectedHead,
        publishID: transcript.publishID,
        handover: null,
      },
    })
    return { epoch: epoch + 1, parent, child, childKey: childKey.publicKey, signed, handover: null }
  } finally {
    parentKey.secretKey.fill(0)
    childKey.secretKey.fill(0)
  }
}

export function createFakeCrypto(
  options: FakeCryptoOptions & { pending: NonNullable<FakeCryptoOptions['pending']> },
): FakeCrypto & { pending: PendingAppFrames }
export function createFakeCrypto(options?: FakeCryptoOptions): FakeCrypto
export function createFakeCrypto(options: FakeCryptoOptions = {}): FakeCrypto {
  if (options.hubAnchor != null) {
    assertHubPublicKey(options.hubAnchor.genesisKey)
    if (options.hubAnchor.initialControllerKey != null)
      assertHubPublicKey(options.hubAnchor.initialControllerKey)
  }
  const hubAnchor =
    options.hubAnchor == null
      ? null
      : {
          genesisKey: new Uint8Array(options.hubAnchor.genesisKey),
          initialControllerKey:
            options.hubAnchor.initialControllerKey == null
              ? null
              : new Uint8Array(options.hubAnchor.initialControllerKey),
        }
  const restored =
    options.state == null || options.state.length === 0
      ? null
      : (JSON.parse(toUTF(options.state)) as {
          epoch: number
          generation: number
          spent: Array<string>
        })
  let epoch = restored?.epoch ?? options.epoch ?? 1
  const secret = options.secret ?? FAKE_BASE_SECRET
  const key = options.key ?? 0x5a
  const localDID = options.localDID ?? ''

  const xor = (bytes: Uint8Array, at: number): Uint8Array => {
    const epochKey = (key ^ at) & 0xff
    const out = new Uint8Array(bytes.length)
    for (let i = 0; i < bytes.length; i++) out[i] = (bytes[i] ?? 0) ^ epochKey
    return out
  }

  let generation = restored?.generation ?? 0
  const spent = new Set<string>(restored?.spent ?? [])
  let unnamedSender = false
  const saveState = (extraSpent?: string): Uint8Array =>
    fromUTF(
      JSON.stringify({
        epoch,
        generation,
        spent: extraSpent == null ? [...spent] : [...spent, extraSpent],
      }),
    )

  const wrap: GroupCrypto['wrap'] = ({ bytes, ...opts }) => {
    const did = fromUTF(localDID)
    const aad = opts?.aad ?? new Uint8Array()
    const framed = new Uint8Array(
      FRAMED_HEADER_BYTES + AAD_LEN_BYTES + did.length + aad.length + bytes.length,
    )
    const framedView = new DataView(framed.buffer)
    framedView.setUint32(0, generation++, true)
    framedView.setUint16(GENERATION_BYTES, did.length, true)
    framedView.setUint32(FRAMED_HEADER_BYTES, aad.length, true)
    let at = FRAMED_HEADER_BYTES + AAD_LEN_BYTES
    framed.set(did, at)
    at += did.length
    framed.set(aad, at)
    at += aad.length
    framed.set(bytes, at)
    const tagged = new Uint8Array(framed.length + TAG_BYTES)
    tagged.set(framed, 0)
    tagged.set(frameTag({ epoch, body: framed, key, secret }), framed.length)
    const sealed = new Uint8Array(2 + tagged.length)
    new DataView(sealed.buffer).setUint16(0, epoch, true)
    sealed.set(xor(tagged, epoch), 2)
    return sealed
  }

  const frameEpoch: GroupCrypto['frameEpoch'] = (bytes) => {
    const commit = decodeMemoryCommit(bytes)
    if (commit != null) return commit.epoch
    if (bytes.length < 2 + FRAMED_HEADER_BYTES + AAD_LEN_BYTES + TAG_BYTES) return null
    const sealedAt = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(
      0,
      true,
    )
    const framed = xor(bytes.subarray(2), sealedAt)
    const didLen = new DataView(framed.buffer).getUint16(GENERATION_BYTES, true)
    const aadLen = new DataView(framed.buffer).getUint32(FRAMED_HEADER_BYTES, true)
    return FRAMED_HEADER_BYTES + AAD_LEN_BYTES + didLen + aadLen + TAG_BYTES <= framed.length
      ? sealedAt
      : null
  }

  const frameAAD: GroupCrypto['frameAAD'] = (bytes) => {
    if (frameEpoch(bytes) == null || decodeMemoryCommit(bytes) != null) return null
    const sealedAt = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(
      0,
      true,
    )
    const framed = xor(bytes.subarray(2), sealedAt)
    const view = new DataView(framed.buffer, framed.byteOffset, framed.byteLength)
    const didLen = view.getUint16(GENERATION_BYTES, true)
    const aadLen = view.getUint32(FRAMED_HEADER_BYTES, true)
    const start = FRAMED_HEADER_BYTES + AAD_LEN_BYTES + didLen
    return framed.slice(start, start + aadLen)
  }

  type OpenParams = {
    bytes: Uint8Array
    opts: { expectedAAD?: Uint8Array } | undefined
    consume: boolean
  }

  const open = ({ bytes, opts, consume }: OpenParams) => {
    if (bytes.length < 2 + FRAMED_HEADER_BYTES + AAD_LEN_BYTES + TAG_BYTES) {
      throw new Error('cannot open: not sealed bytes')
    }
    const sealedAt = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(
      0,
      true,
    )
    const framed = xor(bytes.subarray(2), sealedAt)
    const framedView = new DataView(framed.buffer, framed.byteOffset, framed.byteLength)
    const sealedGeneration = framedView.getUint32(0, true)
    const didLen = framedView.getUint16(GENERATION_BYTES, true)
    const aadLen = framedView.getUint32(FRAMED_HEADER_BYTES, true)
    const headerEnd = FRAMED_HEADER_BYTES + AAD_LEN_BYTES
    if (headerEnd + didLen + aadLen + TAG_BYTES > framed.length) {
      throw new Error('cannot open: not a well-formed sealed frame')
    }
    if (sealedAt !== epoch) {
      throw new FrameEpochError({ frameEpoch: sealedAt, handleEpoch: epoch })
    }
    const body = framed.subarray(0, framed.length - TAG_BYTES)
    const tag = framed.subarray(framed.length - TAG_BYTES)
    if (!equalBytes(tag, frameTag({ epoch: sealedAt, body, key, secret }))) {
      throw new Error('cannot open: frame authentication tag does not match')
    }
    const senderDID = toUTF(framed.subarray(headerEnd, headerEnd + didLen))
    if (unnamedSender) throw new Error('cannot open: unnamed sender')
    const aad = framed.subarray(headerEnd + didLen, headerEnd + didLen + aadLen)
    if (opts?.expectedAAD != null && !equalBytes(aad, opts.expectedAAD)) {
      throw new Error('cannot open: frame authenticated data does not match expected AAD')
    }
    const spentKey = `${sealedAt}:${senderDID}:${sealedGeneration}`
    if (spent.has(spentKey)) {
      throw new Error(
        `cannot open: the message key for generation ${sealedGeneration} from ${senderDID} at epoch ${sealedAt} is spent`,
      )
    }
    if (consume) spent.add(spentKey)
    const payload = framed.subarray(headerEnd + didLen + aadLen, framed.length - TAG_BYTES)
    return { payload, senderDID, spentKey }
  }
  const unwrap: GroupCrypto['unwrap'] = ({ bytes, ...opts }) => {
    if (opts?.frame == null) {
      const { payload, senderDID } = open({ bytes, opts, consume: true })
      return { payload, senderDID, epoch }
    }
    const pending = options.pending
    if (pending == null) throw new Error('unwrap: pending store required for durable open')
    const openedAt = epoch
    const { payload, senderDID, spentKey } = open({ bytes, opts, consume: false })
    const record = { frame: opts.frame, payload, senderDID }
    return (async () => {
      try {
        await pending.persistOpened(saveState(spentKey), record)
      } catch (error) {
        throw new AppFrameStorageError('failed to persist opened app frame', { cause: error })
      }
      spent.add(spentKey)
      return { payload, senderDID, epoch: openedAt }
    })()
  }
  const pending = options.pending

  const entryKey = (at: number): Uint8Array =>
    fakeEpochSecret({ epoch: at, label: FAKE_ENTRY_LABEL, length: secret.length, base: secret })

  const entryStream = (bytes: Uint8Array, key: Uint8Array): Uint8Array => {
    const out = new Uint8Array(bytes.length)
    for (let i = 0; i < bytes.length; i++)
      out[i] = (bytes[i] ?? 0) ^ (key[i % key.length] as number)
    return out
  }

  const entryTag = (ciphertext: Uint8Array, key: Uint8Array): Uint8Array =>
    hmac(sha256, key, ciphertext).subarray(0, ENTRY_TAG_BYTES)

  const sealEntries: GroupCrypto['sealEntries'] = (bytes) => {
    const key = entryKey(epoch)
    const ciphertext = entryStream(bytes, key)
    const sealed = new Uint8Array(ENTRY_TAG_BYTES + ciphertext.length)
    sealed.set(entryTag(ciphertext, key), 0)
    sealed.set(ciphertext, ENTRY_TAG_BYTES)
    return { sealed, epoch }
  }

  const openEntries: GroupCrypto['openEntries'] = (sealed) => {
    if (sealed.length < ENTRY_TAG_BYTES) throw new Error('cannot open: not a sealed entry blob')
    const key = entryKey(epoch)
    const ciphertext = sealed.subarray(ENTRY_TAG_BYTES)
    const expected = entryTag(ciphertext, key)
    if (!equalBytes(sealed.subarray(0, ENTRY_TAG_BYTES), expected)) {
      throw new Error(`cannot open entry blob: wrong epoch or tampered (at epoch ${epoch})`)
    }
    return entryStream(ciphertext, key)
  }

  return {
    epoch: () => epoch,
    signRotation: ({ childEpoch, transcript }) =>
      signFakeRotation({ epoch, childEpoch, hubAnchor, transcript, base: secret }),
    hubAnchor: async () => structuredClone(hubAnchor),
    hubEpochKey: async () => {
      const key = hubKeyPairFromSeed(
        options.hubEpochSeed?.(epoch) ??
          fakeEpochSecret({ epoch, label: HUB_EPOCH_KEY_LABEL, length: 32, base: secret }),
      )
      try {
        return { epoch, publicKey: key.publicKey }
      } finally {
        key.secretKey.fill(0)
      }
    },
    signHubProof: async ({ audience, requesterDID, chainID, issuedAt }) => {
      assertFakeSigningChain(hubAnchor, chainID)
      const key = hubKeyPairFromSeed(
        options.hubEpochSeed?.(epoch) ??
          fakeEpochSecret({ epoch, label: HUB_EPOCH_KEY_LABEL, length: 32, base: secret }),
      )
      try {
        const node = deriveNodeID({ chainID, publicKey: key.publicKey })
        const signed = signHubStatement({
          secretKey: key.secretKey,
          statement: { kind: 'proof', audience, requesterDID, chainID, node, issuedAt },
        })
        return { epoch, node, signed }
      } finally {
        key.secretKey.fill(0)
      }
    },
    signHubDelegation: async ({ chainID, delegateKey, requesterDID, notAfter, nonce }) => {
      assertFakeSigningChain(hubAnchor, chainID)
      const key = hubKeyPairFromSeed(
        options.hubEpochSeed?.(epoch) ??
          fakeEpochSecret({ epoch, label: HUB_EPOCH_KEY_LABEL, length: 32, base: secret }),
      )
      try {
        const node = deriveNodeID({ chainID, publicKey: key.publicKey })
        const signed = signHubStatement({
          secretKey: key.secretKey,
          statement: {
            kind: 'delegation',
            chainID,
            parent: node,
            delegateKey,
            requesterDID,
            notAfter,
            nonce,
          },
        })
        return { epoch, node, signed }
      } finally {
        key.secretKey.fill(0)
      }
    },
    exportSecret: ({ label, length = secret.length }) => {
      if (
        label === HUB_EPOCH_KEY_LABEL ||
        label === 'kumiai/ledger-entries/v1' ||
        label.startsWith('kumiai/tunnel/')
      )
        throw new Error('exportSecret: reserved label')
      return { secret: fakeEpochSecret({ epoch, label, length, base: secret }), epoch }
    },
    wrap,
    unwrap,
    frameEpoch,
    frameAAD,
    ...(pending == null
      ? {}
      : {
          pending: {
            list: async () => sortPendingAppFrames(await pending.list()),
            complete: (id: string) => pending.complete(id),
          },
        }),
    sealEntries,
    openEntries,
    setEpoch: (n) => {
      epoch = n
    },
    saveState: () => saveState(),
    forceUnnamedSender: () => {
      unnamedSender = true
      return () => {
        unnamedSender = false
      }
    },
  }
}

export type WithFakeRotationSignerParams = {
  parent: FakeCrypto
  childEpoch: number
  pending: Omit<PendingCommit, 'signRotation'>
}

export function withFakeRotationSigner({
  parent,
  childEpoch,
  pending,
}: WithFakeRotationSignerParams): PendingCommit {
  let closed = false
  return {
    ...pending,
    signRotation: async (transcript) => {
      if (closed) throw new Error('signRotation: the commit was discarded or accepted')
      return parent.signRotation({ childEpoch, transcript })
    },
    onDiscarded: () => {
      closed = true
      pending.onDiscarded()
    },
    onAccepted: async () => {
      closed = true
      await pending.onAccepted()
    },
  }
}
