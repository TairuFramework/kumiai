import type { CapturedRecapture, StoredRejoinRecord } from '@kumiai/rpc'

import { entryCapability } from '../../src/entry-capability.js'
import type { GroupKey, GroupPersistence, GroupTransaction } from '../../src/persistence-types.js'
import { authenticateRecoveryReply } from '../../src/recovery.js'
import { recoveryRequestKey, retainRecoveryRequest } from '../../src/recovery-request-keys.js'
import { registrySourceExecutor } from '../../src/registry/source-executor.js'
import {
  ownedRecoveryScope,
  scopedRecoveryEnvironment,
} from '../../src/registry/source-recovery-commands.js'
import type { GroupHandleRegistry } from '../../src/registry/types.js'
import type { RegistryFixture } from './registry.js'

// Direct primitive assertions keep managed reference resolution inside an admitted owner.
export async function inspectFixtureRecoveryReply(
  fixture: RegistryFixture,
  key: GroupKey,
  reply: Omit<CapturedRecapture, 'epochFloor'>,
) {
  const entry = entryCapability(fixture.device.groups)
  if (entry === null) throw new Error('Missing fixture owner')
  const source = registrySourceExecutor(fixture.registry)
  const binding = await source.control.admit(key, 'recovery')
  return await entry.read(key.groupID, async (reads) => {
    const scope = await ownedRecoveryScope(source.executor, binding, reads)
    const environment = scopedRecoveryEnvironment(fixture.environment, scope)
    const trust = await reads.trust()
    if (trust === null) throw new Error('Missing fixture trust')
    return await authenticateRecoveryReply({
      ...reply,
      trust,
      options: environment.options,
      requestKey: await recoveryRequestKey(reads, binding, reply.requestKey, {
        requestID: reply.requestID,
      }),
    })
  })
}

// Only fixture construction imports caller-owned raw keys into the private request vault.
export async function registerUnmanagedFixtureRequest<TTx extends GroupTransaction>(
  registry: GroupHandleRegistry,
  persistence: GroupPersistence<TTx>,
  record: StoredRejoinRecord,
): Promise<void> {
  const entry = entryCapability(persistence)
  if (entry === null) throw new Error('Missing fixture owner')
  const source = registrySourceExecutor(registry)
  const binding = await source.control.admit(record.source.key, 'recovery')
  record.requestKey = await entry.read(record.source.key.groupID, async (reads) =>
    retainRecoveryRequest(reads, binding, record.requestID, record.requestKey, source.executor),
  )
}
