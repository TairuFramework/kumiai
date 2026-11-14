import { createIntakeBudget, type IntakeBudget } from './intake-budget.js'

export type RetainedIngressEntry = {
  topicID: string
  logPosition: string
  bytes: Uint8Array
}

export type RetainedIngress = {
  budget: IntakeBudget
  add(entry: RetainedIngressEntry): void
  entries(): Array<RetainedIngressEntry>
  release(topicID: string, logPosition: string): void
  bytes(): number
  version(): number
  subscribe(fn: (entry: RetainedIngressEntry) => void): {
    entries: Array<RetainedIngressEntry>
    unsubscribe(): void
  }
}

export function createRetainedIngress(): RetainedIngress {
  const entries = new Map<string, RetainedIngressEntry>()
  const budget = createIntakeBudget()
  let bytes = 0
  let version = 0
  let subscriber: { notify: (entry: RetainedIngressEntry) => void } | undefined
  const key = (topicID: string, logPosition: string) => JSON.stringify([topicID, logPosition])
  return {
    budget,
    add: (entry) => {
      version += 1
      const id = key(entry.topicID, entry.logPosition)
      let stored = entries.get(id)
      if (stored == null) {
        stored = { ...entry }
        entries.set(id, stored)
        bytes += stored.bytes.byteLength
        budget.charge(stored.bytes.byteLength, stored)
      }
      subscriber?.notify(stored)
    },
    entries: () => [...entries.values()],
    release: (topicID, logPosition) => {
      const id = key(topicID, logPosition)
      const stored = entries.get(id)
      if (stored == null) return
      entries.delete(id)
      bytes -= stored.bytes.byteLength
      budget.release(stored.bytes.byteLength, stored)
    },
    bytes: () => bytes,
    version: () => version,
    subscribe: (notify) => {
      const subscription = { notify }
      subscriber = subscription
      return {
        entries: [...entries.values()],
        unsubscribe: () => {
          if (subscriber === subscription) subscriber = undefined
        },
      }
    },
  }
}

const retainedByOwner = new WeakMap<object, RetainedIngress>()

export function retainedIngressFor(owner: object): RetainedIngress {
  let retained = retainedByOwner.get(owner)
  if (retained == null) {
    retained = createRetainedIngress()
    retainedByOwner.set(owner, retained)
  }
  return retained
}
