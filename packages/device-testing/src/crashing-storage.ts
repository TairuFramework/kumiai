import type { ConformanceDeviceStorage } from '@kumiai/device-conformance'

export class StorageCrashError extends Error {
  constructor() {
    super('Simulated storage crash')
    this.name = 'StorageCrashError'
  }
}

export type CrashingStorage<TScope> = {
  storage: ConformanceDeviceStorage<TScope>
  crashAfter(n: number): void
  writes(): number
}

export function createCrashingStorage<TScope>(
  base: ConformanceDeviceStorage<TScope>,
): CrashingStorage<TScope> {
  let count = 0
  let limit = Number.POSITIVE_INFINITY
  let crashed = false
  let tail = Promise.resolve()
  const check = () => {
    if (crashed) throw new StorageCrashError()
  }
  const acquire = async () => {
    const previous = tail
    const gate = Promise.withResolvers<void>()
    tail = gate.promise
    await previous
    try {
      check()
    } catch (error) {
      gate.resolve()
      throw error
    }
    return () => gate.resolve()
  }
  const committed = () => {
    count++
    if (count >= limit) crashed = true
    check()
  }
  const call = async <TValue>(
    scope: TScope,
    write: boolean,
    fn: () => Promise<TValue>,
  ): Promise<TValue> => {
    check()
    if (!write || base.isTransactionBound(scope)) {
      const value = await fn()
      check()
      return value
    }
    const release = await acquire()
    try {
      const value = await fn()
      committed()
      return value
    } finally {
      release()
    }
  }
  const storage: ConformanceDeviceStorage<TScope> = {
    base: base.base,
    isTransactionBound: (scope) => {
      check()
      return base.isTransactionBound(scope)
    },
    onCommit: (scope, callback) => {
      check()
      base.onCommit(scope, callback)
    },
    onRollback: (scope, callback) => {
      check()
      base.onRollback(scope, callback)
    },
    store: async (scope) => {
      check()
      const port = await base.store(scope)
      check()
      return {
        get: (...args) => call(scope, false, () => port.get(...args)),
        listGroupIDs: (...args) => call(scope, false, () => port.listGroupIDs(...args)),
        save: (...args) => call(scope, true, () => port.save(...args)),
        saveOpened: (...args) => call(scope, true, () => port.saveOpened(...args)),
        delete: (...args) => call(scope, true, () => port.delete(...args)),
        reserveSenderGenerations: (...args) =>
          call(scope, true, () => port.reserveSenderGenerations(...args)),
      }
    },
    device: async (scope) => {
      check()
      const port = await base.device(scope)
      check()
      return {
        claimOwner: (...args) => call(scope, true, () => port.claimOwner(...args)),
        groups: {
          get: (...args) => call(scope, false, () => port.groups.get(...args)),
          list: (...args) => call(scope, false, () => port.groups.list(...args)),
          insert: (...args) => call(scope, true, () => port.groups.insert(...args)),
          replace: (...args) => call(scope, true, () => port.groups.replace(...args)),
        },
        joins: {
          find: (...args) => call(scope, false, () => port.joins.find(...args)),
          put: (...args) => call(scope, true, () => port.joins.put(...args)),
          consume: (...args) => call(scope, true, () => port.joins.consume(...args)),
          cancel: (...args) => call(scope, true, () => port.joins.cancel(...args)),
          expire: (...args) => call(scope, true, () => port.joins.expire(...args)),
        },
        presence: {
          getLocal: (...args) => call(scope, false, () => port.presence.getLocal(...args)),
          listAnnouncements: (...args) =>
            call(scope, false, () => port.presence.listAnnouncements(...args)),
          putLocal: (...args) => call(scope, true, () => port.presence.putLocal(...args)),
          putAnnouncement: (...args) =>
            call(scope, true, () => port.presence.putAnnouncement(...args)),
          deleteAnnouncement: (...args) =>
            call(scope, true, () => port.presence.deleteAnnouncement(...args)),
        },
        hubs: {
          getAddress: (...args) => call(scope, false, () => port.hubs.getAddress(...args)),
          setAddress: (...args) => call(scope, true, () => port.hubs.setAddress(...args)),
          getServerDID: (...args) => call(scope, false, () => port.hubs.getServerDID(...args)),
          setServerDID: (...args) => call(scope, true, () => port.hubs.setServerDID(...args)),
        },
      }
    },
    group: async (scope, groupID) => {
      check()
      const port = await base.group(scope, groupID)
      check()
      return {
        commitJournal: {
          get: (...args) => call(scope, false, () => port.commitJournal.get(...args)),
          put: (...args) => call(scope, true, () => port.commitJournal.put(...args)),
          markAccepted: (...args) =>
            call(scope, true, () => port.commitJournal.markAccepted(...args)),
          clear: (...args) => call(scope, true, () => port.commitJournal.clear(...args)),
          listRefused: (...args) =>
            call(scope, false, () => port.commitJournal.listRefused(...args)),
          acceptRefused: (...args) =>
            call(scope, true, () => port.commitJournal.acceptRefused(...args)),
          forgetRefused: (...args) =>
            call(scope, true, () => port.commitJournal.forgetRefused(...args)),
        },
        recoveryJournal: {
          get: (...args) => call(scope, false, () => port.recoveryJournal.get(...args)),
          abandoned: (...args) => call(scope, false, () => port.recoveryJournal.abandoned(...args)),
          getIntent: (...args) => call(scope, false, () => port.recoveryJournal.getIntent(...args)),
          put: (...args) => call(scope, true, () => port.recoveryJournal.put(...args)),
          markPublished: (...args) =>
            call(scope, true, () => port.recoveryJournal.markPublished(...args)),
          markAbandoned: (...args) =>
            call(scope, true, () => port.recoveryJournal.markAbandoned(...args)),
          clear: (...args) => call(scope, true, () => port.recoveryJournal.clear(...args)),
          forgetAbandonedBefore: (...args) =>
            call(scope, true, () => port.recoveryJournal.forgetAbandonedBefore(...args)),
          putIntent: (...args) => call(scope, true, () => port.recoveryJournal.putIntent(...args)),
          clearIntent: (...args) =>
            call(scope, true, () => port.recoveryJournal.clearIntent(...args)),
        },
        anchor: {
          load: (...args) => call(scope, false, () => port.anchor.load(...args)),
          save: (...args) => call(scope, true, () => port.anchor.save(...args)),
        },
        appCursor: {
          load: (...args) => call(scope, false, () => port.appCursor.load(...args)),
          save: (...args) => call(scope, true, () => port.appCursor.save(...args)),
        },
        appOutbox: {
          getCommitCursor: (...args) =>
            call(scope, false, () => port.appOutbox.getCommitCursor(...args)),
          list: (...args) => call(scope, false, () => port.appOutbox.list(...args)),
          putCommitCursor: (...args) =>
            call(scope, true, () => port.appOutbox.putCommitCursor(...args)),
          put: (...args) => call(scope, true, () => port.appOutbox.put(...args)),
          remove: (...args) => call(scope, true, () => port.appOutbox.remove(...args)),
          clear: (...args) => call(scope, true, () => port.appOutbox.clear(...args)),
        },
        pendingFrames: {
          list: (...args) => call(scope, false, () => port.pendingFrames.list(...args)),
          listDetached: (...args) =>
            call(scope, false, () => port.pendingFrames.listDetached(...args)),
          complete: (...args) => call(scope, true, () => port.pendingFrames.complete(...args)),
        },
        registration: {
          get: (...args) => call(scope, false, () => port.registration.get(...args)),
          put: (...args) => call(scope, true, () => port.registration.put(...args)),
          clear: (...args) => call(scope, true, () => port.registration.clear(...args)),
        },
        adoptionObligations: {
          list: (...args) => call(scope, false, () => port.adoptionObligations.list(...args)),
          put: (...args) => call(scope, true, () => port.adoptionObligations.put(...args)),
          clear: (...args) => call(scope, true, () => port.adoptionObligations.clear(...args)),
        },
        localLog: {
          storeID: (...args) => call(scope, false, () => port.localLog.storeID(...args)),
          fetchTopic: (...args) => call(scope, false, () => port.localLog.fetchTopic(...args)),
          subscribe: (...args) => call(scope, true, () => port.localLog.subscribe(...args)),
          unsubscribe: (...args) => call(scope, true, () => port.localLog.unsubscribe(...args)),
          publish: (...args) => call(scope, true, () => port.localLog.publish(...args)),
        },
      }
    },
    clearMembership: (scope, groupID) =>
      call(scope, true, () => base.clearMembership(scope, groupID)),
    detachSource: (scope, groupID) => call(scope, true, () => base.detachSource(scope, groupID)),
    withTransaction: async (scope, fn) => {
      check()
      if (base.isTransactionBound(scope)) {
        const result = await base.withTransaction(scope, fn)
        check()
        return result
      }
      let release: (() => void) | undefined
      try {
        const result = await base.withTransaction(scope, async (tx) => {
          const value = await fn(tx)
          release = await acquire()
          return value
        })
        committed()
        return result
      } finally {
        release?.()
      }
    },
  }
  return {
    storage,
    crashAfter: (n) => {
      if (!Number.isSafeInteger(n) || n < 1)
        throw new Error('Crash boundary must be a positive integer')
      limit = count + n
    },
    writes: () => count,
  }
}
