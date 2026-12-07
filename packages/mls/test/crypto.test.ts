import { nobleCrypto } from '@kokuin/crypto'
import { gcm } from '@noble/ciphers/aes.js'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import {
  type ClientState,
  type Credential,
  createApplicationMessage,
  createCommit,
  createGroup,
  type DefaultProposal,
  defaultCredentialTypes,
  defaultProposalTypes,
  generateKeyPackage,
  getCiphersuiteImpl as getImpl,
  joinGroup,
  type MlsContext,
  type MlsWelcomeMessage,
  mlsExporter,
  type PrivateKey,
  processMessage,
  unsafeTestingAuthenticationService,
} from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import {
  createNobleCryptoProvider,
  type NobleCryptoProviderOptions,
  nobleCryptoProvider,
} from '../src/engine/crypto.js'

const CIPHERSUITE_NAME = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519' as const
const CHACHA_SUITE_NAME = 'MLS_128_DHKEMX25519_CHACHA20POLY1305_SHA256_Ed25519' as const

function requireWelcome(welcome: MlsWelcomeMessage | undefined): MlsWelcomeMessage {
  if (welcome == null) throw new Error('Expected welcome message')
  return welcome
}

async function getCiphersuiteImpl() {
  return await getImpl(CIPHERSUITE_NAME, nobleCryptoProvider)
}

async function makeContext(): Promise<MlsContext> {
  const cipherSuite = await getCiphersuiteImpl()
  return { cipherSuite, authService: unsafeTestingAuthenticationService }
}

function makeCredential(name: string): Credential {
  return {
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(name),
  }
}

describe('nobleCryptoProvider', () => {
  test('creates a group and adds a member', async () => {
    const context = await makeContext()
    const cipherSuite = context.cipherSuite

    const alice = await generateKeyPackage({
      credential: makeCredential('alice'),
      cipherSuite,
    })
    let aliceState = await createGroup({
      context,
      groupId: new TextEncoder().encode('noble-group'),
      keyPackage: alice.publicPackage,
      privateKeyPackage: alice.privatePackage,
    })
    expect(aliceState.groupContext.epoch).toBe(0n)

    const bob = await generateKeyPackage({
      credential: makeCredential('bob'),
      cipherSuite,
    })
    const addProposal: DefaultProposal = {
      proposalType: defaultProposalTypes.add,
      add: { keyPackage: bob.publicPackage },
    }
    const commitResult = await createCommit({
      context,
      state: aliceState,
      extraProposals: [addProposal],
    })
    aliceState = commitResult.newState
    expect(aliceState.groupContext.epoch).toBe(1n)
    expect(commitResult.welcome).toBeDefined()

    const bobState = await joinGroup({
      context,
      welcome: requireWelcome(commitResult.welcome).welcome,
      keyPackage: bob.publicPackage,
      privateKeys: bob.privatePackage,
      ratchetTree: aliceState.ratchetTree,
    })
    expect(bobState.groupContext.epoch).toBe(1n)
  })

  test('encrypts and decrypts messages', async () => {
    const context = await makeContext()
    const cipherSuite = context.cipherSuite

    const alice = await generateKeyPackage({
      credential: makeCredential('alice'),
      cipherSuite,
    })
    let aliceState = await createGroup({
      context,
      groupId: new TextEncoder().encode('noble-msg'),
      keyPackage: alice.publicPackage,
      privateKeyPackage: alice.privatePackage,
    })

    const bob = await generateKeyPackage({
      credential: makeCredential('bob'),
      cipherSuite,
    })
    const addResult = await createCommit({
      context,
      state: aliceState,
      extraProposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bob.publicPackage } },
      ],
    })
    aliceState = addResult.newState

    let bobState = await joinGroup({
      context,
      welcome: requireWelcome(addResult.welcome).welcome,
      keyPackage: bob.publicPackage,
      privateKeys: bob.privatePackage,
      ratchetTree: aliceState.ratchetTree,
    })

    const { newState: aliceState2, message: privateMessage } = await createApplicationMessage({
      context,
      state: aliceState,
      message: new TextEncoder().encode('hello from noble provider'),
    })
    aliceState = aliceState2

    const result = await processMessage({
      context,
      state: bobState,
      message: privateMessage,
    })
    expect(result.kind).toBe('applicationMessage')
    if (result.kind === 'applicationMessage') {
      expect(new TextDecoder().decode(result.message)).toBe('hello from noble provider')
      bobState = result.newState
    }

    const { newState: bobState2, message: bobMsg } = await createApplicationMessage({
      context,
      state: bobState,
      message: new TextEncoder().encode('noble reply'),
    })
    bobState = bobState2

    const aliceResult = await processMessage({
      context,
      state: aliceState,
      message: bobMsg,
    })
    expect(aliceResult.kind).toBe('applicationMessage')
    if (aliceResult.kind === 'applicationMessage') {
      expect(new TextDecoder().decode(aliceResult.message)).toBe('noble reply')
    }
  })

  test('member removal with forward secrecy', async () => {
    const context = await makeContext()
    const cipherSuite = context.cipherSuite

    const alice = await generateKeyPackage({
      credential: makeCredential('alice'),
      cipherSuite,
    })
    let aliceState = await createGroup({
      context,
      groupId: new TextEncoder().encode('noble-fs'),
      keyPackage: alice.publicPackage,
      privateKeyPackage: alice.privatePackage,
    })

    const bob = await generateKeyPackage({
      credential: makeCredential('bob'),
      cipherSuite,
    })
    const addBob = await createCommit({
      context,
      state: aliceState,
      extraProposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bob.publicPackage } },
      ],
    })
    aliceState = addBob.newState
    const bobState = await joinGroup({
      context,
      welcome: requireWelcome(addBob.welcome).welcome,
      keyPackage: bob.publicPackage,
      privateKeys: bob.privatePackage,
      ratchetTree: aliceState.ratchetTree,
    })

    const removeResult = await createCommit({
      context,
      state: aliceState,
      extraProposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: 1 } }],
    })
    aliceState = removeResult.newState
    expect(aliceState.groupContext.epoch).toBe(2n)

    const { message: privateMessage } = await createApplicationMessage({
      context,
      state: aliceState,
      message: new TextEncoder().encode('secret'),
    })
    await expect(
      processMessage({
        context,
        state: bobState,
        message: privateMessage,
      }),
    ).rejects.toThrow()
  })

  test('a removed member cannot produce the post-removal exporter secret', async () => {
    const context = await makeContext()
    const cipherSuite = context.cipherSuite
    const label = 'kumiai/app-topic/v1'
    const exporterContext = new TextEncoder().encode('room')
    const exportAt = (state: ClientState): Promise<Uint8Array> =>
      mlsExporter(state.keySchedule.exporterSecret, label, exporterContext, 32, cipherSuite)

    const alice = await generateKeyPackage({
      credential: makeCredential('alice'),
      cipherSuite,
    })
    let aliceState = await createGroup({
      context,
      groupId: new TextEncoder().encode('noble-exporter'),
      keyPackage: alice.publicPackage,
      privateKeyPackage: alice.privatePackage,
    })

    const bob = await generateKeyPackage({
      credential: makeCredential('bob'),
      cipherSuite,
    })
    const addBob = await createCommit({
      context,
      state: aliceState,
      extraProposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bob.publicPackage } },
      ],
    })
    aliceState = addBob.newState
    const bobState = await joinGroup({
      context,
      welcome: requireWelcome(addBob.welcome).welcome,
      keyPackage: bob.publicPackage,
      privateKeys: bob.privatePackage,
      ratchetTree: aliceState.ratchetTree,
    })

    const beforeRemoval = await exportAt(aliceState)
    expect(await exportAt(bobState)).toEqual(beforeRemoval)

    const removeBob = await createCommit({
      context,
      state: aliceState,
      extraProposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: 1 } }],
    })
    aliceState = removeBob.newState
    expect(aliceState.groupContext.epoch).toBe(2n)
    expect(bobState.groupContext.epoch).toBe(1n)

    const afterRemoval = await exportAt(aliceState)
    expect(afterRemoval).not.toEqual(beforeRemoval)

    expect(await exportAt(bobState)).toEqual(beforeRemoval)
    expect(await exportAt(bobState)).not.toEqual(afterRemoval)

    for (const other of ['kumiai/app-topic/v1', 'kumiai/inbox/v1', '']) {
      const fromBob = await mlsExporter(
        bobState.keySchedule.exporterSecret,
        other,
        exporterContext,
        32,
        cipherSuite,
      )
      const fromGroup = await mlsExporter(
        aliceState.keySchedule.exporterSecret,
        other,
        exporterContext,
        32,
        cipherSuite,
      )
      expect(fromBob).not.toEqual(fromGroup)
    }
  })

  test('HPKE seal and open round-trip', async () => {
    const impl = await getCiphersuiteImpl()

    const kp = await impl.hpke.generateKeyPair()
    const plaintext = new TextEncoder().encode('hpke test message')
    const info = new TextEncoder().encode('test info')
    const aad = new TextEncoder().encode('test aad')

    const { ct, enc } = await impl.hpke.seal(kp.publicKey, plaintext, info, aad)
    const decrypted = await impl.hpke.open(kp.privateKey, enc, ct, info, aad)
    expect(new TextDecoder().decode(decrypted)).toBe('hpke test message')
  })

  test('AEAD encrypt and decrypt', async () => {
    const impl = await getCiphersuiteImpl()

    const key = impl.rng.randomBytes(16)
    const nonce = impl.rng.randomBytes(12)
    const aad = new TextEncoder().encode('aad')
    const plaintext = new TextEncoder().encode('aead test')

    const ct = await impl.hpke.encryptAead(key, nonce, aad, plaintext)
    const pt = await impl.hpke.decryptAead(key, nonce, aad, ct)
    expect(new TextDecoder().decode(pt)).toBe('aead test')
  })

  test('KDF extract and expand', async () => {
    const impl = await getCiphersuiteImpl()

    const salt = new TextEncoder().encode('salt')
    const ikm = new TextEncoder().encode('input key material')

    const prk = await impl.kdf.extract(salt, ikm)
    expect(prk).toBeInstanceOf(Uint8Array)
    expect(prk.length).toBe(32)

    const okm = await impl.kdf.expand(prk, new TextEncoder().encode('info'), 42)
    expect(okm).toBeInstanceOf(Uint8Array)
    expect(okm.length).toBe(42)
  })

  test('signature sign and verify', async () => {
    const impl = await getCiphersuiteImpl()

    const { signKey, publicKey } = await impl.signature.keygen()
    const message = new TextEncoder().encode('sign this')

    const sig = await impl.signature.sign(signKey, message)
    expect(await impl.signature.verify(publicKey, message, sig)).toBe(true)

    const tampered = new TextEncoder().encode('tampered')
    expect(await impl.signature.verify(publicKey, tampered, sig)).toBe(false)
  })

  test('hash digest and HMAC', async () => {
    const impl = await getCiphersuiteImpl()

    const data = new TextEncoder().encode('hash me')
    const digest = await impl.hash.digest(data)
    expect(digest).toBeInstanceOf(Uint8Array)
    expect(digest.length).toBe(32)

    const key = new TextEncoder().encode('hmac key')
    const mac = await impl.hash.mac(key, data)
    expect(mac).toBeInstanceOf(Uint8Array)
    expect(mac.length).toBe(32)

    expect(await impl.hash.verifyMac(key, mac, data)).toBe(true)
    expect(await impl.hash.verifyMac(key, new Uint8Array(32), data)).toBe(false)
  })

  test('key pair derivation is deterministic', async () => {
    const impl = await getCiphersuiteImpl()

    const ikm = new TextEncoder().encode('deterministic seed material for testing')
    const kp1 = await impl.hpke.deriveKeyPair(ikm)
    const kp2 = await impl.hpke.deriveKeyPair(ikm)

    const pk1 = await impl.hpke.exportPublicKey(kp1.publicKey)
    const pk2 = await impl.hpke.exportPublicKey(kp2.publicKey)
    expect(pk1).toEqual(pk2)

    const sk1 = await impl.hpke.exportPrivateKey(kp1.privateKey)
    const sk2 = await impl.hpke.exportPrivateKey(kp2.privateKey)
    expect(sk1).toEqual(sk2)
  })

  test('HPKE private key import and export preserve unclamped bytes', async () => {
    const impl = await getCiphersuiteImpl()
    const input = new Uint8Array(32).fill(255)
    const privateKey = await impl.hpke.importPrivateKey(input)
    expect(await impl.hpke.exportPrivateKey(privateKey)).toBe(input)
    expect(input).toEqual(new Uint8Array(32).fill(255))
  })

  test('HPKE export secret', async () => {
    const impl = await getCiphersuiteImpl()

    const kp = await impl.hpke.generateKeyPair()
    const exporterContext = new TextEncoder().encode('test exporter')
    const info = new TextEncoder().encode('test info')

    const { enc, secret } = await impl.hpke.exportSecret(kp.publicKey, exporterContext, 32, info)
    expect(enc).toBeInstanceOf(Uint8Array)
    expect(secret).toBeInstanceOf(Uint8Array)
    expect(secret.length).toBe(32)

    const recipientSecret = await impl.hpke.importSecret(
      kp.privateKey,
      exporterContext,
      enc,
      32,
      info,
    )
    expect(recipientSecret).toEqual(secret)
  })

  test('HPKE open rejects with invalid key object', async () => {
    const impl = await getCiphersuiteImpl()
    await expect(
      impl.hpke.open(
        'not-a-key' as unknown as PrivateKey,
        new Uint8Array(32),
        new Uint8Array(32),
        new Uint8Array(0),
      ),
    ).rejects.toThrow('Invalid key')
  })

  test('rejects unsupported ciphersuite ID', async () => {
    const { createNobleCryptoProvider } = await import('../src/engine/crypto.js')
    const provider = createNobleCryptoProvider()
    await expect(provider.getCiphersuiteImpl(99)).rejects.toThrow(
      'Unsupported ciphersuite ID: 99. Only X25519+Ed25519 suites (IDs 1, 3) are supported.',
    )
  })

  test('createNobleCryptoProvider uses custom randomBytes', async () => {
    const { createNobleCryptoProvider } = await import('../src/engine/crypto.js')
    let callCount = 0
    const customRandom = (n: number): Uint8Array => {
      callCount++
      return crypto.getRandomValues(new Uint8Array(n))
    }
    const provider = createNobleCryptoProvider({ randomBytes: customRandom })
    const customImpl = await getImpl(CIPHERSUITE_NAME, provider)

    customImpl.rng.randomBytes(16)
    expect(callCount).toBe(1)
  })

  test.each(['signature keygen', 'HPKE generateKeyPair', 'HPKE seal'] as const)(
    'custom randomBytes drives %s',
    async (operation) => {
      const reads: Array<number> = []
      const provider = createNobleCryptoProvider({
        randomBytes: (n) => {
          reads.push(n)
          return new Uint8Array(n).fill(42)
        },
      })
      const impl = await getImpl(CIPHERSUITE_NAME, provider)
      const recipient = await impl.hpke.deriveKeyPair(new Uint8Array(32).fill(1))
      const input = new TextEncoder().encode('fixed input')
      const generate = async (): Promise<Uint8Array> => {
        switch (operation) {
          case 'signature keygen':
            return (await impl.signature.keygen()).publicKey
          case 'HPKE generateKeyPair':
            return impl.hpke.exportPublicKey((await impl.hpke.generateKeyPair()).publicKey)
          case 'HPKE seal':
            return (await impl.hpke.seal(recipient.publicKey, input, input)).enc
        }
      }
      const first = await generate()
      const second = await generate()
      expect(reads).toEqual([32, 32])
      expect(second).toEqual(first)
    },
  )
})

describe('nobleCryptoProvider ChaCha20-Poly1305 suite (ID 3)', () => {
  async function getChaChaImpl() {
    return await getImpl(CHACHA_SUITE_NAME, nobleCryptoProvider)
  }

  test('uses a 32-byte AEAD key', async () => {
    const impl = await getChaChaImpl()
    expect(impl.hpke.keyLength).toBe(32)
  })

  test('encryptAead produces ChaCha20-Poly1305 ciphertext, not AES-GCM', async () => {
    const impl = await getChaChaImpl()
    const key = new Uint8Array(32).fill(7)
    const nonce = new Uint8Array(12).fill(3)
    const aad = new TextEncoder().encode('suite 3 aad')
    const plaintext = new TextEncoder().encode('chacha test message')

    const ct = await impl.hpke.encryptAead(key, nonce, aad, plaintext)

    const expected = chacha20poly1305(key, nonce, aad).encrypt(plaintext)
    expect(ct).toEqual(expected)
    const aesCt = gcm(key, nonce, aad).encrypt(plaintext)
    expect(ct).not.toEqual(aesCt)

    const pt = await impl.hpke.decryptAead(key, nonce, aad, ct)
    expect(new TextDecoder().decode(pt)).toBe('chacha test message')
  })

  test('HPKE seal and open round-trip on suite 3', async () => {
    const impl = await getChaChaImpl()
    const kp = await impl.hpke.generateKeyPair()
    const plaintext = new TextEncoder().encode('hpke chacha message')
    const info = new TextEncoder().encode('suite 3 info')
    const aad = new TextEncoder().encode('suite 3 aad')

    const { ct, enc } = await impl.hpke.seal(kp.publicKey, plaintext, info, aad)
    const decrypted = await impl.hpke.open(kp.privateKey, enc, ct, info, aad)
    expect(new TextDecoder().decode(decrypted)).toBe('hpke chacha message')
  })

  test('group messaging round-trip on suite 3', async () => {
    const cipherSuite = await getChaChaImpl()
    const context: MlsContext = { cipherSuite, authService: unsafeTestingAuthenticationService }

    const alice = await generateKeyPackage({
      credential: makeCredential('alice'),
      cipherSuite,
    })
    let aliceState = await createGroup({
      context,
      groupId: new TextEncoder().encode('chacha-group'),
      keyPackage: alice.publicPackage,
      privateKeyPackage: alice.privatePackage,
    })

    const bob = await generateKeyPackage({
      credential: makeCredential('bob'),
      cipherSuite,
    })
    const addResult = await createCommit({
      context,
      state: aliceState,
      extraProposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bob.publicPackage } },
      ],
    })
    aliceState = addResult.newState

    const bobState = await joinGroup({
      context,
      welcome: requireWelcome(addResult.welcome).welcome,
      keyPackage: bob.publicPackage,
      privateKeys: bob.privatePackage,
      ratchetTree: aliceState.ratchetTree,
    })

    const { message: privateMessage } = await createApplicationMessage({
      context,
      state: aliceState,
      message: new TextEncoder().encode('hello over chacha'),
    })
    const result = await processMessage({
      context,
      state: bobState,
      message: privateMessage,
    })
    expect(result.kind).toBe('applicationMessage')
    if (result.kind === 'applicationMessage') {
      expect(new TextDecoder().decode(result.message)).toBe('hello over chacha')
    }
  })
})

describe('MLS signatures through a kokuin provider', () => {
  const message = new TextEncoder().encode('message')

  async function signatureOf(options?: NobleCryptoProviderOptions) {
    const impl = await createNobleCryptoProvider(options).getCiphersuiteImpl(1)
    return impl.signature
  }

  test('signs and verifies through the given provider', async () => {
    const sign = vi.fn(nobleCrypto.sign)
    const verify = vi.fn(nobleCrypto.verify)
    const signature = await signatureOf({ crypto: { ...nobleCrypto, sign, verify } })

    const { signKey, publicKey } = await signature.keygen()
    const signed = await signature.sign(signKey, message)

    expect(await signature.verify(publicKey, message, signed)).toBe(true)
    expect(sign).toHaveBeenCalledWith({ alg: 'EdDSA', privateKey: signKey, message })
    expect(verify).toHaveBeenCalledWith({ alg: 'EdDSA', signature: signed, message, publicKey })
  })

  test('refuses a small-order signature that lenient verification accepts for any message', async () => {
    const identityPoint = new Uint8Array(32)
    identityPoint[0] = 1
    const forged = new Uint8Array(64)
    forged[0] = 1
    const signature = await signatureOf()

    expect(ed25519.verify(forged, message, identityPoint)).toBe(true)
    expect(await signature.verify(identityPoint, message, forged)).toBe(false)
  })

  test('refuses a malformed signature without throwing', async () => {
    const signature = await signatureOf()
    const { publicKey } = await signature.keygen()

    expect(await signature.verify(publicKey, message, new Uint8Array(63))).toBe(false)
  })
})
