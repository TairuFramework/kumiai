import { constantTimeEqual } from '@sozai/bytes'

import type { Encryptor } from '../../src/encryptor.js'

const DEFAULT_KEY = new Uint8Array([0x42, 0x13, 0x37, 0x99])
const TAG_LENGTH = 4

function deriveTag(key: Uint8Array): Uint8Array {
  let hash = 0x811c9dc5
  for (const byte of key) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  }
  const tag = new Uint8Array(TAG_LENGTH)
  for (let i = 0; i < TAG_LENGTH; i++) {
    tag[i] = (hash >>> (i * 8)) & 0xff
  }
  return tag
}

export type FakeEncryptorOptions = {
  key?: Uint8Array
}

export class FakeEncryptor implements Encryptor {
  #key: Uint8Array
  #tag: Uint8Array
  #pendingEncryptFailures = 0
  #pendingDecryptFailures = 0
  #pendingCorruptions = 0

  constructor(options: FakeEncryptorOptions = {}) {
    const key = options.key ?? DEFAULT_KEY
    if (key.length === 0) {
      throw new Error('FakeEncryptor: key must be non-empty')
    }
    this.#key = key
    this.#tag = deriveTag(key)
  }

  async encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
    if (this.#pendingEncryptFailures > 0) {
      this.#pendingEncryptFailures--
      throw new Error('FakeEncryptor: encrypt failure')
    }

    const out = new Uint8Array(plaintext.length + TAG_LENGTH)
    for (let i = 0; i < plaintext.length; i++) {
      out[i] = (plaintext[i] ?? 0) ^ (this.#key[i % this.#key.length] ?? 0)
    }
    out.set(this.#tag, plaintext.length)

    if (this.#pendingCorruptions > 0) {
      this.#pendingCorruptions--
      out[out.length - 1] = (out[out.length - 1] ?? 0) ^ 0xff
    }

    return out
  }

  async decrypt(ciphertext: Uint8Array): Promise<Uint8Array> {
    if (this.#pendingDecryptFailures > 0) {
      this.#pendingDecryptFailures--
      throw new Error('FakeEncryptor: decrypt failure')
    }

    if (ciphertext.length < TAG_LENGTH) {
      throw new Error('FakeEncryptor: invalid tag')
    }
    const bodyLength = ciphertext.length - TAG_LENGTH
    if (!constantTimeEqual(ciphertext.subarray(bodyLength), this.#tag)) {
      throw new Error('FakeEncryptor: invalid tag')
    }

    const out = new Uint8Array(bodyLength)
    for (let i = 0; i < bodyLength; i++) {
      out[i] = (ciphertext[i] ?? 0) ^ (this.#key[i % this.#key.length] ?? 0)
    }
    return out
  }

  failNextEncrypts(n: number): void {
    this.#pendingEncryptFailures += n
  }

  failNextDecrypts(n: number): void {
    this.#pendingDecryptFailures += n
  }

  corruptNextCiphertexts(n: number): void {
    this.#pendingCorruptions += n
  }
}
