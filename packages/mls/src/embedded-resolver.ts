import {
  ControllerFoldScope,
  type ControllerLog,
  type ControllerResolver,
  createControllerResolver,
  digestOf,
  type FoldLogParams,
  type FoldResult,
  isCanonicalizable,
  isControllerLog,
  type SignedEvent,
} from '@kokuin/controller'
import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import {
  type CryptoOptions,
  type DIDMethodResolver,
  type DIDMethodResolverResolveMemberParams,
  normalizeDID,
} from '@kokuin/token'
import { CodedError } from '@sozai/error'

import {
  asControllerLog,
  currentChainSegment,
  foldChain,
  hasChainRevoke,
} from './controller-log.js'
import type { ControllerHeadRef, ResolveControllerChain } from './credential.js'
import { MLSErrors } from './error-registry.js'
import { LeafBindingError } from './errors.js'
import { recordedProjectionFold } from './recorded-fold.js'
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
  params: ControllerHeadResolutionOptions &
    CryptoOptions &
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
      foldScope: params.controllerHeadCache,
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

export class ControllerHeadUnavailableError extends CodedError {
  constructor() {
    super(
      MLSErrors.params('CONTROLLER_HEAD_UNAVAILABLE', { message: 'controller-head-unavailable' }),
    )
    this.name = 'ControllerHeadUnavailableError'
  }
}

type HeadAnswerParams = {
  controllerID: string
  head: ControllerHeadRef
  resolveControllerChain?: ResolveControllerChain
}

type RememberHeadAnswerParams = HeadAnswerParams & { chain: Array<SignedEvent>; supplied?: true }

type RecordedVerification = {
  digest: string
  did: string
  log: ControllerLog
  crypto: CryptoProvider
  result: FoldResult
}

export class ControllerHeadCache extends ControllerFoldScope {
  #recorded = new Map<string, RecordedVerification>()
  #chainSources: Array<Array<SignedEvent>> = []

  addChainSource(chain: ReadonlyArray<SignedEvent>): void {
    this.#chainSources.push(structuredClone([...chain]))
  }

  chainSources(): ReadonlyArray<ReadonlyArray<SignedEvent>> {
    return this.#chainSources
  }

  rememberRecordedFold(params: RecordedVerification): void {
    const recorded = this.#recorded.get(params.did)
    if (recorded?.crypto === params.crypto && recorded.digest === params.digest) return
    this.#recorded.set(params.did, {
      ...params,
      log: structuredClone(params.log),
      result: structuredClone(params.result),
    })
  }

  override async fold(params: FoldLogParams): Promise<FoldResult> {
    if (!isControllerLog(params.input) || !isCanonicalizable({ value: params.input }))
      return super.fold(params)
    const recorded = this.#recorded.get(params.did)
    if (recorded?.crypto === (params.crypto ?? nobleCrypto) && recorded.result.ok) {
      const inputDigest = digestOf(params.input)
      if (inputDigest === recorded.digest) return structuredClone(recorded.result)
      if (params.input.events.length === 0) {
        const last = params.input.chain.at(-1)?.event
        if (last == null) return super.fold(params)
        const lastDigest = digestOf(last)
        const index = recorded.log.chain.findIndex(({ event }) => digestOf(event) === lastDigest)
        const cut = currentChainSegment(recorded.log.chain.slice(0, index + 1))
        const states = recorded.result.states
          .slice(0, index + 1)
          .filter((state, position) => position === 0 || state.gen === last?.g)
        const head = states.at(-1)
        if (
          head != null &&
          states.length === cut.length &&
          states.every((state, position) => state.digest === digestOf(cut[position]?.event)) &&
          inputDigest === digestOf(asControllerLog(cut))
        ) {
          return structuredClone({ ok: true, states, head, applied: [], pending: 0, rejected: 0 })
        }
      }
    }
    return super.fold(params)
  }

  #verifiedSources = new Map<string, Array<SignedEvent>>()

  verifiedChains(): Array<Array<SignedEvent>> {
    return structuredClone([...this.#verifiedSources.values()])
  }

  #answers = new Map<ResolveControllerChain | undefined, Map<string, Array<SignedEvent>>>()

  #lookups = new Map<ResolveControllerChain, Map<string, Promise<Array<SignedEvent> | null>>>()

  loadAnswer({
    controllerID,
    head,
    resolveControllerChain,
  }: HeadAnswerParams): Promise<Array<SignedEvent> | null> {
    if (resolveControllerChain == null) return Promise.resolve(null)
    const key = JSON.stringify([controllerID, head.sequence, head.digest])
    let lookups = this.#lookups.get(resolveControllerChain)
    if (lookups == null) {
      lookups = new Map()
      this.#lookups.set(resolveControllerChain, lookups)
    }
    let pending = lookups.get(key)
    if (pending == null) {
      pending = Promise.resolve()
        .then(() => resolveControllerChain({ controllerID, head }))
        .then((chain) => structuredClone(chain))
      lookups.set(key, pending)
    }
    return pending
  }

  releaseAnswer({
    controllerID,
    head,
    resolveControllerChain,
    pending,
  }: HeadAnswerParams & { pending: Promise<Array<SignedEvent> | null> }): void {
    if (resolveControllerChain == null) return
    const key = JSON.stringify([controllerID, head.sequence, head.digest])
    const lookups = this.#lookups.get(resolveControllerChain)
    if (lookups?.get(key) === pending) lookups.delete(key)
  }

  answer({
    controllerID,
    head,
    resolveControllerChain,
  }: HeadAnswerParams): Array<SignedEvent> | undefined {
    const key = JSON.stringify([controllerID, head.sequence, head.digest])
    const chain = this.#answers.get(resolveControllerChain)?.get(key)
    return chain == null ? undefined : structuredClone(chain)
  }

  remember({
    controllerID,
    head,
    resolveControllerChain,
    chain,
    supplied,
  }: RememberHeadAnswerParams): void {
    const key = JSON.stringify([controllerID, head.sequence, head.digest])
    let answers = this.#answers.get(resolveControllerChain)
    if (answers == null) {
      answers = new Map()
      this.#answers.set(resolveControllerChain, answers)
    }
    answers.set(key, structuredClone(chain))
    if (supplied) this.#verifiedSources.set(key, structuredClone(chain))
  }
}

export function createControllerHeadCache(): ControllerHeadCache {
  return new ControllerHeadCache()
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
  controllerHeadCache = createControllerHeadCache(),
  ...options
}: ResolveControllerHeadParams): Promise<Array<SignedEvent>> {
  const controller = normalizeDID(controllerID)
  const recorded = registry == null ? undefined : recordedLogOf({ registry, controller })
  const matches = (signed: SignedEvent) =>
    signed.event.s === head.sequence && digestOf(signed.event) === head.digest
  const answerParams = { controllerID: controller, head, resolveControllerChain }
  const fromRecorded = recorded?.chain.some(matches) === true
  let supplied: Array<SignedEvent> | undefined
  if (!fromRecorded) {
    for (const source of controllerHeadCache.chainSources()) {
      const index = source.findIndex(matches)
      if (index < 0) continue
      const cut = structuredClone(currentChainSegment(source.slice(0, index + 1)))
      const folded = await foldChain({
        did: controller,
        chain: cut,
        options: { ...options, controllerHeadCache },
      })
      if (folded.ok) {
        supplied = cut
        break
      }
    }
  }
  let pending: Promise<Array<SignedEvent> | null> | undefined
  try {
    let chain = fromRecorded
      ? recorded.chain
      : (supplied ?? controllerHeadCache.answer(answerParams))
    if (chain == null) {
      pending = controllerHeadCache.loadAnswer(answerParams)
      chain = (await pending) ?? undefined
    }
    if (chain == null) throw new ControllerHeadUnavailableError()
    const index = chain.findIndex(matches)
    if (index < 0) throw new LeafBindingError('controller-mismatch')
    if (fromRecorded) {
      const folded = await recordedProjectionFold({
        controller,
        projection: registry?.controllers.get(controller),
        options: { ...options, controllerHeadCache },
      })
      if (!folded?.ok) throw new LeafBindingError('controller-mismatch')
    }
    const cut = structuredClone(currentChainSegment(chain.slice(0, index + 1)))
    const folded = await foldChain({
      did: controller,
      chain: cut,
      options: { ...options, controllerHeadCache },
    })
    if (!folded.ok) throw new LeafBindingError('controller-mismatch')
    controllerHeadCache?.remember({
      ...answerParams,
      chain: cut,
      ...(supplied == null ? {} : { supplied: true }),
    })
    return structuredClone(cut)
  } finally {
    if (pending != null) controllerHeadCache.releaseAnswer({ ...answerParams, pending })
  }
}
