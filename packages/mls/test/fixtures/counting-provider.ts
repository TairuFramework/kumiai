import { digestOf } from '@kokuin/controller'
import { type CryptoProvider, nobleCrypto, type VerifyItem } from '@kokuin/crypto'

export function countingProvider() {
  const counts = new Map<string, number>()
  const hybridCounts = new Map<string, number>()
  function record(items: Array<VerifyItem>) {
    for (const item of items) {
      const message = new TextDecoder().decode(item.message)
      if (!message.startsWith('{')) continue
      const event = JSON.parse(message) as { t?: string }
      if (!['icp', 'rot', 'add', 'rmv', 'rev', 'ren'].includes(event.t ?? '')) continue
      const key = digestOf({ message, signature: [...item.signature], key: [...item.publicKey] })
      counts.set(key, (counts.get(key) ?? 0) + 1)
      if (item.alg === 'ML-DSA-65-Ed25519') hybridCounts.set(key, (hybridCounts.get(key) ?? 0) + 1)
    }
  }
  const crypto: CryptoProvider = {
    ...nobleCrypto,
    async verify(item) {
      record([item])
      return nobleCrypto.verify(item)
    },
    async verifyBatch(items) {
      record(items)
      return nobleCrypto.verifyBatch(items)
    },
  }
  return { crypto, counts, hybridCounts }
}
