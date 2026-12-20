import { createUnsignedToken, normalizeDID, stringifyToken } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import {
  LEDGER_ENTRY_DIGEST_CACHE_SIZE,
  type LedgerEntry,
  ledgerEntryDigest,
  ledgerEntryDigestCacheSize,
  signLedgerEntry,
  type VerifiedLedgerEntry,
  verifyLedgerEntry,
} from '../src/ledger.js'
import { createFixtureIdentity } from './fixtures/device.js'

async function createSigner() {
  return await createFixtureIdentity({})
}

function keepForGroup<TValue>(
  entries: Array<VerifiedLedgerEntry<TValue>>,
  groupID: string,
): Array<VerifiedLedgerEntry<TValue>> {
  return entries.filter((verified) => verified.entry.groupID === groupID)
}

describe('signLedgerEntry / verifyLedgerEntry', () => {
  test('round trip: verify recovers issuer and the full entry, without ord', async () => {
    const signer = await createSigner()
    const entry: LedgerEntry<string> = {
      type: 'kumiai.role',
      groupID: 'A',
      subject: 'did:example:subject',
      value: 'admin',
    }

    const token = await signLedgerEntry({ identity: signer, entry })
    const verified = await verifyLedgerEntry<string>({ token })

    expect(verified).not.toBeNull()
    expect(verified?.issuer).toBe(normalizeDID(signer.id))
    expect(verified?.entry).toEqual(entry)
    expect(verified?.entry).not.toHaveProperty('ord')
  })

  test('round trip: an entry carrying ord recovers ord too', async () => {
    const signer = await createSigner()
    const entry: LedgerEntry<{ level: number }> = {
      type: 'kumiai.role',
      groupID: 'A',
      subject: 'did:example:subject',
      value: { level: 2 },
      ord: '2026-07-10T00:00:00Z:0001',
    }

    const token = await signLedgerEntry({ identity: signer, entry })
    const verified = await verifyLedgerEntry<{ level: number }>({ token })

    expect(verified).not.toBeNull()
    expect(verified?.issuer).toBe(normalizeDID(signer.id))
    expect(verified?.entry).toEqual(entry)
    expect(verified?.entry.ord).toBe('2026-07-10T00:00:00Z:0001')
  })

  test('the replay drop: a group-A entry is dropped when folding group B, kept for A', async () => {
    const mallory = await createSigner()
    const entry: LedgerEntry<string> = {
      type: 'kumiai.role',
      groupID: 'A',
      subject: 'did:mallory',
      value: 'admin',
    }

    const token = await signLedgerEntry({ identity: mallory, entry })

    const verifiedForA = await verifyLedgerEntry<string>({ token })
    const verifiedForB = await verifyLedgerEntry<string>({ token })
    expect(verifiedForA).not.toBeNull()
    expect(verifiedForB).not.toBeNull()
    if (verifiedForA == null || verifiedForB == null) throw new Error('expected verified entries')

    expect(ledgerEntryDigest(token)).toBe(ledgerEntryDigest(token))

    expect(keepForGroup([verifiedForB], 'B')).toHaveLength(0)
    expect(keepForGroup([verifiedForA], 'A')).toEqual([verifiedForA])
  })

  test('returns null, never throws, on a non-token string', async () => {
    await expect(verifyLedgerEntry({ token: 'not-a-token' })).resolves.toBeNull()
  })

  test('returns null, never throws, on an alg:none forged token', async () => {
    const forged = stringifyToken(
      createUnsignedToken({
        payload: {
          iss: 'did:example:mallory',
          type: 'kumiai.role',
          groupID: 'A',
          subject: 'did:mallory',
          value: 'admin',
        },
      }),
    )
    await expect(verifyLedgerEntry({ token: forged })).resolves.toBeNull()

    const wellFormedAlgNone = `${forged}.QQ`
    await expect(verifyLedgerEntry({ token: wellFormedAlgNone })).resolves.toBeNull()
  })

  test('returns null on a signed token whose payload omits groupID', async () => {
    const signer = await createSigner()
    const signed = await signer.signAuthorityToken({
      payload: { type: 'kumiai.role', subject: 'did:example:subject', value: 'admin' },
      embedLongForm: true,
    })
    await expect(verifyLedgerEntry({ token: stringifyToken(signed) })).resolves.toBeNull()
  })

  test('returns null on a signed token whose groupID is not a string', async () => {
    const signer = await createSigner()
    const signed = await signer.signAuthorityToken({
      payload: {
        type: 'kumiai.role',
        groupID: 123,
        subject: 'did:example:subject',
        value: 'admin',
      },
      embedLongForm: true,
    })
    await expect(verifyLedgerEntry({ token: stringifyToken(signed) })).resolves.toBeNull()
  })

  test('returns null on a signed token whose type is missing', async () => {
    const signer = await createSigner()
    const signed = await signer.signAuthorityToken({
      payload: { groupID: 'A', subject: 'did:example:subject', value: 'admin' },
      embedLongForm: true,
    })
    await expect(verifyLedgerEntry({ token: stringifyToken(signed) })).resolves.toBeNull()
  })

  test('returns null on a signed token whose ord is not a string', async () => {
    const signer = await createSigner()
    const signed = await signer.signAuthorityToken({
      payload: {
        type: 'kumiai.role',
        groupID: 'A',
        subject: 'did:example:subject',
        value: 'admin',
        ord: 7,
      },
      embedLongForm: true,
    })
    await expect(verifyLedgerEntry({ token: stringifyToken(signed) })).resolves.toBeNull()
  })

  test('tamper: flipping one byte of the token makes verification return null', async () => {
    const signer = await createSigner()
    const token = await signLedgerEntry({
      identity: signer,
      entry: {
        type: 'kumiai.role',
        groupID: 'A',
        subject: 'did:example:subject',
        value: 'admin',
      },
    })

    const signatureStart = token.lastIndexOf('.') + 1
    const original = token[signatureStart]
    const flipped = `${token.slice(0, signatureStart)}${original === 'A' ? 'B' : 'A'}${token.slice(signatureStart + 1)}`
    expect(flipped).not.toBe(token)

    await expect(verifyLedgerEntry({ token: flipped })).resolves.toBeNull()
  })
})

describe('ledgerEntryDigest', () => {
  test('is deterministic for the same token string', async () => {
    const signer = await createSigner()
    const token = await signLedgerEntry({
      identity: signer,
      entry: {
        type: 'kumiai.role',
        groupID: 'A',
        subject: 'did:example:subject',
        value: 'admin',
      },
    })
    expect(ledgerEntryDigest(token)).toBe(ledgerEntryDigest(token))
  })

  test('differs for two different tokens', async () => {
    const signer = await createSigner()
    const tokenA = await signLedgerEntry({
      identity: signer,
      entry: {
        type: 'kumiai.role',
        groupID: 'A',
        subject: 'did:example:subject',
        value: 'admin',
      },
    })
    const tokenB = await signLedgerEntry({
      identity: signer,
      entry: {
        type: 'kumiai.role',
        groupID: 'B',
        subject: 'did:example:subject',
        value: 'admin',
      },
    })
    expect(ledgerEntryDigest(tokenA)).not.toBe(ledgerEntryDigest(tokenB))
  })

  test('keeps its cache within the exported bound', () => {
    for (let index = 0; index <= LEDGER_ENTRY_DIGEST_CACHE_SIZE; index++) {
      ledgerEntryDigest(`token-${index}`)
    }
    expect(ledgerEntryDigestCacheSize()).toBe(LEDGER_ENTRY_DIGEST_CACHE_SIZE)
  })
})
