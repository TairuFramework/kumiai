import { capabilityDigest } from '@kokuin/capability'
import type { ControllerBinding, TokenLookup } from '@kumiai/mls'
import { resolveToken, tokenClosure } from '@kumiai/mls'

const tokens = new Map<string, string>()

export function rememberToken(token: string): string {
  const digest = capabilityDigest(token)
  tokens.set(digest, token)
  return digest
}

export function fixtureLookup(): TokenLookup {
  return { held: tokens, carried: new Map() }
}

export function fixtureToken(digest: string | undefined): string {
  if (digest == null) throw new Error('Missing fixture digest')
  return resolveToken({ digest, lookup: fixtureLookup() })
}

export function bindingTokens(binding?: ControllerBinding): Array<string> {
  if (binding == null) return []
  const cited = [binding.capabilityDigest, binding.holderGrantDigest].filter(
    (digest): digest is string => digest != null,
  )
  return [
    ...new Set(cited.flatMap((digest) => tokenClosure({ digest, lookup: fixtureLookup() }))),
  ].map(fixtureToken)
}

export function fixtureOptions<T extends object>(
  options: T & {
    controller?: ControllerBinding
    binding?: ControllerBinding
    capabilityTokens?: Array<string>
  },
): T & { capabilityTokens: Array<string> } {
  return {
    ...options,
    capabilityTokens:
      options.capabilityTokens ?? bindingTokens(options.controller ?? options.binding),
  }
}
