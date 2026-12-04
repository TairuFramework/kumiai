import type { CiphersuiteImpl, PrivateMessage } from 'ts-mls'

export type SenderData = {
  leafIndex: number
  generation: number
  reuseGuard: Uint8Array
}

// RFC 9420 §2.1.2: opaque<V> uses a 1-, 2-, or 4-byte length header.
function opaque(value: Uint8Array): Uint8Array {
  const length = value.length
  if (length >= 2 ** 30) throw new RangeError('MLS vector too long')
  const width = length < 64 ? 1 : length < 16384 ? 2 : 4
  const header = new Uint8Array(4)
  new DataView(header.buffer).setUint32(
    0,
    length + (width === 1 ? 0 : width === 2 ? 16384 : 2 ** 31),
  )
  return new Uint8Array([...header.subarray(4 - width), ...value])
}

type ReadSenderDataParams = {
  message: PrivateMessage
  senderDataSecret: Uint8Array
  cipherSuite: CiphersuiteImpl
}

// Independent RFC 9420 §6.3.2 oracle; only the suite's KDF and AEAD are delegated.
export async function readSenderData({
  message,
  senderDataSecret,
  cipherSuite,
}: ReadSenderDataParams): Promise<SenderData> {
  const { kdf, hpke } = cipherSuite
  const sample = message.ciphertext.subarray(0, kdf.size)
  const expandWithLabel = (label: string, length: number): Promise<Uint8Array> => {
    const size = new Uint8Array(2)
    new DataView(size.buffer).setUint16(0, length)
    // RFC 9420 §8 KDFLabel: length, prefixed label<V>, context<V>.
    const info = new Uint8Array([
      ...size,
      ...opaque(new TextEncoder().encode(`MLS 1.0 ${label}`)),
      ...opaque(sample),
    ])
    return kdf.expand(senderDataSecret, info, length)
  }
  const key = await expandWithLabel('key', hpke.keyLength)
  const nonce = await expandWithLabel('nonce', hpke.nonceLength)
  const epoch = new Uint8Array(8)
  new DataView(epoch.buffer).setBigUint64(0, message.epoch)
  const aad = new Uint8Array([...opaque(message.groupId), ...epoch, message.contentType])
  const plaintext = await hpke.decryptAead(key, nonce, aad, message.encryptedSenderData)
  if (plaintext.length !== 12) throw new Error('invalid SenderData length')
  const view = new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength)
  return {
    leafIndex: view.getUint32(0),
    generation: view.getUint32(4),
    reuseGuard: plaintext.slice(8, 12),
  }
}
