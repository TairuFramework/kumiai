import {
  assertRetainsKnownEffects,
  type GroupHandle,
  type GroupHandleEncryptParams,
} from '@kumiai/mls'
import type { PendingAppFrame, SendAdmission } from '@kumiai/rpc'

import type { GroupStatePrecondition } from './group-state-scopes.js'

type PersistOpened = (stagedState: Uint8Array, record: PendingAppFrame) => Promise<void>

export type HandleAccessReplaceParams = {
  next: GroupHandle
  guard: (live: GroupHandle) => Promise<void>
}

export type HandleAccessOpenParams<TValue> = {
  fn: (handle: GroupHandle, persistOpened: PersistOpened) => Promise<TValue>
  persistOpened: PersistOpened
}

export type HandleAccess<TScope = unknown> = {
  settlesReplace?: true
  readLowestEpoch?: () => Promise<number>
  readCommitted?: <TValue>(fn: (handle: GroupHandle) => TValue | Promise<TValue>) => Promise<TValue>
  epoch(): number
  admission(): SendAdmission
  read<TValue>(fn: (handle: GroupHandle) => TValue | Promise<TValue>): Promise<TValue>
  mutate<TValue>(
    fn: (handle: GroupHandle, persist: (handle: GroupHandle) => Promise<void>) => Promise<TValue>,
  ): Promise<TValue>
  encrypt(params: GroupHandleEncryptParams): Promise<Uint8Array>
  replace(params: HandleAccessReplaceParams): Promise<void>
  open<TValue>(params: HandleAccessOpenParams<TValue>): Promise<TValue>
  withPrecondition?: (next: GroupHandle, precondition: GroupStatePrecondition<TScope>) => () => void
}

export type TransactionalHandleAccess<TScope> = HandleAccess<TScope> &
  Required<Pick<HandleAccess<TScope>, 'withPrecondition'>>

export function retainsKnownEffects(next: GroupHandle): (live: GroupHandle) => Promise<void> {
  return async (live) => {
    const controller = live.anchor.controller
    if (controller != null)
      await assertRetainsKnownEffects({
        controller,
        known: live.registry,
        candidate: next.registry,
        crypto: live.crypto,
      })
  }
}

export type GuardedReplaceParams = {
  access: HandleAccess
  next: GroupHandle
}

export async function guardedReplace({ access, next }: GuardedReplaceParams): Promise<void> {
  const guard = retainsKnownEffects(next)
  let ran = false
  await access.replace({
    next,
    guard: async (live) => {
      await guard(live)
      ran = true
    },
  })
  if (!ran) throw new Error('HandleAccess.replace did not run its guard')
}

export type SimpleHandleAccessParams = {
  handle: () => GroupHandle
  adopt: (next: GroupHandle) => void | Promise<void>
  persist?: (handle: GroupHandle) => void | Promise<void>
}

export function simpleHandleAccess(params: SimpleHandleAccessParams): HandleAccess {
  let publishedAdmission = params.handle().sendAdmission()
  let tail: Promise<void> = Promise.resolve()
  const serialise = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
    const previous = tail
    let release: () => void = () => {}
    tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
  const save = async (handle: GroupHandle): Promise<void> => {
    await params.persist?.(handle)
  }

  const access: HandleAccess = {
    epoch: () => publishedAdmission.epoch,
    admission: () => publishedAdmission,
    read: (fn) => serialise(async () => await fn(params.handle())),
    mutate: (fn) =>
      serialise(async () => {
        const handle = params.handle()
        let saved = false
        const persist = async (current: GroupHandle): Promise<void> => {
          if (current !== handle) current.retainRecoveryReceipts(handle.recoveryReceipts)
          await save(current)
          saved = true
        }
        const result = await fn(handle, persist)
        if (!saved) await save(handle)
        publishedAdmission = handle.sendAdmission()
        return result
      }),
    encrypt: (message) => access.mutate((handle) => handle.encrypt(message)),
    replace: ({ next, guard }) =>
      serialise(async () => {
        await guard(params.handle())
        next.retainRecoveryReceipts(params.handle().recoveryReceipts)
        await save(next)
        await params.adopt(next)
        publishedAdmission = next.sendAdmission()
        next.confirmAdopted()
      }),
    open: ({ fn, persistOpened }) =>
      serialise(async () => {
        const handle = params.handle()
        const result = await fn(handle, persistOpened)
        publishedAdmission = handle.sendAdmission()
        return result
      }),
  }
  return access
}
