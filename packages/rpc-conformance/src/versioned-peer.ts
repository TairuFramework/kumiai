import {
  type ConformanceDurableClock,
  createVersionedDoubles,
  DurableClockError,
  versionedDoublesFor,
} from './versioned-doubles.js'

const durableClockOf = Symbol.for('@kumiai/rpc/durableClock')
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

/** Instruments unbranded object doubles. Captured callbacks must declare their owner explicitly. */
export function versionedPeerParams<TParams extends object>(params: TParams): TParams {
  const crypto = Reflect.get(params, 'crypto') as object | undefined
  if (crypto === undefined || Reflect.get(crypto, 'pending') == null) return params
  const writers: Array<[string, object]> = []
  const clocks = new Set<ConformanceDurableClock>()
  for (const key of writerKeys) {
    const owner: unknown = Reflect.get(params, key)
    if (owner == null || (typeof owner !== 'object' && typeof owner !== 'function')) continue
    const clock = Reflect.get(owner, durableClockOf) as ConformanceDurableClock | undefined
    if (clock !== undefined) clocks.add(clock)
    if (typeof owner === 'function' && clock === undefined)
      throw new DurableClockError(`Captured function requires explicit durable binding: ${key}`)
    writers.push([key, owner])
  }
  const pending = Reflect.get(crypto, 'pending') as object
  const pendingClock = Reflect.get(pending, durableClockOf) as ConformanceDurableClock | undefined
  if (pendingClock !== undefined) clocks.add(pendingClock)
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
    const previous = Reflect.get(owner, durableClockOf)
    if (previous !== undefined) {
      if (previous !== (clock ?? fixture?.clock))
        throw new DurableClockError('Mixed durable clocks')
      return owner
    }
    if (fixture === undefined)
      throw new DurableClockError(
        `Object writer requires explicit binding to its persistence clock: ${label}`,
      )
    const cached = views.get(owner)
    if (cached !== undefined) return cached
    const methods = new Map<PropertyKey, { original: object; wrapped: object }>()
    const view = new Proxy(owner, {
      get(target, key) {
        if (key === durableClockOf || key === 'durableClock') return fixture.clock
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
  const cryptoView = Reflect.get(result, 'crypto') as object
  // Crypto doubles expose the selected provider clock without changing the original brands.
  if (Reflect.get(cryptoView, 'durableClock') === undefined)
    Reflect.set(cryptoView, 'durableClock', clock ?? fixture?.clock)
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
