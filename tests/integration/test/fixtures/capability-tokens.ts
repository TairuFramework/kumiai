import { capabilityDigest } from '@kokuin/capability'
import type { ControllerBinding, ResolveControllerChain, TokenLookup } from '@kumiai/mls'
import { resolveToken, tokenClosure } from '@kumiai/mls'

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

import type { GroupOptions } from '@kumiai/mls'
import { parseMLSCredentialIdentity } from '@kumiai/mls'
import type { RecoveryBinding, RecoveryBindingRequest } from '@kumiai/mls-rpc'
import type { ClientState } from 'ts-mls'
import { isDefaultCredential, nodeTypes } from 'ts-mls'

export function fixtureRecoveryBinding(
  host: ((request: RecoveryBindingRequest) => Promise<ControllerBinding | null>) | undefined,
): RecoveryBinding | undefined {
  if (host == null) return undefined
  return async (request) => {
    const binding = await host(request)
    return binding == null ? null : { binding, capabilityTokens: bindingTokens(binding) }
  }
}

export function fixtureExternalOptions<T extends object>(
  params: T & { controller?: ControllerBinding; options?: GroupOptions },
): T & { options: GroupOptions & { capabilityTokens: Array<string> } } {
  return {
    ...params,
    options: {
      ...params.options,
      capabilityTokens: params.options?.capabilityTokens ?? bindingTokens(params.controller),
    },
  }
}

type RenewableAuthor = {
  peer: { state: ClientState }
  renew(
    binding: ControllerBinding,
    entries?: Array<string>,
    capabilityTokens?: Array<string>,
  ): Promise<unknown>
}

export async function renewAuthor(
  author: RenewableAuthor,
  binding: ControllerBinding,
  entries: Array<string> = [],
): Promise<void> {
  const state = author.peer.state
  const tokens = state.ratchetTree.flatMap((node, index) => {
    if (
      index === state.privatePath.leafIndex * 2 ||
      node?.nodeType !== nodeTypes.leaf ||
      !isDefaultCredential(node.leaf.credential) ||
      node.leaf.credential.credentialType !== 1
    )
      return []
    return bindingTokens(parseMLSCredentialIdentity(node.leaf.credential.identity).controller)
  })
  await author.renew(binding, entries, [...new Set([...bindingTokens(binding), ...tokens])])
}
