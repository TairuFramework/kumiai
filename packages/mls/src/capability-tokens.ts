import { CAPABILITY_DIGEST_PATTERN, capabilityDigest } from '@kokuin/capability'
import { b64uToJSON } from '@sozai/json'

import type { LeafBinding } from './device-proof.js'
import { LeafBindingError } from './errors.js'
import type { LedgerLogEntry } from './group-handle.js'
import type { DeviceValue } from './registry.js'

export type TokenSet = ReadonlyMap<string, string>

export type TokenLookup = { held: TokenSet; carried: TokenSet }

export type ResolveTokenParams = { digest: string; lookup: TokenLookup }

export type TokenClosureParams = ResolveTokenParams

export type AdvanceTokenSetParams = {
  held: TokenSet
  carried: TokenSet
  cited: ReadonlySet<string>
}

export type MissingTokensParams = { held: TokenSet; closure: Array<string>; source: TokenSet }

export function tokenSetOf(tokens: Array<string>): TokenSet {
  return new Map(tokens.map((token) => [capabilityDigest(token), token]))
}

export function resolveToken({ digest, lookup }: ResolveTokenParams): string {
  if (!CAPABILITY_DIGEST_PATTERN.test(digest)) throw new LeafBindingError('capability-invalid')
  const token = lookup.held.get(digest) ?? lookup.carried.get(digest)
  if (token === undefined) throw new LeafBindingError('capability-missing')
  if (capabilityDigest(token) !== digest) throw new LeafBindingError('capability-invalid')
  return token
}

export function tokenClosure({ digest, lookup }: TokenClosureParams): Array<string> {
  const token = resolveToken({ digest, lookup })
  const parts = token.split('.')
  const payload = parts[1]
  if (parts.length !== 3 || !parts[0] || !payload || !parts[2]) {
    throw new LeafBindingError('capability-invalid')
  }
  let claims: unknown
  try {
    claims = b64uToJSON(payload)
  } catch {
    // biome-ignore lint/style/useErrorCause: the parser's error quotes the input.
    throw new LeafBindingError('capability-invalid')
  }
  if (claims === null || typeof claims !== 'object' || Array.isArray(claims)) {
    throw new LeafBindingError('capability-invalid')
  }
  if (!('capDigest' in claims)) return [digest]
  if (typeof claims.capDigest !== 'string' || !CAPABILITY_DIGEST_PATTERN.test(claims.capDigest)) {
    throw new LeafBindingError('capability-invalid')
  }
  return [digest, claims.capDigest]
}

export function advanceTokenSet({ held, carried, cited }: AdvanceTokenSetParams): TokenSet {
  const lookup = { held, carried }
  const next = new Map<string, string>()
  for (const digest of cited) {
    for (const member of tokenClosure({ digest, lookup })) {
      next.set(member, resolveToken({ digest: member, lookup }))
    }
  }
  for (const [digest, token] of carried) {
    if (!next.has(digest) || capabilityDigest(token) !== digest) {
      throw new LeafBindingError('capability-invalid')
    }
  }
  return next
}

export function missingTokens({ held, closure, source }: MissingTokensParams): Array<string> {
  const digests = new Set(closure)
  return Array.from(source)
    .filter(([digest]) => digests.has(digest) && !held.has(digest))
    .map(([, token]) => token)
}

export type CitedTokenDigestsParams = { leaves: Array<LeafBinding>; ledger: Array<LedgerLogEntry> }

export function citedTokenDigests({
  leaves,
  ledger,
}: CitedTokenDigestsParams): ReadonlySet<string> {
  const cited = new Set<string>()
  for (const leaf of leaves) {
    if (leaf.capabilityDigest != null) cited.add(leaf.capabilityDigest)
    if (leaf.holderGrantDigest != null) cited.add(leaf.holderGrantDigest)
  }
  for (const {
    verified: { entry },
  } of ledger) {
    if (entry.type === 'kumiai.device')
      for (const digest of (entry.value as DeviceValue).survivors ?? []) cited.add(digest)
  }
  return cited
}

export function decodeCapabilityTokens(data: Uint8Array): Array<string> {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(data))
  } catch {
    // biome-ignore lint/style/useErrorCause: the parser's error quotes the input.
    throw new LeafBindingError('capability-invalid')
  }
  if (!Array.isArray(value) || !value.every((token) => typeof token === 'string'))
    throw new LeafBindingError('capability-invalid')
  return value
}

export function encodeCapabilityTokens(tokens: Array<string>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(tokens))
}
