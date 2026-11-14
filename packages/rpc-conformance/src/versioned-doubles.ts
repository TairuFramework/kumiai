export type ConformanceDurableClock = { current(): number }
const durableClockOf = Symbol.for('@kumiai/rpc/durableClock')

export class DurableClockError extends Error {
  override name = 'DurableClockError'
}

const doubles = new WeakMap<ConformanceDurableClock, ReturnType<typeof createVersionedDoubles>>()

export function versionedDoublesFor(clock: ConformanceDurableClock) {
  return doubles.get(clock)
}

export function ownDurableClock(owner: object): ConformanceDurableClock | undefined {
  const clock = Reflect.get(owner, durableClockOf) as ConformanceDurableClock | undefined
  if (clock !== undefined && !Object.hasOwn(owner, durableClockOf))
    throw new DurableClockError('Inherited durable clock requires explicit binding')
  return clock
}

export function assertInstrumentable(owner: object): void {
  if (!Object.isExtensible(owner))
    throw new DurableClockError('Object writer requires explicit binding: non-extensible owner')
  for (const key of Reflect.ownKeys(owner)) {
    const descriptor = Reflect.getOwnPropertyDescriptor(owner, key)
    if (
      descriptor?.configurable === false &&
      descriptor.writable === false &&
      descriptor.value !== null &&
      (typeof descriptor.value === 'object' || typeof descriptor.value === 'function')
    )
      throw new DurableClockError('Object writer requires explicit binding: fixed member')
  }
}

/** Host-owned storage clock for portable contract fixtures. */
export function createVersionedDoubles() {
  let version = 0
  let active = 0
  // Opaque methods can commit before returning. Unsettled calls invalidate every snapshot.
  const clock = { current: () => (active === 0 ? version : ++version) }
  const brand = <TOwner extends object>(owner: TOwner): TOwner => {
    const previous = ownDurableClock(owner)
    if (previous !== undefined && previous !== clock)
      throw new DurableClockError('Mixed durable clocks')
    if (previous === undefined)
      Object.defineProperty(owner, durableClockOf, {
        value: clock,
        enumerable: false,
        configurable: true,
      })
    // Preserve identity while preventing later writers from bypassing instrumentation.
    return Object.freeze(owner)
  }
  const returned = (value: unknown): unknown => {
    if (typeof value === 'function') return counted(value as (...args: Array<never>) => unknown)
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value
    let prototype: object | null = value
    while (prototype !== null && prototype !== Object.prototype) {
      if (
        Object.values(Object.getOwnPropertyDescriptors(prototype)).some(
          (descriptor) =>
            typeof descriptor.value === 'function' ||
            descriptor.get !== undefined ||
            descriptor.set !== undefined,
        )
      )
        return bind(value)
      prototype = Reflect.getPrototypeOf(prototype)
    }
    return value
  }
  function counted<TArgs extends Array<never>, TResult>(fn: (...args: TArgs) => TResult) {
    const writer = write(fn)
    return brand(function (this: unknown, ...args: TArgs): TResult {
      try {
        const result: unknown = Reflect.apply(writer, this, args)
        if (
          result !== null &&
          typeof result === 'object' &&
          typeof Reflect.get(result, 'then') === 'function'
        )
          return Promise.resolve(result).then(returned, (error: unknown) => {
            version++
            throw error
          }) as TResult
        return returned(result) as TResult
      } catch (error) {
        version++
        throw error
      }
    })
  }
  const binding = new WeakSet<object>()
  const bind = <TOwner extends object>(owner: TOwner): TOwner => {
    const previous = ownDurableClock(owner)
    const keys = new Set<PropertyKey>()
    if (previous === undefined && !binding.has(owner) && typeof owner !== 'function') {
      let prototype: object | null = owner
      while (prototype !== null && prototype !== Object.prototype) {
        for (const key of Reflect.ownKeys(prototype)) {
          const descriptor = Reflect.getOwnPropertyDescriptor(prototype, key)
          if (descriptor?.get !== undefined || descriptor?.set !== undefined)
            throw new DurableClockError('Object writer requires explicit binding: accessor member')
          if (key !== 'constructor') keys.add(key)
        }
        prototype = Reflect.getPrototypeOf(prototype)
      }
    }
    const member = Reflect.get(owner, 'durableClock')
    if (
      (previous !== undefined && previous !== clock) ||
      (member !== undefined && member !== clock)
    )
      throw new DurableClockError('Mixed durable clocks')
    if (previous !== undefined || binding.has(owner)) return owner
    if (typeof owner === 'function')
      return counted(owner as (...args: Array<never>) => unknown) as TOwner
    assertInstrumentable(owner)
    binding.add(owner)
    try {
      for (const key of keys) {
        if (key === durableClockOf || key === 'durableClock') continue
        const value: unknown = Reflect.get(owner, key, owner)
        if (typeof value === 'function') {
          const descriptor = Reflect.getOwnPropertyDescriptor(owner, key)
          Object.defineProperty(owner, key, {
            configurable: descriptor?.configurable ?? true,
            enumerable: descriptor?.enumerable ?? false,
            writable: descriptor?.writable ?? true,
            value: counted(value as (...args: Array<never>) => unknown),
          })
        } else if (value !== null && typeof value === 'object') returned(value)
      }
      return brand(owner)
    } catch (cause) {
      if (cause instanceof DurableClockError) throw cause
      throw new DurableClockError('Object writer requires explicit binding', { cause })
    } finally {
      binding.delete(owner)
    }
  }
  function write<TArgs extends Array<never>, TResult>(fn: (...args: TArgs) => TResult) {
    const previous = ownDurableClock(fn)
    const member = Reflect.get(fn, 'durableClock')
    if (
      (previous !== undefined && previous !== clock) ||
      (member !== undefined && member !== clock)
    )
      throw new DurableClockError('Mixed durable clocks')
    // A Proxy forwards defineProperty to its target, branding the uncounted raw callback.
    return brand(function (this: unknown, ...args: TArgs): TResult {
      active++
      let result: TResult
      try {
        result = Reflect.apply(fn, this, args)
      } catch (error) {
        active--
        throw error
      }
      if (result != null && typeof Reflect.get(Object(result), 'then') === 'function')
        return Promise.resolve(result).then(
          (value) => {
            active--
            version++
            return value
          },
          (error: unknown) => {
            active--
            throw error
          },
        ) as TResult
      active--
      version++
      return result
    })
  }
  const fixture = {
    clock,
    bind,
    externalWrite() {
      version++
    },
    write,
  }
  doubles.set(clock, fixture)
  return fixture
}
