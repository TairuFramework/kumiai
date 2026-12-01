import { decodeFrame } from '@kumiai/hub-tunnel'
import { beforeAll, describe, expect, test } from 'vitest'

import { MLSEncryptor } from '../src/index.js'
import { type EncryptorGroup, encryptorGroup, messageFrame } from './fixtures/encryptor-group.js'
import { EncryptorTestRegistry } from './fixtures/encryptor-registry.js'

describe('MLSEncryptor multi-message', () => {
  let parties: EncryptorGroup
  let aliceRegistry: EncryptorTestRegistry
  let bobRegistry: EncryptorTestRegistry

  const framed = (text: string, seq: number) =>
    messageFrame('multi-test', seq, { typ: 'request', rid: text, prc: 'records/sync' })
  const textOf = (bytes: Uint8Array) => {
    const frame = decodeFrame(bytes)
    if (frame.kind !== 'message') throw new Error('expected message frame')
    return frame.body.payload.rid
  }

  beforeAll(async () => {
    parties = await encryptorGroup('multi')
    aliceRegistry = new EncryptorTestRegistry()
    aliceRegistry.track(parties.alice.handle)
    bobRegistry = new EncryptorTestRegistry()
    bobRegistry.track(parties.bob.handle)
  }, 30_000)

  test('concurrent encrypt and decrypt on one encryptor stay consistent', async () => {
    // Encrypt and decrypt both load the handle state, await MLS work, then write it back.
    // Unserialized, the second writer overwrites the first and corrupts the ratchet.
    const a = new MLSEncryptor({
      registry: aliceRegistry,
      groupID: 'multi',
      peerDID: parties.bob.identity.id,
      role: 'listener',
    })
    const b = new MLSEncryptor({
      registry: bobRegistry,
      groupID: 'multi',
      peerDID: parties.alice.identity.id,
      role: 'listener',
    })

    let pendingForAlice = await b.encrypt(framed('b-init', 0))
    let pendingForBob = await a.encrypt(framed('a-init', 0))

    for (let i = 0; i < 10; i++) {
      // The tunnel transport's writable and readable share one encryptor and run independently.
      const [aDecOfBobPrev, aOutCt] = await Promise.all([
        a.decrypt(pendingForAlice),
        a.encrypt(framed(`a${i}`, i + 1)),
      ])
      expect(textOf(aDecOfBobPrev)).toBe(i === 0 ? 'b-init' : `b${i - 1}`)

      const [bDecOfAlicePrev, bOutCt] = await Promise.all([
        b.decrypt(pendingForBob),
        b.encrypt(framed(`b${i}`, i + 1)),
      ])
      expect(textOf(bDecOfAlicePrev)).toBe(i === 0 ? 'a-init' : `a${i - 1}`)

      pendingForAlice = bOutCt
      pendingForBob = aOutCt
    }

    expect(textOf(await a.decrypt(pendingForAlice))).toBe('b9')
    expect(textOf(await b.decrypt(pendingForBob))).toBe('a9')
  })
})
