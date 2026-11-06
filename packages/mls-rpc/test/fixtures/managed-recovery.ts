import type { GroupHandle } from '@kumiai/mls'

import { sameStoredValue } from '../../src/memory-incarnation-stores.js'
import { DisplacedGroupHandleError, GroupStateConflictError } from '../../src/persistence-errors.js'
import { registryRecoveryCoordinator } from '../../src/registry/recovery-coordinator.js'
import { registryRetirement } from '../../src/registry/retirement.js'
import { registrySourceExecutor } from '../../src/registry/source-executor.js'
import { recoveryCandidateStaged } from '../../src/registry/switch.js'
import type {
  GroupHandleRegistry,
  ManagedRecoveryCandidate,
  RegistrySwitchParams,
} from '../../src/registry/types.js'

const managed = new WeakMap<
  GroupHandleRegistry,
  WeakMap<GroupHandle, { candidate: ManagedRecoveryCandidate; mutationID: string }>
>()

// Fixture handles remain available for independent expected-value and tampering assertions.
export async function manageRecoveryCandidate(
  registry: GroupHandleRegistry,
  handle: GroupHandle,
  params: RegistrySwitchParams,
): Promise<ManagedRecoveryCandidate> {
  registryRetirement(registry).assertEntry(() => params.source.key)
  const cached = managed.get(registry)?.get(handle)
  if (cached !== undefined) {
    if (cached.mutationID === params.write.mutationID) return cached.candidate
    const record = await registryRecoveryCoordinator(registry).readRecoveryRecord(
      params.source.key,
      params.write.source.authorisationID,
    )
    if (record?.stage === 'adopted') return cached.candidate
  }
  let source: ReturnType<typeof registrySourceExecutor>
  try {
    source = registrySourceExecutor(registry)
  } catch (cause) {
    throw new DisplacedGroupHandleError('Registry is disposed', { cause })
  }
  const binding = await source.control.admit(params.source.key, 'recovery')
  const candidate = (
    await source.executor.execute({
      binding,
      command: 'recovery.replay',
      input: {
        key: params.source.key,
        recordID: params.rejoinID,
        authorisationID: params.write.source.authorisationID,
      },
    })
  ).value
  const staged = recoveryCandidateStaged(source.executor, candidate)
  if (
    staged.epochAfter !== Number(handle.epoch) ||
    !sameStoredValue(staged.epochAuthenticator, handle.state.keySchedule.epochAuthenticator)
  )
    throw new GroupStateConflictError('Fixture handle differs from managed candidate')
  const rows =
    managed.get(registry) ??
    new WeakMap<GroupHandle, { candidate: ManagedRecoveryCandidate; mutationID: string }>()
  rows.set(handle, { candidate, mutationID: params.write.mutationID })
  managed.set(registry, rows)
  return candidate
}

export async function switchRecovery(
  registry: GroupHandleRegistry,
  handle: GroupHandle,
  params: RegistrySwitchParams,
) {
  return registry.switchIncarnation(await manageRecoveryCandidate(registry, handle, params), params)
}
