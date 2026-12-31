import type { ConformanceGroupStateStore } from '@kumiai/rpc-conformance'
import {
  testAdoptionObligationsConformance,
  testAnchorStoreConformance,
  testAppCursorStoreConformance,
  testAppOutboxConformance,
  testCommitJournalConformance,
  testGroupStateScopesConformance,
  testGroupStateStoreConformance,
  testRecoveryJournalConformance,
  testRegistrationStoreConformance,
} from '@kumiai/rpc-conformance'
import { afterEach, expect, test } from 'vitest'

import type { ConformanceDeviceGroupStore, ConformanceDeviceStorage } from './storage.js'
import { testAtomicity } from './test-atomicity.js'
import { testConflicts } from './test-conflicts.js'
import { testFrames } from './test-frames.js'
import { testLocalLog } from './test-local-log.js'
import { testRecords } from './test-records.js'
import { testTransactions } from './test-transactions.js'

export type DeviceStorageConformanceParams<TScope> = {
  label: string
  createWorld(): Promise<{
    open(): Promise<ConformanceDeviceStorage<TScope>>
    close?(): Promise<void>
  }>
  concurrentBaseReads: boolean
  concurrentTransactions: boolean
  anchored?: boolean
}

export function testDeviceStorageConformance<TScope>(
  params: DeviceStorageConformanceParams<TScope>,
): void {
  const closes: Array<() => Promise<void>> = []
  const open = async () => {
    const world = await params.createWorld()
    if (world.close != null) closes.push(world.close)
    return world.open()
  }
  afterEach(async () => {
    for (const close of closes.splice(0)) await close()
  })
  test(`device worlds reopen durable records and isolate data - ${params.label}`, async () => {
    const world = await params.createWorld()
    if (world.close != null) closes.push(world.close)
    const first = await world.open()
    const d = await first.device(first.base)
    await d.claimOwner('did:key:alice')
    const log = (await first.group(first.base, 'reopen')).localLog
    await log.subscribe({ subscriberDID: 'did:key:alice', topicID: 'topic' })
    const published = await log.publish({
      senderDID: 'did:key:alice',
      topicID: 'topic',
      payload: new Uint8Array([1]),
      retain: 'log',
      publishID: 'reopen',
    })
    const second = await world.open()
    const reopened = await second.device(second.base)
    expect(await reopened.claimOwner('did:key:bob')).toBe('did:key:alice')
    const reopenedLog = (await second.group(second.base, 'reopen')).localLog
    expect(await reopenedLog.storeID()).toBe(await log.storeID())
    expect(
      (await reopenedLog.fetchTopic({ subscriberDID: 'did:key:alice', topicID: 'topic' }))
        .messages[0]?.sequenceID,
    ).toBe(published.sequenceID)
    const isolated = await open()
    const isolatedDevice = await isolated.device(isolated.base)
    expect(await isolatedDevice.claimOwner('did:key:bob')).toBe('did:key:bob')
    const isolatedLog = (await isolated.group(isolated.base, 'reopen')).localLog
    await isolatedLog.subscribe({ subscriberDID: 'did:key:bob', topicID: 'topic' })
    expect(
      (await isolatedLog.fetchTopic({ subscriberDID: 'did:key:bob', topicID: 'topic' })).messages,
    ).toEqual([])
  })
  const group = () => {
    const creating = params.createWorld().then((value) => {
      if (value.close != null) closes.push(value.close)
      return value
    })
    return async (): Promise<ConformanceDeviceGroupStore> => {
      const world = await creating
      const s = await world.open()
      return s.group(s.base, 'conformance')
    }
  }
  testCommitJournalConformance({
    label: params.label,
    createJournal: () => {
      const g = group()
      return {
        get: async () => (await g()).commitJournal.get(),
        put: async (p) => (await g()).commitJournal.put(p),
        markAccepted: async (p) => (await g()).commitJournal.markAccepted(p),
        clear: async (p) => (await g()).commitJournal.clear(p),
        listRefused: async () => (await g()).commitJournal.listRefused(),
        acceptRefused: async (p) => (await g()).commitJournal.acceptRefused(p),
        forgetRefused: async () => (await g()).commitJournal.forgetRefused(),
      }
    },
  })
  testRecoveryJournalConformance({
    label: params.label,
    createJournal: () => {
      const g = group()
      return {
        get: async () => (await g()).recoveryJournal.get(),
        put: async (p) => (await g()).recoveryJournal.put(p),
        markPublished: async (p) => (await g()).recoveryJournal.markPublished(p),
        markAbandoned: async (p) => (await g()).recoveryJournal.markAbandoned(p),
        clear: async (p) => (await g()).recoveryJournal.clear(p),
        abandoned: async () => (await g()).recoveryJournal.abandoned(),
        forgetAbandonedBefore: async (p) => (await g()).recoveryJournal.forgetAbandonedBefore(p),
        getIntent: async () => (await g()).recoveryJournal.getIntent(),
        putIntent: async (p) => (await g()).recoveryJournal.putIntent(p),
        clearIntent: async () => (await g()).recoveryJournal.clearIntent(),
      }
    },
  })
  testAnchorStoreConformance({
    label: params.label,
    createStore: () => {
      const g = group()
      return {
        load: async () => (await g()).anchor.load(),
        save: async (p) => (await g()).anchor.save(p),
        reopen: async () => (await g()).anchor,
      }
    },
  })
  testAppOutboxConformance({
    label: params.label,
    createOutbox: () => {
      const g = group()
      let fail = false
      return {
        getCommitCursor: async () => (await g()).appOutbox.getCommitCursor(),
        putCommitCursor: async (p) => (await g()).appOutbox.putCommitCursor(p),
        list: async () => (await g()).appOutbox.list(),
        put: async (p) => {
          if (fail) {
            fail = false
            throw new Error('Refused')
          }
          const { appOutbox } = await g()
          await appOutbox.put(p)
        },
        remove: async (p) => (await g()).appOutbox.remove(p),
        clear: async () => (await g()).appOutbox.clear(),
        failNextPut: () => {
          fail = true
        },
      }
    },
  })
  if (params.anchored !== false)
    testAdoptionObligationsConformance({
      label: params.label,
      createStore: () => {
        const g = group()
        return {
          store: {
            list: async () => (await g()).adoptionObligations.list(),
            put: async (p) => (await g()).adoptionObligations.put(p),
            clear: async (p) => (await g()).adoptionObligations.clear(p),
          },
          restart: async () => (await g()).adoptionObligations,
        }
      },
    })
  testAppCursorStoreConformance({
    label: params.label,
    createFixture: async () => {
      const g = group()
      let fault: { landed: boolean } | null = null
      return {
        store: {
          load: async (p) => (await g()).appCursor.load(p),
          save: async (p) => {
            const f = fault
            fault = null
            if (f == null || f.landed) {
              const { appCursor } = await g()
              await appCursor.save(p)
            }
            if (f != null) throw new Error('Refused')
          },
        },
        reopen: async () => (await g()).appCursor,
        rejectNext: (p) => {
          fault = p
        },
      }
    },
  })
  if (params.anchored !== false)
    testRegistrationStoreConformance({
      label: params.label,
      createFixture: async () => {
        const g = group()
        let fault: { method: 'put' | 'clear'; landed: boolean } | null = null
        return {
          store: {
            get: async () => (await g()).registration.get(),
            put: async (p) => {
              const f = fault?.method === 'put' ? fault : null
              if (f != null) fault = null
              if (f == null || f.landed) {
                const { registration } = await g()
                await registration.put(p)
              }
              if (f != null) throw new Error('Refused')
            },
            clear: async () => {
              const f = fault?.method === 'clear' ? fault : null
              if (f != null) fault = null
              if (f == null || f.landed) {
                const { registration } = await g()
                await registration.clear()
              }
              if (f != null) throw new Error('Refused')
            },
          },
          reopen: async () => (await g()).registration,
          rejectNext: (p) => {
            fault = p
          },
        }
      },
    })
  const stores = new WeakMap<ConformanceGroupStateStore, ConformanceDeviceStorage<TScope>>()
  testGroupStateStoreConformance({
    label: params.label,
    createStore: async () => {
      const s = await open()
      const store = await s.store(s.base)
      stores.set(store, s)
      return store
    },
    listOpened: async (store, id) => {
      const s = stores.get(store)
      if (s == null) throw new Error('Missing storage')
      return (await s.group(s.base, id)).pendingFrames.list()
    },
  })
  testGroupStateScopesConformance({
    label: params.label,
    createScopes: async () => {
      const s = await open()
      return {
        ...s,
        store: async (scope) => {
          const store = await s.store(scope)
          stores.set(store, { ...s, base: scope })
          return store
        },
      }
    },
    listOpened: async (store, id) => {
      const s = stores.get(store)
      if (s == null) throw new Error('Missing storage')
      return (await s.group(s.base, id)).pendingFrames.list()
    },
    concurrentBaseReads: params.concurrentBaseReads,
    concurrentTransactions: params.concurrentTransactions,
  })
  testLocalLog(params, open)
  testConflicts(params, open)
  testAtomicity(params, open)
  testFrames(params)
  testRecords(params, open)
  testTransactions(params, open)
}
