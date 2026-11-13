import { vi } from 'vitest'

import { type ConformanceDurableClock, createVersionedDoubles } from './versioned-doubles.js'

const durableClockOf = Symbol.for('@kumiai/rpc/durableClock')

const instrumented = new WeakSet<object>()
const methods: Record<string, Array<string>> = {
  crypto: ['wrap', 'unwrap', 'unwrapBatch'],
  mls: ['processCommit', 'applyRecovery', 'bootstrapLedger'],
  control: ['apply'],
  completion: ['complete', 'transact'],
  anchorStore: ['save'],
  appCursorStore: ['save'],
  appOutbox: ['put', 'remove', 'clear', 'recordSettlement', 'ackEvent'],
  appPublication: ['prepare'],
  checkpoints: ['importCheckpoint', 'ackForkNotice', 'updateRecords'],
}

const writerKeys = [
  'crypto',
  'mls',
  'control',
  'checkpoints',
  'prepareBuild',
  'adopt',
  'completion',
  'anchorStore',
  'appCursorStore',
  'appOutbox',
  'appPublication',
  'internalOperations',
  'settleAcceptedRecovery',
  'reconcileAcceptedRecovery',
  'recoveryCompletion',
]
const baseClocks = new WeakMap<object, ConformanceDurableClock>()
const composites: Array<{ inputs: Set<ConformanceDurableClock>; clock: ConformanceDurableClock }> =
  []

export function versionedPeerParams<TParams extends object>(params: TParams): TParams {
  const crypto = Reflect.get(params, 'crypto') as object | undefined
  if (crypto === undefined || Reflect.get(crypto, 'pending') == null) return params
  const fixture = createVersionedDoubles()
  const writers: Array<[string, object]> = []
  const clocks = new Set<ConformanceDurableClock>()
  for (const key of writerKeys) {
    const owner: unknown = Reflect.get(params, key)
    if (owner == null || (typeof owner !== 'object' && typeof owner !== 'function')) continue
    writers.push([key, owner])
    let clock = baseClocks.get(owner)
    if (clock === undefined) {
      clock = Reflect.get(owner, durableClockOf) as ConformanceDurableClock | undefined
      if (clock !== undefined) baseClocks.set(owner, clock)
    }
    if (clock !== undefined) clocks.add(clock)
  }
  for (const [key, owner] of writers) {
    if (baseClocks.has(owner)) continue
    if (typeof owner === 'function' && clocks.size !== 0) {
      const captured = [...clocks][0]
      if (captured !== undefined) {
        baseClocks.set(owner, captured)
        continue
      }
    }
    baseClocks.set(owner, fixture.clock)
    clocks.add(fixture.clock)
    if (!instrumented.has(owner) && typeof owner !== 'function') {
      for (const method of methods[key] ?? []) {
        const fn: unknown = Reflect.get(owner, method)
        if (typeof fn !== 'function') continue
        if (vi.isMockFunction(fn)) {
          const implementation = fn.getMockImplementation() ?? (() => undefined)
          fn.mockImplementation(
            fixture.write((...args: Array<unknown>) => Reflect.apply(implementation, owner, args)),
          )
        } else
          Reflect.set(
            owner,
            method,
            fixture.write((...args: Array<unknown>) => Reflect.apply(fn, owner, args)),
          )
      }
      const database = Reflect.get(owner, 'database')
      if (key === 'mls' && typeof database === 'function') {
        const store = Reflect.apply(database, owner, []) as object
        if (!instrumented.has(store)) {
          for (const method of ['saveBuilt', 'savePreparedApp', 'saveState', 'seed', 'delete']) {
            const fn = Reflect.get(store, method)
            if (typeof fn === 'function')
              Reflect.set(
                store,
                method,
                fixture.write((...args: Array<unknown>) => Reflect.apply(fn, store, args)),
              )
          }
          instrumented.add(store)
        }
      }
      instrumented.add(owner)
    }
  }
  let clock = [...clocks][0]
  if (clock === undefined) throw new Error('Missing fixture clock')
  if (clocks.size > 1) {
    const cached = composites.find(
      (item) =>
        item.inputs.size === clocks.size && [...clocks].every((clock) => item.inputs.has(clock)),
    )
    if (cached !== undefined) clock = cached.clock
    else {
      clock = { current: () => [...clocks].reduce((sum, item) => sum + item.current(), 0) }
      composites.push({ inputs: clocks, clock })
    }
  }
  for (const [, owner] of writers)
    Object.defineProperty(owner, durableClockOf, {
      value: clock,
      enumerable: true,
      configurable: true,
    })
  Reflect.set(crypto, 'durableClock', clock)
  return params
}

export function versionedPeerFactory<TFactory extends object>(factory: TFactory): TFactory {
  return new Proxy(factory, {
    apply(target, receiver, args) {
      if (typeof target !== 'function') throw new TypeError('Peer factory must be callable')
      args[0] = versionedPeerParams(args[0])
      return Reflect.apply(target, receiver, args)
    },
  })
}
