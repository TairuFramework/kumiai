const IMMUTABLE = new WeakSet<object>()

export function freezeSnapshot<T>(value: T): T {
  const pending: Array<unknown> = [value]
  const visited = new Set<object>()
  for (const item of pending) {
    if (item == null || typeof item !== 'object' || IMMUTABLE.has(item) || visited.has(item))
      continue
    const prototype = Object.getPrototypeOf(item)
    if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null)
      return value
    visited.add(item)
    for (const child of Object.values(item)) pending.push(child)
  }
  for (const item of visited) {
    Object.freeze(item)
    IMMUTABLE.add(item)
  }
  return value
}

export function immutableSnapshot<T>(value: T): T {
  return value != null && typeof value === 'object' && IMMUTABLE.has(value)
    ? value
    : freezeSnapshot(structuredClone(value))
}
