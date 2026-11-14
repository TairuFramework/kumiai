import {
  assertInstrumentable,
  type ConformanceDurableClock,
  createVersionedDoubles,
  DurableClockError,
  versionedDoublesFor,
} from './versioned-doubles.js'

const durableClockOf = Symbol.for('@kumiai/rpc/durableClock')
function declaredClock(owner: object): ConformanceDurableClock | undefined {
  const previous = Reflect.get(owner, durableClockOf) as ConformanceDurableClock | undefined
  const member = Reflect.get(owner, 'durableClock')
  if (member !== undefined && (previous === undefined || member !== previous))
    throw new DurableClockError('Writer requires explicit durable binding')
  return previous
}
export const peerDurableWriterKeys = [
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

/** Instruments unbranded object doubles. Captured callbacks must declare their owner explicitly. */
export function versionedPeerParams<TParams extends object>(params: TParams): TParams {
  const crypto = Reflect.get(params, 'crypto') as object | undefined
  if (crypto === undefined || Reflect.get(crypto, 'pending') == null) return params
  const writers: Array<[string, object]> = []
  const clocks = new Set<ConformanceDurableClock>()
  const collectClock = (owner: object) => {
    declaredClock(owner)
    for (const key of [durableClockOf, 'durableClock']) {
      const value = Reflect.get(owner, key) as ConformanceDurableClock | undefined
      if (value !== undefined) clocks.add(value)
    }
  }
  for (const key of peerDurableWriterKeys) {
    const owner: unknown = Reflect.get(params, key)
    if (owner == null || (typeof owner !== 'object' && typeof owner !== 'function')) continue
    const clock = Reflect.get(owner, durableClockOf) as ConformanceDurableClock | undefined
    collectClock(owner)
    if (typeof owner === 'function' && clock === undefined)
      throw new DurableClockError(`Captured function requires explicit durable binding: ${key}`)
    writers.push([key, owner])
  }
  const pending = Reflect.get(crypto, 'pending') as object
  collectClock(pending)
  if (clocks.size > 1) throw new DurableClockError('Mixed durable clocks')
  const clock = [...clocks][0]
  const fixture = clock === undefined ? createVersionedDoubles() : versionedDoublesFor(clock)
  const views = new WeakMap<object, object>()
  const returned = (value: unknown, label: string): unknown => {
    if (typeof value === 'function')
      return Reflect.get(instrument({ invoke: value }, label), 'invoke')
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value
    if (typeof Reflect.get(value, 'then') === 'function')
      return Promise.resolve(value).then((result) => returned(result, label))
    let prototype: object | null = value
    while (prototype !== null && prototype !== Object.prototype) {
      if (
        Object.values(Object.getOwnPropertyDescriptors(prototype)).some(
          (descriptor) => typeof descriptor.value === 'function',
        )
      )
        return instrument(value, label)
      prototype = Reflect.getPrototypeOf(prototype)
    }
    return value
  }
  const instrument = (owner: object, label: string): object => {
    const previous = declaredClock(owner)
    if (previous !== undefined) {
      if (previous !== (clock ?? fixture?.clock))
        throw new DurableClockError('Mixed durable clocks')
      return owner
    }
    if (fixture === undefined)
      throw new DurableClockError(
        `Object writer requires explicit binding to its persistence clock: ${label}`,
      )
    assertInstrumentable(owner)
    const cached = views.get(owner)
    if (cached !== undefined) return cached
    const methods = new Map<PropertyKey, { original: object; wrapped: object }>()
    const view = new Proxy(owner, {
      get(target, key) {
        if (key === durableClockOf) return fixture.clock
        if (key === 'durableClock')
          return Reflect.has(target, key) ? Reflect.get(target, key, target) : fixture.clock
        const value: unknown = Reflect.get(target, key, target)
        if (typeof value === 'function') {
          const cached = methods.get(key)
          if (cached?.original === value) return cached.wrapped
          const wrapped = fixture.write((...args: Array<unknown>) => {
            try {
              const result: unknown = Reflect.apply(value, target, args)
              if (
                result !== null &&
                typeof result === 'object' &&
                typeof Reflect.get(result, 'then') === 'function'
              )
                return Promise.resolve(result).then(
                  (result) => returned(result, `${label}.${String(key)}`),
                  (error: unknown) => {
                    fixture.externalWrite()
                    throw error
                  },
                )
              return returned(result, `${label}.${String(key)}`)
            } catch (error) {
              fixture.externalWrite()
              throw error
            }
          })
          methods.set(key, { original: value, wrapped })
          return wrapped
        }
        return value !== null && typeof value === 'object'
          ? instrument(value, `${label}.${String(key)}`)
          : value
      },
      getOwnPropertyDescriptor(target, key) {
        if (key === durableClockOf)
          return { value: fixture.clock, enumerable: false, configurable: true }
        return Reflect.getOwnPropertyDescriptor(target, key)
      },
    })
    views.set(owner, view)
    return view
  }
  const result = { ...params }
  for (const [key, owner] of writers) Reflect.set(result, key, instrument(owner, key))
  return result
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
