import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import {
  type CryptoOptions,
  encodeMultibase,
  isVerifiedToken,
  multihashSHA256,
  normalizeDID,
  type SignedPayload,
  type SigningIdentity,
  stringifyToken,
  verifyToken,
} from '@kokuin/token'

import type { YieldOptions } from './types.js'

const textEncoder = new TextEncoder()
export const LEDGER_ENTRY_DIGEST_CACHE_SIZE = 4096
const LEDGER_ENTRY_DIGEST_CACHE = new Map<string, string>()

/** @internal */
export function ledgerEntryDigestCacheSize(): number {
  return LEDGER_ENTRY_DIGEST_CACHE.size
}

export type LedgerEntry<TValue = unknown> = {
  type: string
  groupID: string
  subject: string
  value: TValue
  ord?: string
}

export type VerifiedLedgerEntry<TValue = unknown> = {
  issuer: string
  entry: LedgerEntry<TValue>
}

export type SignLedgerEntryParams = YieldOptions & {
  identity: SigningIdentity
  entry: LedgerEntry
}

export async function signLedgerEntry({
  identity,
  entry,
  ...options
}: SignLedgerEntryParams): Promise<string> {
  const signed = await identity.signToken({
    payload: {
      type: entry.type,
      groupID: entry.groupID,
      subject: entry.subject,
      value: entry.value,
      ...(entry.ord === undefined ? {} : { ord: entry.ord }),
    },
    embedLongForm: true,
    yield: options.yield,
  })
  return stringifyToken(signed)
}

class ProviderFailure extends Error {}

const OBSERVED_PROVIDERS = new WeakMap<CryptoProvider, CryptoProvider>()

function observedProvider(crypto: CryptoProvider): CryptoProvider {
  let observed = OBSERVED_PROVIDERS.get(crypto)
  if (observed == null) {
    observed = {
      ...crypto,
      verify: async (item) => {
        try {
          return await crypto.verify(item)
        } catch (cause) {
          throw new ProviderFailure('Crypto provider failed', { cause })
        }
      },
      verifyBatch: async (items) => {
        try {
          return await crypto.verifyBatch(items)
        } catch (cause) {
          throw new ProviderFailure('Crypto provider failed', { cause })
        }
      },
    }
    OBSERVED_PROVIDERS.set(crypto, observed)
  }
  return observed
}

export type VerifyLedgerEntryParams = {
  token: string
} & CryptoOptions &
  YieldOptions

export async function verifyLedgerEntry<TValue = unknown>({
  token,
  ...options
}: VerifyLedgerEntryParams): Promise<VerifiedLedgerEntry<TValue> | null> {
  let verified: Awaited<ReturnType<typeof verifyToken<LedgerEntry<TValue>>>>
  try {
    verified = await verifyToken<LedgerEntry<TValue>>({
      ...options,
      crypto: observedProvider(options.crypto ?? nobleCrypto),
      token: token,
    })
  } catch (error) {
    if (error instanceof ProviderFailure) throw error.cause
    return null
  }
  if (!isVerifiedToken<SignedPayload & LedgerEntry<TValue>>(verified)) {
    return null
  }
  const { iss, type, groupID, subject, value, ord } = verified.payload
  if (
    typeof type !== 'string' ||
    typeof groupID !== 'string' ||
    typeof subject !== 'string' ||
    (ord !== undefined && typeof ord !== 'string')
  ) {
    return null
  }
  return {
    issuer: normalizeDID(iss),
    entry: { type, groupID, subject, value, ...(ord === undefined ? {} : { ord }) },
  }
}

export function ledgerEntryDigest(signedToken: string): string {
  const cached = LEDGER_ENTRY_DIGEST_CACHE.get(signedToken)
  if (cached != null) {
    LEDGER_ENTRY_DIGEST_CACHE.delete(signedToken)
    LEDGER_ENTRY_DIGEST_CACHE.set(signedToken, cached)
    return cached
  }
  const digest = encodeMultibase(multihashSHA256(textEncoder.encode(signedToken)))
  LEDGER_ENTRY_DIGEST_CACHE.set(signedToken, digest)
  if (LEDGER_ENTRY_DIGEST_CACHE.size > LEDGER_ENTRY_DIGEST_CACHE_SIZE) {
    const oldest = LEDGER_ENTRY_DIGEST_CACHE.keys().next().value
    if (oldest != null) LEDGER_ENTRY_DIGEST_CACHE.delete(oldest)
  }
  return digest
}
