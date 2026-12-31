import { normalizeDID } from '@kokuin/token'
import { decodeHubStatement, decodeSignedHubStatement, deriveNodeID } from '@kumiai/hub-chain'
import type { ChainNodeStatus, StoredMessage, TopicBinding } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { getBackoffDelay } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import { EventEmitter, type EventsSource } from '@sozai/event'
import { getLogger } from '@sozai/log'
import type { Scheduler } from '@sozai/runtime'

import type { ProvedPosition } from './adoption-types.js'
import { canonicalID, protocol, requestedNodes, validateInfo } from './adoption-validation.js'
import type { HubGroupIdentity } from './hub-activation.js'

const logger = getLogger(['kumiai', 'rpc'])

export type InstalledNodeWatcherEvents = { checkFailed: { error: unknown } }
export type InstalledNodeWatcher = {
  replace(position: ProvedPosition & { root: boolean }): void
  trigger(): void
  check(): Promise<ChainNodeStatus>
  dispose(): void
  drained(): Promise<void>
}
export type ObservableNodeWatcher = InstalledNodeWatcher & {
  events: EventsSource<InstalledNodeWatcherEvents>
}
export type InstalledNodeWatcherParams = {
  scheduler: Scheduler
  chain: () => HubChainCapability | undefined
  identity: HubGroupIdentity
  onStatus: (status: ChainNodeStatus) => void
  signal: AbortSignal
}
export type AnchoredCommitInspection = { parent: ChainNodeStatus; child: ChainNodeStatus }

export async function inspectAnchoredCommit(params: {
  message: StoredMessage
  binding: TopicBinding | undefined
  identity: HubGroupIdentity
  chain: HubChainCapability
}): Promise<AnchoredCommitInspection> {
  const identity = structuredClone(params.identity)
  const { message, binding, chain } = params
  const audience = chain.audience
  if (!audience) protocol('Missing authenticated chain audience')
  if (
    message.topicID !== identity.commitTopicID ||
    binding?.chainID !== identity.chainID ||
    binding.kind !== 'commit' ||
    message.nodeID == null ||
    message.transition == null
  )
    protocol('Commit envelope differs from authenticated chain identity')
  canonicalID(message.nodeID)
  const rotation = decodeHubStatement(
    decodeSignedHubStatement(message.transition.rotation).statement,
  )
  if (
    rotation.kind !== 'rotation' ||
    toB64U(rotation.chainID) !== identity.chainID ||
    toB64U(rotation.parent) !== message.nodeID ||
    rotation.commitTopic !== identity.commitTopicID
  )
    protocol('Commit rotation differs from authenticated envelope')
  const parentID = message.nodeID
  const childID = toB64U(deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey }))
  if (parentID === childID) protocol('Commit child equals parent')
  const info = await chain.info({ chainID: identity.chainID, nodes: [parentID, childID] })
  if (chain.audience !== audience) protocol('Chain audience changed during inspection')
  validateInfo(info, identity.anchor.genesisKey)
  const statuses = requestedNodes(info, [parentID, childID])
  const parent = statuses.get(parentID)
  const child = statuses.get(childID)
  if (parent == null || child == null) protocol('Missing commit statuses')
  return { parent, child }
}
export function createInstalledNodeWatcher(
  params: InstalledNodeWatcherParams,
): ObservableNodeWatcher {
  const events = new EventEmitter<InstalledNodeWatcherEvents>({ logger })
  const identity = structuredClone(params.identity)
  let generation = 0
  let position: (ProvedPosition & { root: boolean }) | undefined
  let chain: HubChainCapability | undefined
  let disposed = false
  let dead = false
  let step = 0
  let pending: { generation: number; promise: Promise<ChainNodeStatus> } | undefined
  let tail: Promise<unknown> | undefined
  const work = new Set<Promise<unknown>>()
  const valid = (version: number) =>
    !disposed &&
    !params.signal.aborted &&
    generation === version &&
    chain != null &&
    params.chain() === chain &&
    position != null &&
    normalizeDID(chain.audience) === position.audience
  const recheck = params.scheduler.alarm(
    () => {
      if (!valid(generation) || dead) return
      step = Math.min(step + 1, 10)
      background()
    },
    { name: 'installed-node-check', keepAlive: true },
  )
  const dispose = () => {
    disposed = true
    generation++
    recheck.clear()
    params.signal.removeEventListener('abort', dispose)
  }
  const schedule = (version: number) => {
    if (!valid(version) || dead || position?.root) return
    recheck.set(
      step < 4
        ? getBackoffDelay({ initialMs: 2000, maxMs: 16000 }, step + 1)
        : getBackoffDelay({ initialMs: 60000, maxMs: 3600000 }, step - 3),
    )
  }
  const check = (): Promise<ChainNodeStatus> => {
    const version = generation
    if (pending?.generation === version) return pending.promise
    if (dead) return Promise.reject(new Error('Installed node is dead'))
    const current = position
    const capability = chain
    const lookup = async (): Promise<ChainNodeStatus> => {
      if (!valid(version) || current == null || capability == null)
        throw new Error('Installed node watcher context changed')
      try {
        const info = await capability.info({ chainID: current.chainID, nodes: [current.nodeID] })
        if (!valid(version)) throw new Error('Installed node watcher context changed')
        validateInfo(info, identity.anchor.genesisKey)
        const status = requestedNodes(info, [current.nodeID]).get(current.nodeID)
        if (status == null) protocol('Missing installed node status')
        if (status.state === 'dead') {
          dead = true
          recheck.clear()
        }
        params.onStatus(status)
        return status
      } catch (error) {
        if (valid(version)) events.fire('checkFailed', { error })
        throw error
      } finally {
        if (valid(version)) schedule(version)
      }
    }
    recheck.clear()
    const operation = tail == null ? lookup() : tail.then(lookup, lookup)
    pending = { generation: version, promise: operation }
    tail = operation
    work.add(operation)
    const settled = () => {
      work.delete(operation)
      if (pending?.promise === operation) pending = undefined
      if (tail === operation) tail = undefined
    }
    void operation.then(settled, settled)
    return operation
  }
  const background = () => {
    void check().catch(() => {})
  }
  params.signal.addEventListener('abort', dispose, { once: true })
  return {
    events,
    replace(next) {
      if (disposed || params.signal.aborted) return
      canonicalID(next.nodeID)
      if (next.chainID !== identity.chainID) protocol('Installed node chain differs')
      generation++
      recheck.clear()
      position = { ...next, audience: normalizeDID(next.audience) }
      chain = params.chain()
      step = 0
      dead = false
      background()
    },
    trigger() {
      if (disposed || params.signal.aborted || dead) return
      step = 0
      recheck.clear()
      background()
    },
    check,
    dispose,
    async drained() {
      while (work.size > 0) await Promise.allSettled([...work])
    },
  }
}
