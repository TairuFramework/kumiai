import {
  type GroupHandle,
  type GroupOptions,
  restoreGroupState,
  type SerializedGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import type { RealMember } from '@kumiai/mls-rpc-testing'
import type { PendingAppFrame } from '@kumiai/rpc'

import type { HandleAccess } from '../../src/access.js'
import { fixtureResolveControllerChain } from './controller-head.js'

export class RevisionConflictError extends Error {
  constructor(expected: number, actual: number) {
    super(`state revision ${expected} is stale; the row is at ${actual}`)
    this.name = 'RevisionConflictError'
  }
}

export type StoredRow = {
  epoch: number
  state: Uint8Array
  serialized: SerializedGroupState
  ledger: Array<string>
  revision: number
}

type SaveParams = {
  expected: number
  state: Uint8Array
  serialized: SerializedGroupState
  ledger: Array<string>
  record?: PendingAppFrame
  epoch?: number
}

export type TransactionalStore = {
  snapshot(): StoredRow
  save(params: SaveParams): Promise<void>
  records: Map<string, PendingAppFrame>
  settled(): Promise<void>
  bump(): void
  fork(): Promise<TransactionalStore>
  beforeWrite?: (() => void | Promise<void>) | undefined
}

export function createTransactionalStore(handle: GroupHandle): TransactionalStore {
  return storeOver(
    {
      epoch: Number(handle.epoch),
      state: serializeGroupState(handle).mlsState,
      serialized: serializeGroupState(handle),
      ledger: handle.ledgerTokens,
      revision: 0,
    },
    new Map(),
  )
}

function storeOver(initial: StoredRow, records: Map<string, PendingAppFrame>): TransactionalStore {
  let row = initial
  let tail: Promise<void> = Promise.resolve()
  const store: TransactionalStore = {
    snapshot: () => row,
    records,
    settled: () => tail,
    bump: () => {
      row = { ...row, revision: row.revision + 1 }
    },
    fork: async () => {
      await tail
      return storeOver({ ...row, state: row.state.slice() }, records)
    },
    save: ({ expected, state, serialized, ledger, record, epoch }) => {
      const write = tail.then(async () => {
        await store.beforeWrite?.()
        if (row.revision !== expected) throw new RevisionConflictError(expected, row.revision)
        row = {
          epoch: epoch ?? row.epoch,
          state: state.slice(),
          serialized,
          ledger,
          revision: expected + 1,
        }
        if (record != null && !store.records.has(record.frame.id)) {
          store.records.set(record.frame.id, record)
        }
      })
      tail = write.catch(() => {})
      return write
    },
  }
  return store
}

export type TransactionalAccess = {
  access: HandleAccess
  pending: {
    persistOpened(stagedState: Uint8Array, record: PendingAppFrame): Promise<void>
    list(): Promise<Array<PendingAppFrame>>
    complete(id: string): Promise<void>
  }
  live(): GroupHandle
}

export type CreateTransactionalAccessParams = {
  member: RealMember
  store: TransactionalStore
  callbacks?: Pick<GroupOptions, 'onLedgerEntries'>
}

export async function createTransactionalAccess({
  member,
  store,
  callbacks = {},
}: CreateTransactionalAccessParams): Promise<TransactionalAccess> {
  const restore = async (row: StoredRow): Promise<GroupHandle> => {
    return await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: {
        ...row.serialized,
        mlsState: row.state,
        epoch: row.epoch,
        ledgerEntries: JSON.stringify(row.ledger),
      },
      ...callbacks,
      resolveLedgerEntries: member.slot.resolve,
    })
  }

  let live = await restore(store.snapshot())
  let publishedAdmission = live.sendAdmission()
  let liveRevision = store.snapshot().revision
  let tail: Promise<void> = Promise.resolve()
  const locked = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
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
  const publish = (next: GroupHandle, revision: number): void => {
    if (revision <= liveRevision) return
    live = next
    liveRevision = revision
    publishedAdmission = next.sendAdmission()
  }

  let openTail: Promise<void> = Promise.resolve()
  let openRevision = -1

  const access: HandleAccess = {
    epoch: () => publishedAdmission.epoch,
    admission: () => publishedAdmission,
    read: (fn) => locked(async () => await fn(live)),
    mutate: (fn) =>
      locked(async () => {
        await store.settled()
        const row = store.snapshot()
        const working = await restore(row)
        let saved = false
        const result = await fn(working, async (current) => {
          if (current !== working) current.retainRecoveryReceipts(working.recoveryReceipts)
          await store.save({
            expected: row.revision,
            state: serializeGroupState(current).mlsState,
            serialized: serializeGroupState(current),
            ledger: current.ledgerTokens,
            epoch: Number(current.epoch),
          })
          saved = true
        })
        if (!saved) {
          await store.save({
            expected: row.revision,
            state: serializeGroupState(working).mlsState,
            serialized: serializeGroupState(working),
            ledger: working.ledgerTokens,
            epoch: Number(working.epoch),
          })
        }
        publish(working, row.revision + 1)
        return result
      }),
    encrypt: (message) => access.mutate((handle) => handle.encrypt(message)),
    replace: ({ next, guard }) =>
      locked(async () => {
        await store.settled()
        const row = store.snapshot()
        const held = await restore(row)
        await guard(held)
        next.retainRecoveryReceipts(held.recoveryReceipts)
        await store.save({
          expected: row.revision,
          state: serializeGroupState(next).mlsState,
          serialized: serializeGroupState(next),
          ledger: next.ledgerTokens,
          epoch: Number(next.epoch),
        })
        publish(next, row.revision + 1)
        next.confirmAdopted()
      }),
    open: ({ fn, persistOpened }) => {
      const run = openTail.then(async () => {
        while (true) {
          const row = await locked(async () => {
            await store.settled()
            return store.snapshot()
          })
          const working = await restore(row)
          let staged: { state: Uint8Array; record: PendingAppFrame } | undefined
          const result = await fn(working, async (state, record) => {
            staged = { state, record }
          })
          if (staged == null) return result
          openRevision = row.revision
          try {
            await persistOpened(staged.state, staged.record)
          } catch (error) {
            if (error instanceof Error && error.cause instanceof RevisionConflictError) continue
            throw error
          }
          await locked(async () => publish(working, row.revision + 1))
          return result
        }
      })
      openTail = run.then(
        () => {},
        () => {},
      )
      return run
    },
  }

  return {
    access,
    pending: {
      persistOpened: (state, record) =>
        store.save({
          expected: openRevision,
          state,
          serialized: store.snapshot().serialized,
          ledger: store.snapshot().ledger,
          record,
        }),
      list: async () => [...store.records.values()],
      complete: async (id) => {
        store.records.delete(id)
      },
    },
    live: () => live,
  }
}
