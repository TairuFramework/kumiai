export type ConformanceDurableClock = { current(): number }
const durableClockOf = Symbol.for('@kumiai/rpc/durableClock')

/** Host-owned storage clock for portable contract fixtures. */
export function createVersionedDoubles() {
  let version = 0
  const clock = { current: () => version }
  const bind = <TOwner extends object>(owner: TOwner): TOwner => {
    const previous = Reflect.get(owner, durableClockOf)
    if (previous !== undefined && previous !== clock) throw new TypeError('Mixed durable clocks')
    if (previous === undefined)
      Object.defineProperty(owner, durableClockOf, {
        value: clock,
        enumerable: true,
        configurable: true,
      })
    return owner
  }
  return {
    clock,
    bind,
    externalWrite() {
      version++
    },
    write<TArgs extends Array<never>, TResult>(fn: (...args: TArgs) => TResult) {
      return bind(async (...args: TArgs): Promise<Awaited<TResult>> => {
        const result = await fn(...args)
        version++
        return result
      })
    },
  }
}
