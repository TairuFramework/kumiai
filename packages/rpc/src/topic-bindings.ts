import { normalizeDID } from '@kokuin/token'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import { getHubErrorReason } from '@kumiai/hub-protocol'
import type { HubChainCapability, LogHub } from '@kumiai/hub-tunnel'
import { createKeyedQueue, onAbort } from '@sozai/async'
import { fromB64U } from '@sozai/codec'
import { EventEmitter, type EventsSource } from '@sozai/event'
import { getLogger } from '@sozai/log'

import { RollbackSuspectedError } from './adoption-errors.js'
import type { ProvedPosition } from './adoption-types.js'
import type { AppCursorKey } from './app-cursor.js'
import type { PendingAppFrame } from './crypto.js'
import { HubActivationError } from './errors.js'
import type { HubGroupIdentity } from './hub-activation.js'
import type { HubProofManager } from './hub-proof.js'
import { createTopicResolver } from './topic-resolver.js'

const logger = getLogger(['kumiai', 'rpc'])

export type TopicBindingsEvents = { rollbackSuspected: ProvedPosition }
export type TopicBindings = {
  events: EventsSource<TopicBindingsEvents>
  prepare(params: { tag: string; historical: boolean }): Promise<'bound' | 'empty'>
  guard(topicID: string): Promise<void>
  acknowledge(params: { topicID: string; audience: string; chainID: string }): void
  guardRestored(records: Array<PendingAppFrame>): Promise<void>
  forget(topicID: string): void
  drained(): Promise<void>
}
type Scope = {
  chain: HubChainCapability
  audience: string
  nodeID: string
  epoch: number
  revision: number
}
type Confirmation = { scope: Scope; isBound: boolean }
export type TopicBindingsParams = {
  source: string
  identity: HubGroupIdentity
  hub: LogHub
  proofs: HubProofManager
  localDID: string
  installedStatus: () => Promise<ChainNodeStatus>
  loadTrustedCursor: (key: AppCursorKey) => Promise<string | null>
  onRefusal?: () => void
  signal: AbortSignal
}

function isSameScope(a: Scope, b: Scope): boolean {
  return (
    a.chain === b.chain &&
    a.audience === b.audience &&
    a.nodeID === b.nodeID &&
    a.epoch === b.epoch &&
    a.revision === b.revision
  )
}

export function createTopicBindings(params: TopicBindingsParams): TopicBindings {
  const { source, hub, proofs, signal } = params
  const identity = structuredClone(params.identity)
  const notices = new EventEmitter<TopicBindingsEvents>({ logger })
  const resolver = createTopicResolver({ chainID: fromB64U(identity.chainID) })
  const known = new Set<string>()
  const loaded = new Set<string>()
  const evidence = new Map<string, ProvedPosition>()
  const queue = createKeyedQueue<string>()
  const work = new Set<Promise<unknown>>()
  const confirmations = new Map<string, Confirmation>()
  const forget = (topicID: string) => {
    confirmations.delete(topicID)
  }
  const events = hub.events
  if (events != null && !signal.aborted)
    onAbort(
      signal,
      events.on('status', (event) => {
        if (event.type === 'subscriptionFailed') forget(event.topicID)
      }),
    )
  const fail = (cause: string): never => {
    throw new HubActivationError({ phase: 'binding', cause })
  }
  const bindingKey = (topicID: string, audience: string) =>
    JSON.stringify([source, audience, identity.chainID, topicID])
  const track = <TResult>(operation: () => Promise<TResult>): Promise<TResult> => {
    const pending = operation()
    work.add(pending)
    void pending.then(
      () => work.delete(pending),
      () => work.delete(pending),
    )
    return pending
  }
  const run = (options: {
    topicID: string
    tag?: string
    historical: boolean
    canReuse: boolean
  }): Promise<'bound' | 'empty'> =>
    track(() =>
      queue.run(options.topicID, async () => {
        signal.throwIfAborted()
        const chain = hub.chain
        if (chain == null || !chain.audience) return fail('Missing authenticated chain capability')
        const audience = normalizeDID(chain.audience)
        const position = await proofs.position()
        const check = async () => {
          signal.throwIfAborted()
          if (hub.chain !== chain || normalizeDID(chain.audience) !== audience)
            fail('Binding context changed')
          const current = await proofs.position()
          signal.throwIfAborted()
          if (
            hub.chain !== chain ||
            normalizeDID(chain.audience) !== audience ||
            current.audience !== audience ||
            current.chainID !== identity.chainID ||
            current.nodeID !== position.nodeID ||
            current.epoch !== position.epoch
          )
            fail('Installed binding position changed')
        }
        await check()
        const revision = proofs.revision()
        const scope: Scope | undefined =
          events == null || hub.events !== events || revision == null
            ? undefined
            : { chain, audience, nodeID: position.nodeID, epoch: position.epoch, revision }
        const previous = confirmations.get(options.topicID)
        if (
          options.canReuse &&
          scope != null &&
          previous?.isBound &&
          isSameScope(previous.scope, scope)
        )
          return 'bound'
        forget(options.topicID)
        await hub.connectionGate?.ready()
        await check()
        await proofs.checkedInfo()
        await check()
        const key: AppCursorKey = {
          source,
          topicID: options.topicID,
          authority: { audience, chainID: identity.chainID, nodeID: position.nodeID },
        }
        const keyID = JSON.stringify([
          source,
          options.topicID,
          audience,
          identity.chainID,
          position.nodeID,
        ])
        const knownID = bindingKey(options.topicID, audience)
        if (!loaded.has(keyID)) {
          const cursor = await params.loadTrustedCursor(key)
          await check()
          if (cursor != null) evidence.set(knownID, position)
          loaded.add(keyID)
        }
        const subscribe = async () => {
          const confirmation = scope == null ? undefined : { scope, isBound: false }
          if (confirmation != null) confirmations.set(options.topicID, confirmation)
          await hub.subscribe({
            subscriberDID: params.localDID,
            topicID: options.topicID,
            requireBound: identity.chainID,
          })
          await check()
          known.add(knownID)
          evidence.set(knownID, position)
          if (confirmation != null && proofs.revision() === confirmation.scope.revision)
            confirmation.isBound = true
        }
        try {
          await subscribe()
          return 'bound'
        } catch (error) {
          await check()
          if (getHubErrorReason(error) !== 'TOPIC_NOT_BOUND') throw error
          const saved = evidence.get(knownID)
          if (saved != null || known.has(knownID)) {
            const proved = saved ?? position
            notices.fire('rollbackSuspected', proved)
            const rollback = new RollbackSuspectedError(proved)
            rollback.cause = error
            throw rollback
          }
          if (options.tag === identity.commitTag || options.tag === identity.rendezvousTag)
            throw error
          if (options.historical || options.tag == null) {
            if (options.tag == null) throw error
            return 'empty'
          }
        }
        const status = await params.installedStatus()
        await check()
        if (status.nodeID !== position.nodeID || status.state !== 'live')
          return fail('Installed node cannot bind')
        await proofs.epochProof()
        await check()
        if (options.tag == null) return fail('Missing binding tag')
        const result = await chain
          .bind({ chainID: identity.chainID, tags: [options.tag] })
          .catch(async (error: unknown) => {
            await check()
            const reason = getHubErrorReason(error)
            if (reason === 'STALE_EPOCH' || reason === 'SUPERSEDED') params.onRefusal?.()
            throw error
          })
        await check()
        if (result.topicIDs.length !== 1 || result.topicIDs[0] !== options.topicID)
          return fail('Binding returned a different topic')
        known.add(knownID)
        evidence.set(knownID, position)
        await subscribe()
        return 'bound'
      }),
    )
  const guard = async (topicID: string): Promise<void> => {
    await run({ topicID, historical: true, canReuse: false })
  }
  return {
    events: notices,
    prepare: ({ tag, historical }) =>
      run({ topicID: resolver.resolve(tag), tag, historical, canReuse: true }),
    guard,
    acknowledge: ({ topicID, audience, chainID }) => {
      signal.throwIfAborted()
      if (
        chainID !== identity.chainID ||
        hub.chain == null ||
        normalizeDID(hub.chain.audience) !== audience
      )
        fail('Binding acknowledgement authority differs')
      known.add(bindingKey(topicID, audience))
    },
    guardRestored: async (records) => {
      for (const topicID of new Set(records.map((record) => record.frame.topicID))) {
        const chain = hub.chain
        if (chain == null) return fail('Missing authenticated chain capability')
        known.add(bindingKey(topicID, normalizeDID(chain.audience)))
        await guard(topicID)
      }
    },
    forget,
    async drained() {
      while (work.size > 0) await Promise.allSettled([...work])
    },
  }
}
