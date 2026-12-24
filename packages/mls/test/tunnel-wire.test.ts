import { readFileSync } from 'node:fs'
import { nobleCrypto } from '@kokuin/crypto'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { concatBytes } from '@sozai/bytes'
import { describe, expect, test } from 'vitest'

import { nativeState } from '../src/engine/native-state.js'
import { XWING_KEM } from '../src/engine/xwing.js'
import { createGroup } from '../src/group-create.js'
import { engineStateFor } from '../src/group-handle.js'
import { TunnelCipher } from '../src/tunnel-cipher.js'
import {
  assertTunnelProtocol,
  decodeSealedMessage,
  decodeSignedStatement,
  decodeTunnelFrame,
  encodeSignedStatement,
  encodeTunnelFields,
  encodeUint64,
  type TunnelRefusalReason,
  type TunnelStatement,
  tunnelSigningInput,
} from '../src/tunnel-encoding.js'
import { readTunnelEpoch, tunnelEpochState } from '../src/tunnel-epoch.js'
import { TunnelDisposedError, TunnelMessageError } from '../src/tunnel-errors.js'
import {
  answerTopicID,
  deriveSessionOutputs,
  incomingTopicID,
  sealTunnelMessage,
  TunnelSecretScope,
  unsealTunnelMessage,
} from '../src/tunnel-keys.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { randomIdentity } from './fixtures/device.js'

type SignedVector = { input: string; signature: string; message: string; digest: string }
type Vectors = {
  input: {
    groupID: string
    epoch: string
    protocol: string
    openerDID: string
    acceptorDID: string
    sealKey: string
    sessionSalt: string
    topicSecret: string
    random: string
    openerPublicKey: string
    acceptorPublicKey: string
    kemSeed: string
    kemPublicKey: string
    kemRandomness: string
    encapsulation: string
    sharedSecret: string
    openNonce: string
    answerNonce: string
    refuseNonce: string
    exporterSecret: string
    framePlaintext: string
  }
  exported: Record<'sealKey' | 'sessionSalt' | 'topicSecret', string>
  open: SignedVector
  accept: SignedVector
  refuse: Record<TunnelRefusalReason, SignedVector>
  incomingTopicID: string
  answerTopicID: string
  sealedOpen: string
  sealedAccept: string
  sealedRefuse: string
  session: [{ key: string; topicID: string }, { key: string; topicID: string }]
  frames: { opener: string; acceptor: string }
}

const vectors: Vectors = JSON.parse(
  readFileSync(new URL('./fixtures/tunnel-vectors.json', import.meta.url), 'utf8'),
)
const { input } = vectors
const attempt = { groupID: input.groupID, epoch: BigInt(input.epoch) }
const text = (value: string) => new TextEncoder().encode(value)

const openStatement: TunnelStatement = {
  ...attempt,
  kind: 'open',
  protocol: input.protocol,
  openerDID: input.openerDID,
  acceptorDID: input.acceptorDID,
  random: hexToBytes(input.random),
  publicKey: hexToBytes(input.kemPublicKey),
}
const answerFields = {
  ...attempt,
  acceptorDID: input.acceptorDID,
  openerDID: input.openerDID,
  openDigest: hexToBytes(vectors.open.digest),
}
const acceptStatement: TunnelStatement = {
  ...answerFields,
  kind: 'accept',
  encapsulation: hexToBytes(input.encapsulation),
}

function refusal(reason: TunnelRefusalReason): TunnelStatement {
  return { ...answerFields, kind: 'refuse', reason }
}

function expectRefusal(run: () => unknown, detail: string): void {
  let thrown: unknown
  try {
    run()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(TunnelMessageError)
  expect(thrown).toMatchObject({ detail })
}

describe('literal vectors', () => {
  test.each([
    ['open', openStatement, vectors.open, input.openerPublicKey],
    ['accept', acceptStatement, vectors.accept, input.acceptorPublicKey],
    ['refused', refusal('refused'), vectors.refuse.refused, input.acceptorPublicKey],
    ['busy', refusal('busy'), vectors.refuse.busy, input.acceptorPublicKey],
    ['unsupported', refusal('unsupported'), vectors.refuse.unsupported, input.acceptorPublicKey],
  ])('signed bytes and message of %s', async (_name, statement, vector, publicKey) => {
    const signature = hexToBytes(vector.signature)
    expect(bytesToHex(tunnelSigningInput(statement))).toBe(vector.input)
    expect(bytesToHex(encodeSignedStatement({ statement, signature }))).toBe(vector.message)
    expect(decodeSignedStatement(hexToBytes(vector.message))).toEqual({ statement, signature })
    expect(bytesToHex(sha256(hexToBytes(vector.message)))).toBe(vector.digest)
    await expect(
      nobleCrypto.verify({
        alg: 'EdDSA',
        signature,
        message: tunnelSigningInput(statement),
        publicKey: hexToBytes(publicKey),
      }),
    ).resolves.toBe(true)
  })

  test('topics', () => {
    const topic = { topicSecret: hexToBytes(input.topicSecret), epoch: attempt.epoch }
    expect(incomingTopicID({ ...topic, did: input.acceptorDID })).toBe(vectors.incomingTopicID)
    expect(answerTopicID({ ...topic, openDigest: answerFields.openDigest })).toBe(
      vectors.answerTopicID,
    )
  })

  test.each([
    {
      kind: 'open' as const,
      topicID: vectors.incomingTopicID,
      nonce: input.openNonce,
      plaintext: vectors.open.message,
      expected: vectors.sealedOpen,
    },
    {
      kind: 'answer' as const,
      topicID: vectors.answerTopicID,
      nonce: input.answerNonce,
      plaintext: vectors.accept.message,
      expected: vectors.sealedAccept,
    },
    {
      kind: 'answer' as const,
      topicID: vectors.answerTopicID,
      nonce: input.refuseNonce,
      plaintext: vectors.refuse.refused.message,
      expected: vectors.sealedRefuse,
    },
  ])('sealed message of kind $kind (%#)', ({ kind, topicID, nonce, plaintext, expected }) => {
    const common = { ...attempt, kind, topicID, sealKey: hexToBytes(input.sealKey) }
    const message = sealTunnelMessage({
      ...common,
      nonce: hexToBytes(nonce),
      plaintext: hexToBytes(plaintext),
    })
    expect(bytesToHex(message)).toBe(expected)
    const sealed = decodeSealedMessage(message)
    expect(sealed.epoch).toBe(attempt.epoch)
    expect(bytesToHex(unsealTunnelMessage({ ...common, sealed }))).toBe(plaintext)
  })

  test('secrets exported by a group', async () => {
    const { group } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
      groupID: input.groupID,
    })
    const { exporterSecret } = nativeState(engineStateFor(group)).keySchedule
    exporterSecret.set(hexToBytes(input.exporterSecret))
    const { secrets } = tunnelEpochState(await readTunnelEpoch({ group }))
    expect({
      sealKey: bytesToHex(secrets.sealKey),
      sessionSalt: bytesToHex(secrets.sessionSalt),
      topicSecret: bytesToHex(secrets.topicSecret),
    }).toEqual(vectors.exported)
  })

  test('encapsulation with fixed randomness', async () => {
    const lengths: Array<number> = []
    const { enc, sharedSecret } = await XWING_KEM.encap({
      recipientPublicKey: await XWING_KEM.publicKeyFromPrivate(hexToBytes(input.kemSeed)),
      randomBytes: (length) => {
        lengths.push(length)
        return hexToBytes(input.kemRandomness)
      },
    })
    expect(lengths).toEqual([64])
    expect(bytesToHex(enc)).toBe(input.encapsulation)
    expect(bytesToHex(sharedSecret)).toBe(input.sharedSecret)
  })

  test('session outputs and frames', async () => {
    const sharedSecret = await XWING_KEM.decap({
      enc: hexToBytes(input.encapsulation),
      recipientPrivateKey: hexToBytes(input.kemSeed),
    })
    expect(bytesToHex(sharedSecret)).toBe(input.sharedSecret)
    const outputs = deriveSessionOutputs({
      sessionSalt: hexToBytes(input.sessionSalt),
      sharedSecret,
      openDigest: hexToBytes(vectors.open.digest),
      acceptDigest: hexToBytes(vectors.accept.digest),
    })
    for (const direction of [0, 1] as const) {
      expect(bytesToHex(outputs[direction].key)).toBe(vectors.session[direction].key)
      expect(outputs[direction].topicID).toBe(vectors.session[direction].topicID)
    }
    const opener = new TunnelCipher({
      sendKey: outputs[0].key.slice(),
      receiveKey: outputs[1].key.slice(),
      sendDirection: 0,
    })
    const acceptor = new TunnelCipher({
      sendKey: outputs[1].key.slice(),
      receiveKey: outputs[0].key.slice(),
      sendDirection: 1,
    })
    const plaintext = hexToBytes(input.framePlaintext)
    opener.seal(new Uint8Array())
    expect(bytesToHex(opener.seal(plaintext).frame)).toBe(vectors.frames.opener)
    expect(bytesToHex(acceptor.seal(plaintext).frame)).toBe(vectors.frames.acceptor)
    expect(acceptor.open(hexToBytes(vectors.frames.opener))).toEqual({ number: 1, plaintext })
    expect(opener.open(hexToBytes(vectors.frames.acceptor))).toEqual({ number: 0, plaintext })
  })
})

function splitMessage(message: string): Array<Uint8Array> {
  const bytes = hexToBytes(message)
  const view = new DataView(bytes.buffer)
  const fields: Array<Uint8Array> = []
  for (let offset = 0; offset < bytes.length; ) {
    const end = offset + 4 + view.getUint32(offset)
    fields.push(bytes.slice(offset + 4, end))
    offset = end
  }
  return fields
}

function replaced(message: string, index: number, value: Uint8Array): Uint8Array {
  return encodeTunnelFields(splitMessage(message).with(index, value))
}

const longForm = `did:peer:4${'z'.repeat(46)}:zabc`

describe('strict reading', () => {
  const open = vectors.open.message
  const accept = vectors.accept.message
  const refuse = vectors.refuse.busy.message

  test.each([
    ['an unknown kind', replaced(open, 0, text('close'))],
    ['an unknown kind with the fields of a refusal', replaced(refuse, 0, text('close'))],
    ['a kind with the fields of another', replaced(open, 0, text('accept'))],
    ['an unknown scheme', replaced(open, 1, new Uint8Array([4, 3]))],
    ['a long scheme', replaced(open, 1, new Uint8Array([0, 8, 7]))],
    ['a group ID that is not UTF-8', replaced(open, 2, new Uint8Array([0xff]))],
    ['a short epoch', replaced(open, 3, new Uint8Array(7))],
    ['a long epoch', replaced(open, 3, new Uint8Array(9))],
    ['an empty protocol', replaced(open, 4, new Uint8Array())],
    ['a long protocol', replaced(open, 4, new Uint8Array(257).fill(97))],
    ['a protocol that is not UTF-8', replaced(open, 4, new Uint8Array([0xc0, 0x80]))],
    ['an empty DID', replaced(open, 5, new Uint8Array())],
    ['an opener DID in its long form', replaced(open, 5, text(longForm))],
    ['an acceptor DID in its long form', replaced(open, 6, text(longForm))],
    ['short random bytes', replaced(open, 7, new Uint8Array(31))],
    ['a short public key', replaced(open, 8, new Uint8Array(1215))],
    ['a long signature', replaced(open, 9, new Uint8Array(65))],
    ['a short digest', replaced(accept, 6, new Uint8Array(31))],
    ['a long encapsulation', replaced(accept, 7, new Uint8Array(1121))],
    ['reason 0', replaced(refuse, 7, new Uint8Array([0]))],
    ['reason 4', replaced(refuse, 7, new Uint8Array([4]))],
    ['a long reason', replaced(refuse, 7, new Uint8Array([1, 1]))],
    ['one byte left over', concatBytes([hexToBytes(open), new Uint8Array(1)])],
    ['one field left over', concatBytes([hexToBytes(open), new Uint8Array(4)])],
  ])('refuses %s', (_name, bytes) => {
    expectRefusal(() => decodeSignedStatement(bytes), 'format')
  })

  test('refuses every truncated signed message', () => {
    for (const message of [open, accept, refuse]) {
      const bytes = hexToBytes(message)
      for (let length = 0; length < bytes.length; length++) {
        expectRefusal(() => decodeSignedStatement(bytes.subarray(0, length)), 'format')
      }
    }
  })

  test('keeps a leading byte order mark', () => {
    const bytes = replaced(open, 4, text('\ufefftest'))
    expect(decodeSignedStatement(bytes).statement).toMatchObject({ protocol: '\ufefftest' })
  })

  test('refuses a protocol name that has no exact UTF-8 form', () => {
    expect(() => assertTunnelProtocol('a'.repeat(256))).not.toThrow()
    for (const protocol of ['', 'a'.repeat(257), 'é'.repeat(129), '\ud800'])
      expectRefusal(() => assertTunnelProtocol(protocol), 'format')
  })

  test('refuses a sealed message by size before its version', () => {
    const sealed = hexToBytes(vectors.sealedOpen)
    expectRefusal(() => decodeSealedMessage(new Uint8Array(32 * 1024 + 1)), 'size')
    expectRefusal(() => decodeSealedMessage(new Uint8Array(32 * 1024)), 'format')
    expectRefusal(() => decodeSealedMessage(sealed.with(0, 2)), 'format')
    for (let length = 0; length < 49; length++)
      expectRefusal(() => decodeSealedMessage(sealed.subarray(0, length)), 'format')
    expect(decodeSealedMessage(sealed.subarray(0, 49)).ciphertext).toHaveLength(16)
  })

  test('refuses to seal more than 32 KiB', () => {
    const seal = (length: number) =>
      sealTunnelMessage({
        ...attempt,
        kind: 'open',
        topicID: vectors.incomingTopicID,
        sealKey: hexToBytes(input.sealKey),
        nonce: hexToBytes(input.openNonce),
        plaintext: new Uint8Array(length),
      })
    expect(seal(32 * 1024 - 49)).toHaveLength(32 * 1024)
    expectRefusal(() => seal(32 * 1024 - 48), 'size')
  })
})

test('the seal binds kind, group, epoch, topic and key', () => {
  const sealKey = hexToBytes(input.sealKey)
  const sealed = decodeSealedMessage(hexToBytes(vectors.sealedOpen))
  const right = {
    ...attempt,
    kind: 'open' as const,
    topicID: vectors.incomingTopicID,
    sealKey,
    sealed,
  }
  expect(bytesToHex(unsealTunnelMessage(right))).toBe(vectors.open.message)
  for (const wrong of [
    { kind: 'answer' as const },
    { groupID: 'other group' },
    { epoch: attempt.epoch + 1n },
    { topicID: vectors.answerTopicID },
    { sealKey: sealKey.with(0, 0) },
  ])
    expectRefusal(() => unsealTunnelMessage({ ...right, ...wrong }), 'seal')
})

describe('frames', () => {
  const key = (value: number) => new Uint8Array(32).fill(value)
  const pair = (limit?: number) => ({
    opener: new TunnelCipher({ sendKey: key(1), receiveKey: key(2), sendDirection: 0, limit }),
    acceptor: new TunnelCipher({ sendKey: key(2), receiveKey: key(1), sendDirection: 1, limit }),
  })

  test('numbers count up in each direction, and an empty frame opens', () => {
    const { opener, acceptor } = pair()
    for (const number of [0, 1, 2]) {
      const sealed = opener.seal(new Uint8Array())
      expect(sealed.number).toBe(number)
      expect(sealed.frame).toHaveLength(25)
      expect(acceptor.open(sealed.frame)).toEqual({ number, plaintext: new Uint8Array() })
    }
    expect(acceptor.seal(text('back')).number).toBe(0)
  })

  test('frames open in any order and more than once', () => {
    const { opener, acceptor } = pair()
    const frames = ['a', 'b', 'c'].map((value) => opener.seal(text(value)).frame)
    for (const [number, value] of [
      [2, 'c'],
      [0, 'a'],
      [2, 'c'],
      [1, 'b'],
    ] as const) {
      const frame = frames[number]
      if (frame == null) throw new Error('Missing frame')
      expect(acceptor.open(frame)).toEqual({ number, plaintext: text(value) })
    }
  })

  test('a number is spent when the cipher fails', () => {
    const { opener, acceptor } = pair()
    expect(() => opener.seal(JSON.parse('null'))).toThrow()
    const next = opener.seal(text('next'))
    expect(next.number).toBe(1)
    expect(acceptor.open(next.frame)?.number).toBe(1)
  })

  test('a changed frame, direction or key does not open', () => {
    const { opener, acceptor } = pair()
    const { frame } = opener.seal(text('content'))
    for (let index = 0; index < frame.length; index++)
      expect(acceptor.open(frame.with(index, (frame[index] ?? 0) ^ 1))).toBeNull()
    const sameDirection = new TunnelCipher({
      sendKey: key(3),
      receiveKey: key(1),
      sendDirection: 0,
    })
    expect(sameDirection.open(frame)).toBeNull()
    expect(opener.open(frame)).toBeNull()
    expect(acceptor.open(frame)).not.toBeNull()
  })

  test('truncated and random frames do not open', () => {
    const { opener, acceptor } = pair()
    const { frame } = opener.seal(text('content'))
    for (let length = 0; length < frame.length; length++)
      expect(acceptor.open(frame.subarray(0, length))).toBeNull()
    for (let length = 0; length < 64; length++) {
      const random = crypto.getRandomValues(new Uint8Array(length))
      expect(acceptor.open(random)).toBeNull()
      if (length > 0) expect(acceptor.open(random.with(0, 1))).toBeNull()
    }
  })

  test('the limit ends the session, and no number at or above it opens', () => {
    const { opener } = pair(2)
    const { acceptor } = pair(1)
    const first = opener.seal(text('0'))
    const second = opener.seal(text('1'))
    expect(() => opener.seal(text('2'))).toThrow('no frame numbers left')
    expect(acceptor.open(first.frame)?.number).toBe(0)
    expect(acceptor.open(second.frame)).toBeNull()
    expect(
      decodeTunnelFrame(
        concatBytes([new Uint8Array([1]), encodeUint64(2n ** 64n - 1n), new Uint8Array(16)]),
      ),
    ).toBeNull()
  })

  test('dispose overwrites both keys', () => {
    const sendKey = key(1)
    const receiveKey = key(2)
    const cipher = new TunnelCipher({ sendKey, receiveKey, sendDirection: 0 })
    const { frame } = cipher.seal(text('content'))
    cipher.dispose()
    cipher.dispose()
    expect(sendKey).toEqual(new Uint8Array(32))
    expect(receiveKey).toEqual(new Uint8Array(32))
    expect(() => cipher.seal(text('more'))).toThrow(TunnelDisposedError)
    expect(() => cipher.open(frame)).toThrow(TunnelDisposedError)
  })
})

test('a secret that arrives after dispose is overwritten', () => {
  const scope = new TunnelSecretScope()
  const early = scope.own(new Uint8Array(32).fill(1))
  scope.dispose()
  const late = new Uint8Array(32).fill(1)
  expect(() => scope.own(late)).toThrow(TunnelDisposedError)
  expect(early).toEqual(new Uint8Array(32))
  expect(late).toEqual(new Uint8Array(32))
})
