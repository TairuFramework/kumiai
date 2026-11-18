import type { EntryReads } from '../entry-capability.js'
import {
  DisplacedGroupHandleError,
  RegistryRetireHookError,
  RegistryRetiringError,
} from '../persistence-errors.js'
import type { GroupKey } from '../persistence-types.js'
import type { RegistryOwner } from './access.js'
import {
  createTeardownLedger,
  type TeardownCapture,
  type TeardownLedger,
} from './source-cleanup.js'
import type { GroupHandleRegistry, RetirementAttempt } from './types.js'

export type RetirementSlot = {
  generation: number
  retirementGeneration: number
  lastRetirementKey: GroupKey | null
  owner: RegistryOwner | null
  hooks: { key: GroupKey; callbacks: Set<() => Promise<void>> } | null
  retirement: { key: GroupKey; attempt: RetirementAttempt } | null
}
type RetirementSource = Pick<TeardownCapture, 'buildToken' | 'peer' | 'stopOpening'> & {
  obligatedProtocols?(): Array<string> | null
  close?(transition: string): void
}
export type RegistryRetirement = {
  obligatedProtocols(key: GroupKey): Array<string> | null
  beginRetirement(key: GroupKey, options?: { reversible: true }): RetirementAttempt
  finish(attempt: RetirementAttempt): Promise<void>
  capture(key: GroupKey, source: RetirementSource): () => void
  onPrepared(key: GroupKey, fn: () => Promise<void>): () => void
  assertEntry(key: GroupKey | (() => GroupKey)): void
  drainOpened(key: GroupKey): Promise<void>
  assertAvailable(groupID: string): void
  assertGeneration(groupID: string, generation: number): void
}

// Internal lifecycle access for registry operations and provider-backed fixtures.
const retirements = new WeakMap<GroupHandleRegistry, RegistryRetirement>()

export function bindRegistryRetirement(
  registry: GroupHandleRegistry,
  retirement: RegistryRetirement,
): void {
  retirements.set(registry, retirement)
}
export function registryRetirement(registry: GroupHandleRegistry): RegistryRetirement {
  const retirement = retirements.get(registry)
  if (retirement === undefined) throw new Error('Unknown registry retirement coordinator')
  return retirement
}

export function createRegistryRetirement(params: {
  slot(groupID: string): RetirementSlot
  assertEntry(key: GroupKey | (() => GroupKey)): void
  handoff(key: GroupKey): Promise<void>
  drainOpened(key: GroupKey): Promise<void>
  prepare(key: GroupKey): Promise<{ remaining: number }>
  ledgers: Set<TeardownLedger>
  schedule(ledger: TeardownLedger): void
  finished(key: GroupKey): void
  drain(groupID: string): Promise<void>
  displace(slot: RetirementSlot, key: GroupKey): void
  failureSignal?: AbortSignal
}): RegistryRetirement {
  const ledgersByAttempt = new WeakMap<RetirementAttempt, TeardownLedger>()
  const sources = new Map<string, Set<RetirementSource>>()
  const prepared = new Map<string, Set<() => Promise<void>>>()
  const id = (key: GroupKey) => JSON.stringify([key.groupID, key.incarnation])
  function assertAvailable(groupID: string): void {
    if (params.failureSignal?.aborted) throw params.failureSignal.reason
    const hold = params.slot(groupID).retirement
    if (hold !== null) throw new RegistryRetiringError({ key: hold.key })
  }
  return {
    obligatedProtocols: (key) => {
      const protocols = [...(sources.get(id(key)) ?? [])].map(
        (source) => source.obligatedProtocols?.() ?? null,
      )
      return protocols.length === 0 || protocols.includes(null)
        ? null
        : [...new Set(protocols.flatMap((value) => value ?? []))]
    },
    finish: (attempt) => ledgersByAttempt.get(attempt)?.finish() ?? Promise.resolve(),
    capture(key, source) {
      const captures = sources.get(id(key)) ?? new Set<RetirementSource>()
      sources.set(id(key), captures)
      captures.add(source)
      return () => {
        captures.delete(source)
        if (captures.size === 0 && sources.get(id(key)) === captures) sources.delete(id(key))
      }
    },
    onPrepared(key, fn) {
      const callbacks = prepared.get(id(key)) ?? new Set<() => Promise<void>>()
      prepared.set(id(key), callbacks)
      callbacks.add(fn)
      return () => {
        callbacks.delete(fn)
      }
    },
    assertAvailable,
    assertEntry: params.assertEntry,
    drainOpened: params.drainOpened,
    assertGeneration(groupID, generation) {
      if (params.failureSignal?.aborted) throw params.failureSignal.reason
      const slot = params.slot(groupID)
      if (slot.retirementGeneration !== generation && slot.lastRetirementKey !== null)
        throw new RegistryRetiringError({ key: slot.lastRetirementKey })
    },
    beginRetirement(requestedKey, options) {
      params.assertEntry(requestedKey)
      const key = { ...requestedKey }
      const slot = params.slot(key.groupID)
      assertAvailable(key.groupID)
      if (slot.owner !== null && slot.owner.key.incarnation !== key.incarnation)
        throw new DisplacedGroupHandleError('Retirement source is no longer current')
      const hooks =
        slot.hooks?.key.incarnation === key.incarnation
          ? slot.hooks.callbacks
          : new Set<() => Promise<void>>()
      const captures = [...(sources.get(id(key)) ?? [])]
      // A second coordinator's cold build must not orphan another source build's cleanup.
      const sourceLedgers = captures.map((source) => ({
        source,
        ledger: createTeardownLedger({
          key,
          buildToken: source.buildToken,
          peer: source.peer,
          stopOpening: source.stopOpening,
          handoff: async () => {},
          hooks: [],
        }),
      }))
      const asyncHandoff = async () => {
        await params.handoff(key)
        if (options?.reversible) await params.drainOpened(key)
      }
      const stopOpening = () => {
        for (const { source, ledger } of sourceLedgers)
          void ledger.run(source.stopOpening).catch(() => {})
      }
      const ledger = createTeardownLedger({
        key,
        buildToken: captures[0]?.buildToken ?? {},
        peer: {
          async dispose() {
            const results = await Promise.allSettled(
              sourceLedgers.map(({ ledger }) => ledger.finish()),
            )
            const errors = results.flatMap((result) =>
              result.status === 'rejected' ? [result.reason] : [],
            )
            if (errors.length > 0) throw new AggregateError(errors, 'Source builds failed to stop')
          },
        },
        stopOpening,
        handoff: asyncHandoff,
        hooks: [...hooks],
      })
      let committed = false
      let released = false
      function completed(): void {
        if (!ledger.done()) return
        params.ledgers.delete(cleanupLedger)
        const registered = sources.get(id(key))
        for (const source of captures) registered?.delete(source)
        if (registered?.size === 0) sources.delete(id(key))
        if (committed && !released) {
          released = true
          params.finished(key)
        }
      }
      const finish: TeardownLedger['finish'] = async (options) => {
        await ledger.finish(options)
        completed()
      }
      const cleanupLedger: TeardownLedger = { run: ledger.run, done: ledger.done, finish }
      params.ledgers.add(cleanupLedger)
      const generation = ++slot.generation
      slot.retirementGeneration++
      slot.lastRetirementKey = key
      let round: Promise<void> | null = null
      const onFailStop = () => settle('rolled-back')
      function settle(outcome: 'committed' | 'rolled-back'): void {
        if (slot.retirement?.attempt !== attempt) return
        params.failureSignal?.removeEventListener('abort', onFailStop)
        if (outcome === 'committed') {
          committed = true
          if (slot.hooks?.key.incarnation === key.incarnation) slot.hooks = null
          params.displace(slot, key)
          completed()
        } else {
          params.ledgers.delete(cleanupLedger)
          if (slot.owner !== null) slot.owner.cacheValid = false
        }
        slot.retirement = null
        slot.generation++
        slot.retirementGeneration++
      }
      const attempt: RetirementAttempt = {
        generation,
        settle,
        close: (transition) => {
          for (const source of captures) source.close?.(transition)
        },
        async prepare() {
          await params.drain(key.groupID)
          const result = await params.prepare(key)
          for (const fn of prepared.get(id(key)) ?? []) await fn()
          return result
        },
        cleanup() {
          params.schedule(cleanupLedger)
        },
        drain(options) {
          if (round !== null) return round
          if (slot.retirement?.attempt !== attempt)
            return Promise.reject(new DisplacedGroupHandleError('Retirement attempt has ended'))
          const drain = async () => {
            const signal = params.failureSignal
            let fail!: (error: unknown) => void
            const failed = new Promise<never>((_resolve, reject) => {
              fail = reject
            })
            const onFailure = () => fail(signal?.reason)
            signal?.addEventListener('abort', onFailure, { once: true })
            try {
              if (signal?.aborted) throw signal.reason
              await Promise.race([handoff, failed])
              if (options?.opened !== false) await Promise.race([params.drainOpened(key), failed])
              await Promise.race([params.drain(key.groupID), failed])
              if (signal?.aborted) throw signal.reason
              if (slot.retirement?.attempt !== attempt)
                throw new DisplacedGroupHandleError('Retirement attempt has ended')
              try {
                await Promise.race([cleanupLedger.finish({ hooks: options?.hooks }), failed])
              } catch (cause) {
                if (signal?.aborted) throw signal.reason
                throw new RegistryRetireHookError('Registry retirement hook rejected', { cause })
              }
            } catch (error) {
              settle('rolled-back')
              throw error
            } finally {
              signal?.removeEventListener('abort', onFailure)
            }
          }
          round = drain().finally(() => {
            round = null
          })
          return round
        },
      }
      ledgersByAttempt.set(attempt, cleanupLedger)
      slot.retirement = { key, attempt }
      // Freeze callback/open admission before any retirement waiter can join live work.
      if (!options?.reversible) void ledger.run(stopOpening).catch(() => {})
      const handoff = options?.reversible ? Promise.resolve() : ledger.run(asyncHandoff)
      void handoff.catch(() => {})
      params.failureSignal?.addEventListener('abort', onFailStop, { once: true })
      return attempt
    },
  }
}

export class RetirementWorkChangedError extends Error {}

export async function assertRetirementDrained(reads: EntryReads): Promise<void> {
  const lifetime = await reads.lifetime()
  for (let incarnation = 1; incarnation <= (lifetime?.latestIncarnation ?? 0); incarnation++) {
    if ((await reads.pendingFrames(incarnation)).length !== 0)
      throw new RetirementWorkChangedError('Opened application work changed during retirement')
    for (const entry of await reads.outbox(incarnation))
      if ((await reads.settlement(incarnation, entry.seq)) !== null)
        throw new RetirementWorkChangedError('Publication settlement changed during retirement')
  }
}
