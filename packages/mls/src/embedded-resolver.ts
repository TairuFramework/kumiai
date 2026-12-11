import {
  type ControllerLog,
  type ControllerResolver,
  createControllerResolver,
  digestOf,
  type SignedEvent,
} from '@kokuin/controller'
import {
  type CryptoOptions,
  type DIDMethodResolver,
  type DIDMethodResolverResolveMemberParams,
  normalizeDID,
} from '@kokuin/token'

import {
  asControllerLog,
  currentChainSegment,
  foldChain,
  hasChainRevoke,
} from './controller-log.js'
import type { ControllerHeadRef, ResolveControllerChain } from './credential.js'
import { LeafBindingError } from './errors.js'
import { type DeviceRegistry, denySetOf, recordedLogOf } from './registry.js'
import type { YieldOptions } from './types.js'

const EMPTY: ReadonlySet<string> = new Set()

export type PrefixRelationParams = {
  recorded: ControllerLog | undefined
  prefix: ReadonlyArray<SignedEvent>
}

export function prefixRelation({
  recorded,
  prefix,
}: PrefixRelationParams): 'contained' | 'ahead' | 'forked' | 'none' {
  const held = recorded?.chain.at(-1)
  const carried = prefix.at(-1)
  if (recorded == null || held == null || carried == null) return 'none'
  const carriedDigest = digestOf(carried.event)
  if (
    currentChainSegment(recorded.chain).some((signed) => digestOf(signed.event) === carriedDigest)
  )
    return 'contained'
  const heldDigest = digestOf(held.event)
  return currentChainSegment(prefix).some((signed) => digestOf(signed.event) === heldDigest)
    ? 'ahead'
    : 'forked'
}

export function createRegistryControllerResolver(
  params: CryptoOptions &
    YieldOptions & {
      controllerID: string
      prefix: ReadonlyArray<SignedEvent>
      registry?: DeviceRegistry
    },
): ControllerResolver {
  const controller = normalizeDID(params.controllerID)
  const recorded =
    params.registry == null ? undefined : recordedLogOf({ registry: params.registry, controller })
  const denied = params.registry == null ? EMPTY : denySetOf(params.registry)
  const prefix = asControllerLog(params.prefix)
  const resolverFor = (log: ControllerLog) => {
    return createControllerResolver({
      crypto: params.crypto,
      loadLog: async (did) =>
        normalizeDID(did) === controller && !hasChainRevoke(log.chain) ? log : undefined,
    })
  }
  const keys = resolverFor(prefix)
  const members = recorded == null ? keys : resolverFor(recorded)

  function view(keys: DIDMethodResolver, members: DIDMethodResolver): DIDMethodResolver {
    const { method, resolve, resolveHistoric, resolveAgreementKey } = keys
    return {
      method,
      resolve,
      resolveHistoric,
      resolveAgreementKey,
      async resolveDenySet(did: string): Promise<ReadonlySet<string>> {
        if (normalizeDID(did) !== controller) throw new Error(`Unknown DID: ${did}`)
        await members.resolveDenySet?.(did)
        return denied
      },
      ...(params.registry == null
        ? {}
        : {
            async resolveMember({ subject, member: query }: DIDMethodResolverResolveMemberParams) {
              if (normalizeDID(subject) !== controller) throw new Error(`Unknown DID: ${subject}`)
              if (prefixRelation({ recorded, prefix: params.prefix }) !== 'contained')
                throw new Error('Recorded controller log does not contain the leaf prefix')
              const member = await members.resolveMember?.({ subject, member: query })
              if (member == null) throw new Error('Controller member resolution is unavailable')
              return member
            },
          }),
    }
  }

  return {
    ...view(keys, members),
    frozen() {
      const frozenKeys = keys.frozen()
      return view(frozenKeys, members === keys ? frozenKeys : members.frozen())
    },
  }
}

export class ControllerHeadUnavailableError extends Error {
  get reason(): 'controller-head-unavailable' {
    return 'controller-head-unavailable'
  }

  constructor() {
    super('controller-head-unavailable')
    this.name = 'ControllerHeadUnavailableError'
  }
}

declare const controllerHeadCacheBrand: unique symbol
export type ControllerHeadCache = { [controllerHeadCacheBrand]: true }
const VERIFIED_HEADS = new WeakMap<ControllerHeadCache, Map<string, Array<SignedEvent>>>()

export function createControllerHeadCache(): ControllerHeadCache {
  const cache = Object.freeze({}) as ControllerHeadCache
  VERIFIED_HEADS.set(cache, new Map())
  return cache
}

export type ControllerHeadResolutionOptions = {
  resolveControllerChain?: ResolveControllerChain
  controllerHeadCache?: ControllerHeadCache
}

export type ResolveControllerHeadParams = CryptoOptions &
  YieldOptions &
  ControllerHeadResolutionOptions & {
    controllerID: string
    head: ControllerHeadRef
    registry?: DeviceRegistry
  }

export async function resolveControllerHead({
  controllerID,
  head,
  registry,
  resolveControllerChain,
  controllerHeadCache,
  ...options
}: ResolveControllerHeadParams): Promise<Array<SignedEvent>> {
  const controller = normalizeDID(controllerID)
  const key = JSON.stringify([controller, head.sequence, head.digest])
  const cache = controllerHeadCache == null ? undefined : VERIFIED_HEADS.get(controllerHeadCache)
  const cached = cache?.get(key)
  if (cached != null) return structuredClone(cached)
  const recorded = registry == null ? undefined : recordedLogOf({ registry, controller })
  const matches = (signed: SignedEvent) =>
    signed.event.s === head.sequence && digestOf(signed.event) === head.digest
  const chain = recorded?.chain.some(matches)
    ? recorded.chain
    : await resolveControllerChain?.({ controllerID: controller, head })
  if (chain == null) throw new ControllerHeadUnavailableError()
  const index = chain.findIndex(matches)
  if (index < 0) throw new LeafBindingError('controller-mismatch')
  const cut = currentChainSegment(chain.slice(0, index + 1))
  const folded = await foldChain({ did: controller, chain: cut, options })
  if (!folded.ok) throw new LeafBindingError('controller-mismatch')
  cache?.set(key, structuredClone(cut))
  return cut
}
