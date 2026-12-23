export function copyDeviceEvent<TValue>(value: TValue): TValue {
  if (
    value != null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const copy = { ...value }
    for (const key in copy) {
      if (key !== 'error') copy[key] = copyDeviceEvent(copy[key])
    }
    return copy
  }
  try {
    return structuredClone(value)
  } catch {
    return value
  }
}
