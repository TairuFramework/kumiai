import { asLogPosition, digestAppliedCommit } from '@kumiai/rpc'

import { createLedgerEntrySlot } from '../../src/mls.js'
import type { RegistryHandleAccess } from '../../src/registry/types.js'
import { createRegistryGroupMLS } from '../../src/registry-group-mls.js'
import { testAdmission } from './admission.js'
import type { RegistryFixture } from './registry.js'

export async function applyManagedCommit(
  fixture: RegistryFixture,
  access: RegistryHandleAccess,
  commit: Uint8Array,
) {
  const port = await createRegistryGroupMLS({
    registry: fixture.registry,
    key: access.key,
    identity: fixture.identity,
    recovery: fixture.environment,
    entrySlot: createLedgerEntrySlot(),
    target: { targetID: 'fixture-hub', topicID: 'fixture-commits' },
  })
  const cursor = (await fixture.device.groups.ports(access.key).control.load()).cursor
  const position = asLogPosition(`${cursor?.position ?? ''}1`)
  const epoch = access.epoch()
  return await port.processCommit({
    admission: testAdmission,
    commit,
    context: {
      adoption: (staged) => ({
        mutationID: crypto.randomUUID(),
        changes: {
          commitOnce: null,
          cursor: { position, epoch: staged.epochAfter },
          putApplied: [
            {
              epoch,
              digest: digestAppliedCommit(commit),
              payloadDigest: digestAppliedCommit(commit),
              sequenceID: position,
              opID: null,
              removed: staged.removed,
            },
          ],
        },
      }),
    },
  })
}
