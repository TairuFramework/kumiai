export type DeviceLifecycleState = {
  phase: 'pristine' | 'declaring' | 'starting' | 'started' | 'disposed'
  restoreDeclared: boolean
}

const policies = new WeakMap<object, DeviceLifecycleState>()

export function bindDeviceLifecycleState(binding: object, state: DeviceLifecycleState): void {
  // Replacing a registry cannot reopen debt reserved for restore quarantine.
  state.restoreDeclared ||= policies.get(binding)?.restoreDeclared === true
  if (state.restoreDeclared && state.phase === 'pristine') state.phase = 'declaring'
  policies.set(binding, state)
}

export function appFinalisationBlocked(binding: object): boolean {
  return policies.get(binding)?.restoreDeclared === true
}
