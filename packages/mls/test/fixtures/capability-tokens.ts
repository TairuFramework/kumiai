import { capabilityDigest } from '@kokuin/capability'
import { toB64 } from '@sozai/codec'
import { makeCustomExtension } from 'ts-mls'

import { CAPABILITY_TOKENS_EXTENSION_TYPE } from '../../src/anchor.js'
import {
  encodeCapabilityTokens,
  resolveToken,
  type TokenLookup,
  tokenClosure,
} from '../../src/capability-tokens.js'
import type { ControllerBinding, ResolveControllerChain } from '../../src/credential.js'
import { parseMLSCredentialIdentity } from '../../src/credential.js'
import { fixtureResolveControllerChain } from './controller-head.js'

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
): T & { capabilityTokens: Array<string>; resolveControllerChain: ResolveControllerChain } {
  return {
    resolveControllerChain: fixtureResolveControllerChain,
    ...options,
    capabilityTokens:
      options.capabilityTokens ?? bindingTokens(options.controller ?? options.binding),
  }
}

export function rememberRawToken(token: string): string {
  rememberToken(token)
  return token
}

export function fixtureTokenExtensions(
  credential: import('ts-mls').Credential,
): Array<import('ts-mls').CustomExtension> {
  if (!('identity' in credential)) return []
  const binding = parseMLSCredentialIdentity(credential.identity).controller
  return [
    makeCustomExtension({
      extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
      extensionData: encodeCapabilityTokens(bindingTokens(binding)),
    }),
  ]
}

const commitTokens = new Map<string, Array<string>>()

export function rememberCommitTokens(message: Uint8Array, carried: Array<string>): void {
  commitTokens.set(toB64(message), carried)
}

export function fixtureCarriedTokens(message: Uint8Array): Array<string> {
  return commitTokens.get(toB64(message)) ?? []
}
