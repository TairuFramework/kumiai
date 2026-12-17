import { capabilityDigest } from '@kokuin/capability'
import { stringifyToken } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import {
  advanceTokenSet,
  missingTokens,
  resolveToken,
  tokenClosure,
  tokenSetOf,
} from '../src/capability-tokens.js'
import { LeafBindingError } from '../src/errors.js'
import { createSigningIdentity } from './fixtures/device.js'

const signer = await createSigningIdentity({ privateKey: new Uint8Array(32).fill(61) })

async function signedToken(claims: Record<string, unknown> = {}): Promise<string> {
  return stringifyToken(
    await signer.signAuthorityToken({
      embedLongForm: true,
      payload: {
        sub: signer.id,
        aud: signer.id,
        act: 'authenticate',
        res: 'kumiai/mls-leaf',
        iat: 2000,
        exp: 3000,
        ...claims,
      },
    }),
  )
}

describe('capability token sets', () => {
  test('keys tokens by digest and deduplicates them', async () => {
    const token = await signedToken()
    expect(tokenSetOf([token, token])).toEqual(new Map([[capabilityDigest(token), token]]))
    expect(tokenSetOf([]).size).toBe(0)
  })

  test.each(['held', 'carried'] as const)('resolves a %s token', async (location) => {
    const token = await signedToken()
    const lookup = { held: tokenSetOf([]), carried: tokenSetOf([]) }
    lookup[location] = tokenSetOf([token])
    expect(resolveToken({ digest: capabilityDigest(token), lookup })).toBe(token)
  })

  test('rejects a missing token', () => {
    expect(() =>
      resolveToken({
        digest: capabilityDigest('absent'),
        lookup: { held: tokenSetOf([]), carried: tokenSetOf([]) },
      }),
    ).toThrow(new LeafBindingError('capability-missing'))
  })

  test.each(['held', 'carried'] as const)('rejects a mismatched %s token', async (location) => {
    const token = await signedToken()
    const digest = capabilityDigest('another token')
    const lookup = { held: tokenSetOf([]), carried: tokenSetOf([]) }
    lookup[location] = new Map([[digest, token]])
    expect(() => resolveToken({ digest, lookup })).toThrow(
      new LeafBindingError('capability-invalid'),
    )
  })

  test('rejects an invalid digest before lookup', () => {
    expect(() =>
      resolveToken({ digest: 'ABC', lookup: { held: tokenSetOf([]), carried: tokenSetOf([]) } }),
    ).toThrow(new LeafBindingError('capability-invalid'))
  })

  test('returns a grant closure and a leaf closure with its parent digest', async () => {
    const grant = await signedToken()
    const grantDigest = capabilityDigest(grant)
    const leaf = await signedToken({ capDigest: grantDigest })
    const leafDigest = capabilityDigest(leaf)
    const lookup = { held: tokenSetOf([grant]), carried: tokenSetOf([leaf]) }
    expect(tokenClosure({ digest: grantDigest, lookup })).toEqual([grantDigest])
    expect(tokenClosure({ digest: leafDigest, lookup })).toEqual([leafDigest, grantDigest])
  })

  test('retains exactly cited closures and leaves input sets unchanged', async () => {
    const grant = await signedToken()
    const grantDigest = capabilityDigest(grant)
    const retained = await signedToken({ iat: 2100 })
    const dropped = await signedToken({ iat: 2200 })
    const leaf = await signedToken({ capDigest: grantDigest })
    const held = tokenSetOf([grant, retained, dropped])
    const carried = tokenSetOf([leaf])
    expect(
      advanceTokenSet({
        held,
        carried,
        cited: new Set([capabilityDigest(retained), capabilityDigest(leaf)]),
      }),
    ).toEqual(tokenSetOf([retained, leaf, grant]))
    expect(held).toEqual(tokenSetOf([grant, retained, dropped]))
    expect(carried).toEqual(tokenSetOf([leaf]))
    expect(advanceTokenSet({ held, carried: tokenSetOf([]), cited: new Set() }).size).toBe(0)
  })

  test.each(['ABC', null, 1, ['a'.repeat(64)]])(
    'rejects an invalid parent claim %j',
    async (capDigest) => {
      const leaf = await signedToken({ capDigest })
      expect(() =>
        tokenClosure({
          digest: capabilityDigest(leaf),
          lookup: { held: tokenSetOf([leaf]), carried: tokenSetOf([]) },
        }),
      ).toThrow(new LeafBindingError('capability-invalid'))
    },
  )

  test('keeps closure depth at one', async () => {
    const ancestorDigest = capabilityDigest('ancestor')
    const parent = await signedToken({ capDigest: ancestorDigest })
    const parentDigest = capabilityDigest(parent)
    const leaf = await signedToken({ capDigest: parentDigest })
    const leafDigest = capabilityDigest(leaf)
    expect(
      advanceTokenSet({
        held: tokenSetOf([leaf, parent]),
        carried: tokenSetOf([]),
        cited: new Set([leafDigest]),
      }),
    ).toEqual(tokenSetOf([leaf, parent]))
  })

  test('rejects a corrupt carried entry even when the valid token is held', async () => {
    const token = await signedToken()
    const other = await signedToken({ iat: 2100 })
    const digest = capabilityDigest(token)
    expect(() =>
      advanceTokenSet({
        held: tokenSetOf([token]),
        carried: new Map([[digest, other]]),
        cited: new Set([digest]),
      }),
    ).toThrow(new LeafBindingError('capability-invalid'))
  })

  test('rejects carried tokens outside the cited closures', async () => {
    const token = await signedToken()
    expect(() =>
      advanceTokenSet({ held: tokenSetOf([]), carried: tokenSetOf([token]), cited: new Set() }),
    ).toThrow(new LeafBindingError('capability-invalid'))
  })

  test('rejects a missing parent and a carried parent stored under the wrong digest', async () => {
    const grant = await signedToken()
    const grantDigest = capabilityDigest(grant)
    const leaf = await signedToken({ capDigest: grantDigest })
    const held = tokenSetOf([leaf])
    const cited = new Set([capabilityDigest(leaf)])
    expect(() => advanceTokenSet({ held, carried: tokenSetOf([]), cited })).toThrow(
      new LeafBindingError('capability-missing'),
    )
    expect(() => advanceTokenSet({ held, carried: new Map([[grantDigest, leaf]]), cited })).toThrow(
      new LeafBindingError('capability-invalid'),
    )
  })

  test('returns only closure tokens the sender does not hold', async () => {
    const grant = await signedToken()
    const leaf = await signedToken({ capDigest: capabilityDigest(grant) })
    const other = await signedToken({ iat: 2100 })
    expect(
      missingTokens({
        held: tokenSetOf([grant]),
        closure: [capabilityDigest(leaf), capabilityDigest(grant)],
        source: tokenSetOf([grant, leaf, other]),
      }),
    ).toEqual([leaf])
  })
})
