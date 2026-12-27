import { normalizeDID } from '@kokuin/token'

import { createControllerHeadCache } from './embedded-resolver.js'
import type { GroupHandle } from './group-handle.js'
import { recordedProjectionFold } from './recorded-fold.js'
import { foldControl } from './registry.js'
import { isRemovedManager } from './removed-manager.js'

export async function managerEntries(group: GroupHandle): Promise<ReadonlySet<string>> {
  const controller = group.anchor.controller
  const result = new Set<string>()
  if (controller == null) return result
  const controllerHeadCache = createControllerHeadCache()
  const seen = new Set<string>()
  await foldControl({
    controllerHeadCache,
    tokens: group.tokenLookup(),
    entries: [...group.ledger],
    anchor: group.anchor,
    groupID: group.groupID,
    crypto: group.crypto,
    onDrop: ({ entryID }) => {
      seen.add(entryID)
    },
    onEntry: async ({ registry, verified, entryID }) => {
      if (seen.has(entryID)) return
      seen.add(entryID)
      const projection = registry.controllers.get(normalizeDID(controller))
      const folded = await recordedProjectionFold({
        controller,
        projection,
        options: { crypto: group.crypto, controllerHeadCache },
        copy: false,
      })
      if (
        folded?.ok &&
        [...folded.head.members].some(
          ([add, member]) =>
            member.effective &&
            normalizeDID(member.did) === normalizeDID(verified.issuer) &&
            !projection?.removedMembers.has(add),
        ) &&
        !(await isRemovedManager({
          registry,
          controllerHeadCache,
          controller,
          did: verified.issuer,
          crypto: group.crypto,
        }))
      )
        result.add(entryID)
    },
  })
  return result
}
