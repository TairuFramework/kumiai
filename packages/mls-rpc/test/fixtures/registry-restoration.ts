import type { GroupHandle } from '@kumiai/mls'
import { vi } from 'vitest'

import * as cleanup from '../../src/device-cleanup.js'
import type { GroupTransaction } from '../../src/persistence-types.js'
import { createGroupHandleRegistry } from '../../src/registry/registry.js'
import * as restoration from '../../src/registry/restore.js'
import type { SourceCryptoScope } from '../../src/registry/source-crypto-commands.js'
import type { GroupHandleRegistryParams, ReadableGroupState } from '../../src/registry/types.js'

const restorations = new WeakMap<
  object,
  {
    state?: (record: ReadableGroupState, scope?: SourceCryptoScope) => Promise<GroupHandle>
    candidate?: (bytes: Uint8Array) => Promise<GroupHandle>
  }
>()
const realState = restoration.restoreRegistryState
const realCandidate = restoration.restoreRegistryCandidate
const createCleanup = cleanup.createDeviceCleanup
const cleanups = new WeakMap<object, ReturnType<typeof createCleanup>>()
export function fixtureDeviceCleanup(device: object) {
  const worker = cleanups.get(device)
  if (worker === undefined) throw new Error('Missing registry device cleanup worker')
  return worker
}
function instrumentRestoration(): void {
  if (!vi.isMockFunction(restoration.restoreRegistryState))
    vi.spyOn(restoration, 'restoreRegistryState').mockImplementation(
      (record, environment, scope) =>
        restorations.get(environment.identity)?.state?.(record, scope) ??
        realState(record, environment, scope),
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
    restore?: (record: ReadableGroupState, scope?: SourceCryptoScope) => Promise<GroupHandle>
    restoreCandidate?: (bytes: Uint8Array) => Promise<GroupHandle>
  },
) {
  instrumentRestoration()
  if (!vi.isMockFunction(cleanup.createDeviceCleanup))
    vi.spyOn(cleanup, 'createDeviceCleanup').mockImplementation((params) => {
      const worker = createCleanup(params)
      cleanups.set(params.persistence, worker)
      return worker
    })
  const { restore, restoreCandidate, ...managed } = params
  const registry = createGroupHandleRegistry(managed)
  const previous = restorations.get(params.recovery.identity)
  restorations.set(params.recovery.identity, {
    state: restore ?? previous?.state,
    candidate: restoreCandidate ?? previous?.candidate,
  })
  return registry
}
