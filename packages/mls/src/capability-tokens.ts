import { CAPABILITY_DIGEST_PATTERN, capabilityDigest } from '@kokuin/capability'
import { b64uToJSON } from '@sozai/json'

import { LeafBindingError } from './errors.js'

export type TokenSet = ReadonlyMap<string, string>

export type TokenLookup = { held: TokenSet; carried: TokenSet }

export type ResolveTokenParams = { digest: string; lookup: TokenLookup }

export type TokenClosureParams = { digest: string; lookup: TokenLookup }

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
  let claims: unknown
  try {
    const parts = token.split('.')
    const payload = parts[1]
    if (parts.length !== 3 || !parts[0] || !payload || !parts[2]) {
      throw new LeafBindingError('capability-invalid')
    }
    claims = b64uToJSON(payload)
  } catch {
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
