import { p256 } from '@noble/curves/nist.js'
import { describe, expect, test } from 'vitest'

import {
  openWakeHint,
  sealRecord,
  sealWakeHint,
  WAKE_HINT_VERSION,
  WAKE_RECORD_SIZE,
  wakeRecipientKeyProblem,
} from '../src/wake-envelope.js'

const b64uToBytes = (value: string) => new Uint8Array(Buffer.from(value, 'base64url'))
const bytesToB64u = (value: Uint8Array) => Buffer.from(value).toString('base64url')

const RECORD_DELIMITER = 2

function buildRecord(plaintext: Uint8Array): Uint8Array {
  const record = new Uint8Array(plaintext.length + 1)
  record.set(plaintext, 0)
  record[plaintext.length] = RECORD_DELIMITER
  return record
}

function createRecipient() {
  const privateKey = p256.utils.randomSecretKey()
  return {
    privateKey,
    publicKey: p256.getPublicKey(privateKey, false),
    authSecret: crypto.getRandomValues(new Uint8Array(16)),
  }
}

describe('sealWakeHint', () => {
  test('reproduces the RFC 8291 section 5 test vector', () => {
    const record = buildRecord(
      new TextEncoder().encode('When I grow up, I want to be a watermelon'),
    )
    const body = sealRecord({
      record,
      recordSize: 4096,
      recipient: {
        publicKey: b64uToBytes(
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        ),
        authSecret: b64uToBytes('BTBZMqHH6r4Tts7J_aSIgg'),
      },
      overrides: {
        senderPrivateKey: b64uToBytes('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
        salt: b64uToBytes('DGv6ra1nlYgDCS1FRnbzlw'),
      },
    })
    expect(bytesToB64u(body)).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
  })

  test('round-trips a hint', () => {
    const recipient = createRecipient()
    const hint = { topicID: 'topic-a', sequenceID: '000000000042', count: 3 }
    const body = sealWakeHint({ hint, recipient })
    expect(openWakeHint({ body, opener: recipient })).toEqual(hint)
  })

  test('body size does not vary with hint contents', () => {
    const recipient = createRecipient()
    const short = sealWakeHint({ hint: { topicID: 'ab', sequenceID: '1', count: 1 }, recipient })
    const long = sealWakeHint({
      hint: { topicID: 'x'.repeat(256), sequenceID: '0'.repeat(32), count: 9999 },
      recipient,
    })
    expect(short.length).toBe(597)
    expect(long.length).toBe(597)
  })

  test('the declared rs is STRICTLY greater than the ciphertext it describes (RFC 8291 section 4)', () => {
    const recipient = createRecipient()
    const body = sealWakeHint({
      hint: { topicID: 'topic-a', sequenceID: '1', count: 1 },
      recipient,
    })

    const rs = new DataView(body.buffer, body.byteOffset).getUint32(16)
    expect(rs).toBe(WAKE_RECORD_SIZE)
    const keyIDLength = body[20] ?? 0
    const ciphertextLength = body.length - (21 + keyIDLength)
    expect(rs).toBeGreaterThan(ciphertextLength)
  })

  test('sealing the same hint for the same recipient twice produces different bytes', () => {
    const recipient = createRecipient()
    const hint = { topicID: 'topic-a', sequenceID: '001', count: 1 }
    const first = sealWakeHint({ hint, recipient })
    const second = sealWakeHint({ hint, recipient })

    expect(first.length).toBe(second.length)
    expect(Array.from(first)).not.toEqual(Array.from(second))
    expect(Array.from(first.subarray(0, 16))).not.toEqual(Array.from(second.subarray(0, 16)))
    expect(Array.from(first.subarray(21, 86))).not.toEqual(Array.from(second.subarray(21, 86)))
    expect(openWakeHint({ body: second, opener: recipient })).toEqual(hint)
  })

  test('refuses a hint too large for the record', () => {
    const recipient = createRecipient()
    expect(() =>
      sealWakeHint({ hint: { topicID: 'x'.repeat(600), sequenceID: '1', count: 1 }, recipient }),
    ).toThrow(/too large/)
  })

  test('seals a 256-ASCII-character topicID: raw record headroom above the 43-char schema cap', () => {
    const recipient = createRecipient()
    const hint = { topicID: 'x'.repeat(256), sequenceID: '000000000042', count: 9999 }
    expect(() => sealWakeHint({ hint, recipient })).not.toThrow()
    expect(openWakeHint({ body: sealWakeHint({ hint, recipient }), opener: recipient })).toEqual(
      hint,
    )
  })

  test('the record holds a 433-character ASCII topicID, and refuses 434', () => {
    const recipient = createRecipient()
    const at = (length: number) => ({
      topicID: 'x'.repeat(length),
      sequenceID: '000000000042',
      count: 9999,
    })
    expect(() => sealWakeHint({ hint: at(433), recipient })).not.toThrow()
    expect(() => sealWakeHint({ hint: at(434), recipient })).toThrow(/too large/)
  })

  test('a 256-character topicID of JSON-escaping characters does NOT fit', () => {
    const recipient = createRecipient()
    const hint = { topicID: '"'.repeat(256), sequenceID: '000000000042', count: 9999 }
    expect(() => sealWakeHint({ hint, recipient })).toThrow(/too large/)
    expect(() =>
      sealWakeHint({ hint: { ...hint, topicID: '"'.repeat(216) }, recipient }),
    ).not.toThrow()
    expect(() => sealWakeHint({ hint: { ...hint, topicID: '"'.repeat(217) }, recipient })).toThrow(
      /too large/,
    )
  })

  test('a raw CJK topicID (3-byte UTF-8) seals at 144 and refuses 145', () => {
    const recipient = createRecipient()
    const at = (length: number) => ({
      topicID: '龍'.repeat(length),
      sequenceID: '000000000042',
      count: 9999,
    })
    expect(() => sealWakeHint({ hint: at(144), recipient })).not.toThrow()
    expect(() => sealWakeHint({ hint: at(145), recipient })).toThrow(/too large/)
  })

  test('a control character with no short JSON escape (six-byte \\u) seals at 72 and refuses 73', () => {
    const recipient = createRecipient()
    const at = (length: number) => ({
      topicID: String.fromCharCode(1).repeat(length),
      sequenceID: '000000000042',
      count: 9999,
    })
    expect(() => sealWakeHint({ hint: at(72), recipient })).not.toThrow()
    expect(() => sealWakeHint({ hint: at(73), recipient })).toThrow(/too large/)
  })

  test('a non-BMP topicID (4-byte UTF-8 surrogate pair) seals at 108 and refuses 109', () => {
    const recipient = createRecipient()
    const at = (length: number) => ({
      topicID: '\u{1F600}'.repeat(length),
      sequenceID: '000000000042',
      count: 9999,
    })
    expect(() => sealWakeHint({ hint: at(108), recipient })).not.toThrow()
    expect(() => sealWakeHint({ hint: at(109), recipient })).toThrow(/too large/)
  })
})

describe('wakeRecipientKeyProblem', () => {
  test('accepts real RFC 8291 material', () => {
    const recipient = createRecipient()
    expect(
      wakeRecipientKeyProblem({
        publicKey: bytesToB64u(recipient.publicKey),
        authSecret: bytesToB64u(recipient.authSecret),
      }),
    ).toBeNull()
  })

  test('rejects a wrong-length publicKey, including a compressed point', () => {
    const recipient = createRecipient()
    const authSecret = bytesToB64u(recipient.authSecret)
    expect(wakeRecipientKeyProblem({ publicKey: 'AAAA', authSecret })).toMatch(/65-byte/)
    const compressed = p256.getPublicKey(recipient.privateKey, true)
    expect(compressed).toHaveLength(33)
    expect(wakeRecipientKeyProblem({ publicKey: bytesToB64u(compressed), authSecret })).toMatch(
      /65-byte/,
    )
  })

  test('rejects 65 bytes that are not a point on P-256', () => {
    const recipient = createRecipient()
    const offCurve = new Uint8Array(65).fill(7)
    offCurve[0] = 4
    expect(
      wakeRecipientKeyProblem({
        publicKey: bytesToB64u(offCurve),
        authSecret: bytesToB64u(recipient.authSecret),
      }),
    ).toMatch(/not a point/)
    expect(() =>
      sealWakeHint({
        hint: { topicID: 'a', sequenceID: '1', count: 1 },
        recipient: {
          publicKey: offCurve,
          authSecret: recipient.authSecret,
        },
      }),
    ).toThrow()
  })

  test('rejects a wrong-length authSecret', () => {
    const recipient = createRecipient()
    expect(
      wakeRecipientKeyProblem({
        publicKey: bytesToB64u(recipient.publicKey),
        authSecret: 'BBBB',
      }),
    ).toMatch(/16 bytes/)
  })

  test('rejects material that is not base64url at all', () => {
    const recipient = createRecipient()
    expect(
      wakeRecipientKeyProblem({
        publicKey: '!!!not base64!!!',
        authSecret: bytesToB64u(recipient.authSecret),
      }),
    ).toMatch(/base64url/)
  })
})

describe('openWakeHint', () => {
  test('fails under the wrong key', () => {
    const body = sealWakeHint({
      hint: { topicID: 'a', sequenceID: '1', count: 1 },
      recipient: createRecipient(),
    })
    expect(() => openWakeHint({ body, opener: createRecipient() })).toThrow()
  })

  test('rejects an unknown hint version', () => {
    const recipient = createRecipient()
    const record = buildRecord(
      new TextEncoder().encode(
        JSON.stringify({ v: WAKE_HINT_VERSION + 1, topicID: 'a', sequenceID: '1', count: 1 }),
      ),
    )
    const body = sealRecord({ record, recordSize: WAKE_RECORD_SIZE, recipient })
    expect(() => openWakeHint({ body, opener: recipient })).toThrow(/version/)
  })

  test.each([
    ['not JSON', 'marker-text'],
    ['null', 'null'],
    ['a number', '7'],
    ['an array', '["marker-text"]'],
    ['another version', '{"v":"marker-text"}'],
    ['no topic', `{"v":${WAKE_HINT_VERSION},"sequenceID":"marker-text","count":1}`],
    [
      'a count that is text',
      `{"v":${WAKE_HINT_VERSION},"topicID":"a","sequenceID":"1","count":"marker-text"}`,
    ],
  ])('refuses %s without its text', (_name, text) => {
    const recipient = createRecipient()
    const record = buildRecord(new TextEncoder().encode(text))
    const body = sealRecord({ record, recordSize: WAKE_RECORD_SIZE, recipient })
    let error: unknown
    try {
      openWakeHint({ body, opener: recipient })
    } catch (thrown) {
      error = thrown
    }
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(
      /^(Malformed wake hint|Unsupported wake hint version)$/,
    )
    expect((error as Error).cause).toBeUndefined()
  })
})
