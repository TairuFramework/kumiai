import type { AppPublicationPort } from '@kumiai/rpc'

import { propagateDurableClock } from './durable-clock.js'
import type { RegistryHandleAccess } from './registry/types.js'

export function createRegistryAppPublication(access: RegistryHandleAccess): AppPublicationPort {
  return propagateDurableClock(
    {
      assertRoot: () => access.assertPublicationEntry(),
      prepare: (entry, floor) => access.preparePublication(entry, floor),
      snapshot: (protocol) => access.publicationSnapshot(protocol),
    },
    [access],
  )
}
