import type { ConformanceDeviceStorage, ConformanceLocalLogStore } from '@kumiai/device-conformance'
import { createMemoryStore } from '@kumiai/hub-server'
import { createMemoryGroupStateWorld, type MemoryScope } from '@kumiai/mls-rpc-testing'

import { createGroupData, type GroupData, groupPorts } from './group.js'
import { createRecordData, type RecordData, recordPorts } from './records.js'

export type MemoryWrite = <T>(fn: (touch: (unit: string) => void) => T) => Promise<T>

export type MemoryDeviceWorldParams = { localLog?: { maxDepth?: number; maxRetention?: number } }
type Data = { records: RecordData; groups: Map<string, GroupData> }
type Transaction = {
  data: Data
  revisions: Map<string, number>
  writes: Set<string>
  resets: Set<string>
}

export function createMemoryDeviceWorld(params?: MemoryDeviceWorldParams): {
  open(): Promise<ConformanceDeviceStorage<MemoryScope>>
} {
  const { scopes } = createMemoryGroupStateWorld()
  const logOptions = {
    maxDepth: params?.localLog?.maxDepth,
    retention: { max: params?.localLog?.maxRetention },
  }
  const data: Data = { records: createRecordData(), groups: new Map() }
  const revisions = new Map<string, number>()
  const waiters: Array<() => void> = []
  const release = () => {
    reserved = null
    for (const resolve of waiters.splice(0)) resolve()
  }
  let reserved: MemoryScope | null = null
  const transactions = new Map<MemoryScope, Transaction>()
  const logs = new Map<string, ConformanceLocalLogStore>()
  const log = (id: string): ConformanceLocalLogStore => {
    let value = logs.get(id)
    if (value == null) {
      value = createMemoryStore(logOptions)
      logs.set(id, value)
    }
    return value
  }
  const state = (scope: MemoryScope): Data => {
    if (scope === scopes.base) return data
    const tx = transactions.get(scope)
    if (tx == null) throw new Error('Invalid transaction')
    return tx.data
  }
  const write = async <T>(
    scope: MemoryScope,
    fn: (touch: (unit: string) => void) => T,
  ): Promise<T> => {
    if (scope === scopes.base) {
      while (reserved != null) await new Promise<void>((resolve) => waiters.push(resolve))
      return fn((unit) => revisions.set(unit, (revisions.get(unit) ?? 0) + 1))
    }
    const tx = transactions.get(scope)
    if (tx == null) throw new Error('Invalid transaction')
    return fn((unit) => {
      tx.writes.add(unit)
    })
  }
  const touch = (scope: MemoryScope, unit: string) =>
    write(scope, (mark) => {
      mark(unit)
    })
  const groupUnit = (id: string, field: string) => `group:${JSON.stringify(id)}/${field}`
  const overlaps = (a: string, b: string): boolean =>
    a === b ||
    (a.endsWith('*') && b.startsWith(a.slice(0, -1))) ||
    (b.endsWith('*') && a.startsWith(b.slice(0, -1)))
  const publishGroup = (transaction: Transaction, unit: string) => {
    for (const [id, source] of transaction.data.groups) {
      const prefix = groupUnit(id, '')
      if (!unit.startsWith(prefix)) continue
      const field = unit.slice(prefix.length)
      const target = groupData(scopes.base, id)
      const copyMap = <TKey, TValue>(from: Map<TKey, TValue>, to: Map<TKey, TValue>, key: TKey) => {
        const value = from.get(key)
        if (value === undefined) to.delete(key)
        else to.set(key, structuredClone(value))
      }
      if (field === '*') data.groups.set(id, structuredClone(source))
      else if (field === 'journal') target.journal = structuredClone(source.journal)
      else if (field === 'refused') target.refused = structuredClone(source.refused)
      else if (field === 'recovery') target.recovery = structuredClone(source.recovery)
      else if (field === 'abandoned') target.abandoned = structuredClone(source.abandoned)
      else if (field === 'intent') target.intent = structuredClone(source.intent)
      else if (field === 'anchor') target.anchor = structuredClone(source.anchor)
      else if (field === 'cursor') target.cursor = structuredClone(source.cursor)
      else if (field === 'registration') target.registration = structuredClone(source.registration)
      else {
        const split = field.indexOf('/')
        const name = field.slice(0, split)
        const key = field.slice(split + 1)
        if (name === 'outbox') {
          if (key === '*') target.outbox = structuredClone(source.outbox)
          else copyMap(source.outbox, target.outbox, Number(key))
        } else {
          const parsed: unknown = key === '*' ? null : JSON.parse(key)
          if (name === 'cursors') {
            if (key === '*') target.cursors = structuredClone(source.cursors)
            else if (typeof parsed === 'string') copyMap(source.cursors, target.cursors, parsed)
          } else if (name === 'obligations' && typeof parsed === 'string')
            copyMap(source.obligations, target.obligations, parsed)
          else if (name === 'detached') {
            if (key === '*') target.detached = structuredClone(source.detached)
            else if (typeof parsed === 'string') copyMap(source.detached, target.detached, parsed)
          }
        }
      }
    }
  }
  const publish = (transaction: Transaction) => {
    for (const unit of transaction.writes) {
      const split = unit.indexOf(':')
      const kind = split < 0 ? unit : unit.slice(0, split)
      const key = unit.slice(split + 1)
      const source = transaction.data.records
      const target = data.records
      const copyEntry = <T>(from: Map<string, T>, to: Map<string, T>) => {
        const value = from.get(key)
        if (value === undefined) to.delete(key)
        else to.set(key, structuredClone(value))
      }
      if (kind === 'owner') target.owner = source.owner
      else if (kind === 'local') target.local = structuredClone(source.local)
      else if (kind === 'record') copyEntry(source.groups, target.groups)
      else if (kind === 'join') copyEntry(source.joins, target.joins)
      else if (kind === 'announcement' && !key.endsWith('*'))
        copyEntry(source.announcements, target.announcements)
      else if (kind === 'address') copyEntry(source.addresses, target.addresses)
      else if (kind === 'hub') copyEntry(source.hubs, target.hubs)
      else if (kind === 'group') publishGroup(transaction, unit)
      revisions.set(unit, (revisions.get(unit) ?? 0) + 1)
    }
  }
  const groupData = (scope: MemoryScope, id: string): GroupData => {
    const d = state(scope)
    let value = d.groups.get(id)
    if (value == null) {
      value = createGroupData()
      d.groups.set(id, value)
    }
    return value
  }
  const requireTransaction = (scope: MemoryScope): Transaction => {
    const tx = transactions.get(scope)
    if (tx == null) throw new Error('Transaction required')
    return tx
  }
  const storage: ConformanceDeviceStorage<MemoryScope> = {
    ...scopes,
    withTransaction: async (scope, fn) => {
      if (scope !== scopes.base) {
        state(scope)
        return fn(scope)
      }
      return scopes.withTransaction(scope, async (tx) => {
        const transaction: Transaction = {
          data: structuredClone(data),
          revisions: new Map(revisions),
          writes: new Set(),
          resets: new Set(),
        }
        transactions.set(tx, transaction)
        scopes.onCommit(tx, () => {
          if (transaction.writes.size > 0) {
            publish(transaction)
            for (const id of transaction.resets) logs.set(id, createMemoryStore(logOptions))
          }
          if (reserved === tx) release()
          transactions.delete(tx)
        })
        scopes.onRollback(tx, () => {
          if (reserved === tx) release()
          transactions.delete(tx)
        })
        const result = await fn(tx)
        if (transaction.writes.size > 0) {
          while (reserved != null && reserved !== tx)
            await new Promise<void>((resolve) => waiters.push(resolve))
          if (
            [...transaction.writes].some((unit) =>
              [...revisions].some(
                ([changed, revision]) =>
                  overlaps(unit, changed) && revision !== (transaction.revisions.get(changed) ?? 0),
              ),
            )
          )
            throw new Error('Storage conflict')
          reserved = tx
        }
        return result
      })
    },
    device: async (scope) => {
      state(scope)
      return recordPorts(
        () => state(scope).records,
        (fn) => write(scope, fn),
      )
    },
    group: async (scope, id) => {
      state(scope)
      const frames = await scopes.store(scope)
      const baseLog = () => {
        if (scope !== scopes.base) throw new Error('Local log requires base scope')
        return log(id)
      }
      const localLog: ConformanceLocalLogStore = {
        storeID: async () => baseLog().storeID(),
        subscribe: async (p) => {
          const store = baseLog()
          return write(scope, (mark) => {
            mark(groupUnit(id, 'localLog'))
            return store.subscribe(p)
          })
        },
        unsubscribe: async (p) => {
          const store = baseLog()
          return write(scope, (mark) => {
            mark(groupUnit(id, 'localLog'))
            return store.unsubscribe(p)
          })
        },
        publish: async (p) => {
          const store = baseLog()
          return write(scope, (mark) => {
            mark(groupUnit(id, 'localLog'))
            return store.publish(p)
          })
        },
        fetchTopic: async (p) => baseLog().fetchTopic(p),
      }
      return {
        ...groupPorts(
          () => groupData(scope, id),
          (fn) =>
            write(scope, (mark) =>
              fn((field) => {
                mark(groupUnit(id, field))
              }),
            ),
        ),
        localLog,
        pendingFrames: {
          list: async () =>
            (await frames.listOpened(id)).map((r) => {
              const detached = groupData(scope, id).detached.get(r.frame.id)
              return detached == null
                ? r
                : {
                    ...r,
                    frame: {
                      ...r.frame,
                      segment: detached.segment,
                      position: `!detached:${JSON.stringify([detached.source, detached.position])}`,
                    },
                  }
            }),
          complete: async (frameID) => {
            await frames.completeOpened(id, frameID)
            await write(scope, (mark) => {
              mark(groupUnit(id, `detached/${JSON.stringify(frameID)}`))
              groupData(scope, id).detached.delete(frameID)
            })
          },
          listDetached: async () =>
            [...groupData(scope, id).detached].map(([frameID, value]) => ({
              id: frameID,
              source: value.source,
              position: value.position,
            })),
        },
      }
    },
    clearMembership: async (scope, id) => {
      const tx = requireTransaction(scope)
      await touch(scope, groupUnit(id, '*'))
      await touch(scope, `announcement:${JSON.stringify([id]).slice(0, -1)},*`)
      const store = await scopes.store(scope)
      for (const frame of await store.listOpened(id)) await store.completeOpened(id, frame.frame.id)
      state(scope).groups.set(id, createGroupData())
      for (const [key, a] of state(scope).records.announcements)
        if (a.groupID === id) {
          await touch(scope, `announcement:${key}`)
          state(scope).records.announcements.delete(key)
        }
      tx.resets.add(id)
    },
    detachSource: async (scope, id) => {
      requireTransaction(scope)
      const source = state(scope).records.groups.get(id)?.source?.logSource
      if (source == null) throw new Error('Missing log source')
      for (const field of [
        'detached/*',
        'cursor',
        'cursors/*',
        'recovery',
        'abandoned',
        'outbox/*',
      ])
        await touch(scope, groupUnit(id, field))
      const d = groupData(scope, id)
      const store = await scopes.store(scope)
      const frames = await store.listOpened(id)
      const maximum = Math.max(
        0,
        ...frames.map((r) => d.detached.get(r.frame.id)?.segment ?? r.frame.segment),
      )
      for (const r of frames) {
        const old = d.detached.get(r.frame.id)
        if (old != null) old.segment -= maximum + 1
        else {
          d.detached.set(r.frame.id, {
            source,
            position: r.frame.position,
            segment: r.frame.segment - maximum - 1,
          })
        }
      }
      d.cursor = null
      d.cursors.clear()
      d.recovery = null
      d.abandoned = []
      for (const entry of d.outbox.values()) entry.lastAttempt = null
    },
  }
  return { open: async () => storage }
}
