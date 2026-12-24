import type { GroupHandle } from '@kumiai/mls'

import type { HandleAccess } from './access.js'
import { GroupStateErrors } from './error-registry.js'
import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { GroupStatePrecondition } from './group-state-scopes.js'
import type { LedgerEntrySlot } from './mls.js'

export type AdoptHandleParams<TScope> = {
  handle: GroupHandle
  guard: (live: GroupHandle) => void | Promise<void>
  precondition?: GroupStatePrecondition<TScope>
}
export type RegistryHandleAccessParams<TScope> = {
  registry: GroupHandleRegistry<TScope>
  groupID: string
  scope: TScope
  initialEpoch: number
  entrySlot?: LedgerEntrySlot
  adoptHandle?: (params: AdoptHandleParams<TScope>) => Promise<void>
  precondition?: (next: GroupHandle) => GroupStatePrecondition<TScope> | undefined
}

export function createRegistryHandleAccess<TScope>(
  params: RegistryHandleAccessParams<TScope>,
): HandleAccess {
  const { registry, groupID, scope, initialEpoch } = params
  return {
    epoch: () => registry.groupEpoch(groupID) ?? initialEpoch,
    admission: () => registry.groupAdmission(groupID),
    read: (fn) => registry.readHandle({ groupID, fn }),
    mutate: (fn) =>
      registry.withHandleReplacing({
        groupID,
        fn: async (working, persist) => {
          let updated = working
          const result = await fn(working, async (current) => {
            await persist(current)
            updated = current
          })
          return { result, updated }
        },
        scope,
        options: { entrySlot: params.entrySlot },
      }),
    encrypt: (message) => registry.encrypt({ groupID, ...message }),
    replace: async ({ next, guard }) => {
      const precondition = params.precondition?.(next)
      if (params.adoptHandle != null)
        await params.adoptHandle({ handle: next, guard, precondition })
      else {
        const replaced = await registry.replaceHandle({
          groupID,
          handle: next,
          scope,
          precondition,
          guard,
        })
        if (precondition != null && !replaced) {
          throw GroupStateErrors.create('GROUP_STATE_PRECONDITION_REFUSED', {
            message: 'Group state precondition refused',
          })
        }
      }
    },
    open: ({ fn }) => registry.openStaged(groupID, fn),
  }
}
