import type { GroupHandle } from '@kumiai/mls'

import type { TransactionalHandleAccess } from './access.js'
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

type AddedPrecondition<TScope> = { check: GroupStatePrecondition<TScope> }

export function createRegistryHandleAccess<TScope>(
  params: RegistryHandleAccessParams<TScope>,
): TransactionalHandleAccess<TScope> {
  const { registry, groupID, scope, initialEpoch } = params
  const added = new WeakMap<GroupHandle, AddedPrecondition<TScope>>()

  const settleStoredState = async (): Promise<void> => {
    try {
      await registry.reload(groupID).dropped
    } catch {
      registry.invalidate(groupID)
    }
  }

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
    withPrecondition: (next, check) => {
      const registration = { check }
      added.set(next, registration)
      return () => {
        if (added.get(next) === registration) added.delete(next)
      }
    },
    replace: async ({ next, guard }) => {
      const registration = added.get(next)
      const own = params.precondition?.(next)
      let passed = false
      const precondition: GroupStatePrecondition<TScope> | undefined =
        registration == null
          ? own
          : async (tx, handle) => {
              if (own != null && !(await own(tx, handle))) return false
              if (!(await registration.check(tx, handle))) return false
              passed = tx !== scope
              return true
            }
      let replaced = true
      try {
        if (params.adoptHandle != null)
          await params.adoptHandle({ handle: next, guard, precondition })
        else
          replaced = await registry.replaceHandle({
            groupID,
            handle: next,
            scope,
            precondition,
            guard,
          })
      } catch (error) {
        if (passed) await settleStoredState()
        throw error
      }
      if (precondition != null && !replaced)
        throw GroupStateErrors.create('GROUP_STATE_PRECONDITION_REFUSED', {
          message: 'Group state precondition refused',
        })
    },
    open: ({ fn }) => registry.openStaged(groupID, fn),
  }
}
