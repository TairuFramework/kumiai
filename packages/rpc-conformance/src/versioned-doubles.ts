export type ConformanceDurableClock = { current(): number }
const durableClockOf = Symbol.for('@kumiai/rpc/durableClock')

export class DurableClockError extends Error {
  override name = 'DurableClockError'
}

const doubles = new WeakMap<ConformanceDurableClock, ReturnType<typeof createVersionedDoubles>>()

export function versionedDoublesFor(clock: ConformanceDurableClock) {
  return doubles.get(clock)
}

/** Host-owned storage clock for portable contract fixtures. */
export function createVersionedDoubles() {
  let version = 0
  let active = 0
  // Opaque methods can commit before returning. Unsettled calls invalidate every snapshot.
  const clock = { current: () => (active === 0 ? version : ++version) }
  const bind = <TOwner extends object>(owner: TOwner): TOwner => {
    const previous = Reflect.get(owner, durableClockOf)
    if (previous !== undefined && previous !== clock)
      throw new DurableClockError('Mixed durable clocks')
    if (previous === undefined)
      Object.defineProperty(owner, durableClockOf, {
        value: clock,
        enumerable: false,
        configurable: true,
      })
    return owner
  }
  const fixture = {
    clock,
    bind,
    externalWrite() {
      version++
    },
    write<TArgs extends Array<never>, TResult>(fn: (...args: TArgs) => TResult) {
      return bind(
        new Proxy(fn, {
          apply(target, receiver, args) {
            active++
            let result: unknown
            try {
              result = Reflect.apply(target, receiver, args)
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
              )
            active--
            version++
            return result
          },
        }),
      )
    },
  }
  doubles.set(clock, fixture)
  return fixture
}
