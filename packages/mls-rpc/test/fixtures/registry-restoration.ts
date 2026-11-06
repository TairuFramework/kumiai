import type { GroupHandle } from '@kumiai/mls'
import { vi } from 'vitest'

import type { GroupTransaction } from '../../src/persistence-types.js'
import { createGroupHandleRegistry } from '../../src/registry/registry.js'
import * as restoration from '../../src/registry/restore.js'
import type { GroupHandleRegistryParams, ReadableGroupState } from '../../src/registry/types.js'

const restorations = new WeakMap<
  object,
  {
    state?: (record: ReadableGroupState) => Promise<GroupHandle>
    candidate?: (bytes: Uint8Array) => Promise<GroupHandle>
  }
>()
const realState = restoration.restoreRegistryState
const realCandidate = restoration.restoreRegistryCandidate
function instrumentRestoration(): void {
  if (!vi.isMockFunction(restoration.restoreRegistryState))
    vi.spyOn(restoration, 'restoreRegistryState').mockImplementation(
      (record, environment) =>
        restorations.get(environment.identity)?.state?.(record) ?? realState(record, environment),
    )
  if (!vi.isMockFunction(restoration.restoreRegistryCandidate))
    vi.spyOn(restoration, 'restoreRegistryCandidate').mockImplementation(
      (bytes, environment) =>
        restorations.get(environment.identity)?.candidate?.(bytes) ??
        realCandidate(bytes, environment),
    )
}

export function createFixtureRegistry<TTx extends GroupTransaction>(
  params: GroupHandleRegistryParams<TTx> & {
    restore?: (record: ReadableGroupState) => Promise<GroupHandle>
    restoreCandidate?: (bytes: Uint8Array) => Promise<GroupHandle>
  },
) {
  instrumentRestoration()
  const { restore, restoreCandidate, ...managed } = params
  const registry = createGroupHandleRegistry(managed)
  const previous = restorations.get(params.recovery.identity)
  restorations.set(params.recovery.identity, {
    state: restore ?? previous?.state,
    candidate: restoreCandidate ?? previous?.candidate,
  })
  return registry
}
