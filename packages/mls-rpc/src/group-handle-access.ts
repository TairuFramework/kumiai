import type { GroupHandle } from '@kumiai/mls'
import { equalBytes } from '@sozai/bytes'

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
  settlesAdoption?: true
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

  const access: TransactionalHandleAccess<TScope> = {
    epoch: () => registry.groupEpoch(groupID) ?? initialEpoch,
    admission: () => registry.groupAdmission(groupID),
    read: (fn) => registry.readHandle({ groupID, fn }),
    readCommitted: async (fn) => {
      if (registry.isTransactionBound(scope))
        throw GroupStateErrors.create('GROUP_STATE_UNCERTAIN', {
          message: `Committed state for group ${groupID} is unavailable inside a transaction`,
        })
      try {
        let committed:
          | { epoch: bigint; treeHash: Uint8Array; receipts: Array<Uint8Array> }
          | undefined
        const result = await registry.readCommitted({
          groupID,
          fn: (handle) => {
            committed = {
              epoch: handle.epoch,
              treeHash: handle.treeHash,
              receipts: handle.recoveryReceipts,
            }
            return fn(handle)
          },
        })
        const matches = await registry
          .readHandle({
            groupID,
            fn: (held) => {
              const receipts = held.recoveryReceipts
              return (
                committed != null &&
                held.epoch === committed.epoch &&
                equalBytes(held.treeHash, committed.treeHash) &&
                receipts.length === committed.receipts.length &&
                receipts.every((receipt, index) => {
                  const other = committed?.receipts[index]
                  return other != null && equalBytes(receipt, other)
                })
              )
            },
          })
          .catch(() => false)
        if (!matches) await settleStoredState()
        return result
      } catch (error) {
        await settleStoredState()
        throw error
      }
    },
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
        own == null && registration == null
          ? undefined
          : async (tx, handle) => {
              if (own != null && !(await own(tx, handle))) return false
              if (registration != null && !(await registration.check(tx, handle))) return false
              passed = true
              return true
            }
      const checkedGuard = async (live: GroupHandle): Promise<void> => {
        await guard(live)
        if (precondition == null) passed = true
      }
      try {
        if (params.adoptHandle != null)
          await params.adoptHandle({ handle: next, guard: checkedGuard, precondition })
        else
          await registry.replaceHandle({
            groupID,
            handle: next,
            scope,
            ...(precondition == null
              ? { guard: checkedGuard }
              : {
                  guard: async (live) => {
                    await checkedGuard(live)
                    if (next.epoch < live.epoch)
                      throw GroupStateErrors.create('GROUP_HANDLE_BEHIND', {
                        message: `Replacement handle for group ${groupID} is behind the held one`,
                      })
                  },
                  precondition: async (tx, handle) => {
                    if (await precondition(tx, handle)) return true
                    throw GroupStateErrors.create('GROUP_STATE_PRECONDITION_REFUSED', {
                      message: 'Group state precondition refused',
                    })
                  },
                }),
          })
      } catch (error) {
        if (passed && !registry.isTransactionBound(scope)) await settleStoredState()
        throw error
      }
    },
    open: ({ fn }) => registry.openStaged(groupID, fn),
  }
  if (
    !registry.isTransactionBound(scope) &&
    (params.adoptHandle == null || params.settlesAdoption === true)
  )
    access.settlesReplace = true
  if (!registry.isTransactionBound(scope))
    access.readLowestEpoch = () => {
      const readCommitted = access.readCommitted
      if (readCommitted == null) throw new Error('Missing committed reader')
      return readCommitted((handle) => Number(handle.epoch))
    }
  return access
}
