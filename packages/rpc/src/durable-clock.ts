/** One persistence owner and group. Advances on every committed group write, including host writes. */
export type DurableClock = { current(): number }

export const durableClockOf = Symbol.for('@kumiai/rpc/durableClock')

export class DurableClockError extends Error {
  override name = 'DurableClockError'
}

/** Declares ownership. The persistence provider, rather than the peer, advances the clock. */
export function bindDurableClock<TWriter extends object>(
  clock: DurableClock,
  owner: TWriter,
): TWriter & { [durableClockOf]: DurableClock } {
  const previous = Reflect.get(owner, durableClockOf) as DurableClock | undefined
  if (previous !== undefined && previous !== clock)
    throw new DurableClockError('Durable writer belongs to another clock')
  if (previous === undefined)
    Object.defineProperty(owner, durableClockOf, {
      value: clock,
      enumerable: false,
      configurable: true,
    })
  return owner as TWriter & { [durableClockOf]: DurableClock }
}
