import { bindDurableClock, type DurableClock, DurableClockError, durableClockOf } from '@kumiai/rpc'

import { type EntryCapability, entryCapability, entryClockOwner } from './entry-capability.js'
import type { GroupPersistence, GroupTransaction } from './persistence-types.js'

const clocks = new WeakMap<object, Map<string, DurableClock>>()

export function groupDurableVersion<TTx extends GroupTransaction>(
  owner: GroupPersistence<TTx> | EntryCapability<TTx>,
  groupID: string,
): DurableClock {
  const entry = 'writeVersion' in owner ? owner : entryCapability(owner)
  if (entry === null) throw new DurableClockError('Persistence requires a durable clock')
  const identity = entryClockOwner(entry)
  let groups = clocks.get(identity)
  if (groups === undefined) {
    groups = new Map()
    clocks.set(identity, groups)
  }
  let clock = groups.get(groupID)
  if (clock === undefined) {
    clock = { current: () => entry.writeVersion(groupID) }
    groups.set(groupID, clock)
  }
  return clock
}

export function propagateDurableClock<TWriter extends object>(
  result: TWriter,
  inputs: Array<object | undefined>,
): TWriter {
  const owners = inputs.filter((value): value is object => value !== undefined)
  const brands = owners.map(
    (owner) => Reflect.get(owner, durableClockOf) as DurableClock | undefined,
  )
  const clock = brands.find((value) => value !== undefined)
  if (clock === undefined) {
    return result
  }
  if (brands.some((value) => value !== clock))
    throw new DurableClockError('Missing or mixed durable clocks')
  return bindDurableClock(clock, result)
}
