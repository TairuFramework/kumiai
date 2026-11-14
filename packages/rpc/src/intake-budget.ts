import { defer } from '@sozai/async'

export const APP_DRAIN_SOFT_BUDGET_BYTES = 16 * 1024 * 1024
export const APP_DRAIN_FRAME_BYTES = 786_432

export type IntakeRequest = {
  limit: number
  settled: Promise<void>
  /** Convert debt only after the observer has charged the occurrence's retained bytes. */
  observed(bytes: number): void
  /** Retained bytes belong to holder entries; this retires only request debt. */
  release(observedBytes: number): void
}

type IntakeOccurrence = { topicID: string; logPosition: string; bytes: Uint8Array }
export type IntakeInventoryEntry = IntakeOccurrence & { settled: Promise<void> }
export type IntakeInventory = Array<IntakeInventoryEntry>
type InheritedRequest = { limit: number; settled?: Promise<void> }
type RequestDebt = {
  limit: number
  debt: number
  reserved: boolean
  settled?: Promise<void>
  closeWith?: object
}

/** Shared accounting for retained ciphertext and unsettled requests, across mux lifetimes. */
export type IntakeBudget = {
  bytes(): number
  charge(bytes: number, occurrence?: IntakeOccurrence): void
  release(bytes: number, occurrence?: IntakeOccurrence): void
  /** Received traversal bytes survive close until their staging outcome settles. */
  retain(occurrence: IntakeInventoryEntry): void
  available(): boolean
  subscribe(listener: () => void): () => void
  open(params: {
    owner: object
    softBudget: number
    frameBytes: number
    inherited: Array<InheritedRequest>
    inventoryBytes: IntakeInventory
  }): void
  close(owner: object): void
  active(owner: object): boolean
  reserve(limit?: number): IntakeRequest | null
}

export function createIntakeBudget(): IntakeBudget {
  let held = 0
  let softBudget = APP_DRAIN_SOFT_BUDGET_BYTES
  let frameBytes = APP_DRAIN_FRAME_BYTES
  let owner: object | undefined
  const requests = new Map<object, RequestDebt>()
  const retained = new Map<string, IntakeOccurrence>()
  const inventory = new Map<string, Set<{ bytes: number; owner?: object }>>()
  const occurrenceKey = (entry: IntakeOccurrence) =>
    JSON.stringify([entry.topicID, entry.logPosition])
  const listeners = new Set<() => void>()
  const bytes = () => held + [...requests.values()].reduce((sum, request) => sum + request.debt, 0)
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const releaseInventory = (key: string, entry: { bytes: number }) => {
    const entries = inventory.get(key)
    if (entries == null || !entries.delete(entry)) return
    if (entries.size === 0) inventory.delete(key)
    held -= entry.bytes
  }
  const retain = (occurrence: IntakeInventoryEntry, inventoryOwner?: object) => {
    const key = occurrenceKey(occurrence)
    if (retained.has(key)) return
    const entry = { bytes: occurrence.bytes.byteLength, owner: inventoryOwner }
    let entries = inventory.get(key)
    if (entries == null) {
      entries = new Set()
      inventory.set(key, entries)
    }
    entries.add(entry)
    held += entry.bytes
    const release = () => {
      releaseInventory(key, entry)
      notify()
    }
    void occurrence.settled.then(release, release)
  }
  const budget: IntakeBudget = {
    bytes,
    retain: (occurrence) => {
      retain(occurrence)
      notify()
    },
    charge: (amount, occurrence) => {
      if (occurrence != null) {
        const key = occurrenceKey(occurrence)
        // Transfer inventory accounting when the holder acquires the same occurrence later.
        for (const entry of inventory.get(key) ?? []) releaseInventory(key, entry)
        retained.set(key, occurrence)
      }
      held += amount
      notify()
    },
    release: (amount, occurrence) => {
      if (occurrence != null) retained.delete(occurrenceKey(occurrence))
      held -= amount
      notify()
    },
    available: () => bytes() < softBudget,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    open: (params) => {
      if (owner != null) budget.close(owner)
      owner = params.owner
      softBudget = params.softBudget
      frameBytes = params.frameBytes
      for (const occurrence of params.inventoryBytes) retain(occurrence, owner)
      for (const inherited of params.inherited) {
        // Public mux snapshots identify a request by settlement, never expose its ticket.
        if (
          requests.has(inherited) ||
          (inherited.settled != null &&
            [...requests.values()].some((request) => request.settled === inherited.settled))
        )
          continue
        const request: RequestDebt = {
          limit: inherited.limit,
          debt: 0,
          reserved: false,
          settled: inherited.settled,
          closeWith: inherited.settled == null ? owner : undefined,
        }
        requests.set(inherited, request)
        if (inherited.settled != null) {
          const release = () => {
            requests.delete(inherited)
            notify()
          }
          void inherited.settled.then(release, release)
        }
      }
      for (const request of requests.values()) {
        if (request.reserved) continue
        request.reserved = true
        request.debt = request.limit * frameBytes
      }
      notify()
    },
    close: (current) => {
      if (owner !== current) return
      owner = undefined
      for (const [key, entries] of inventory) {
        for (const entry of entries) {
          if (entry.owner === current) releaseInventory(key, entry)
        }
      }
      for (const [ticket, request] of requests) {
        if (request.closeWith === current) requests.delete(ticket)
      }
      notify()
    },
    active: (current) => owner === current,
    reserve: (requested = 100) => {
      const remaining = softBudget - bytes()
      if (remaining <= 0) return null
      const limit =
        owner == null
          ? requested
          : Math.min(requested, Math.max(1, Math.min(100, Math.floor(remaining / frameBytes))))
      const settlement = defer<void>()
      const settled = settlement.promise
      const request: RequestDebt = {
        limit,
        debt: owner == null ? 0 : limit * frameBytes,
        reserved: owner != null,
        settled,
      }
      const ticket: IntakeRequest = {
        limit,
        settled,
        observed: (amount) => {
          if (!requests.has(ticket)) return
          request.debt = Math.max(0, request.debt - amount)
          notify()
        },
        release: (_observedBytes) => {
          if (!requests.delete(ticket)) return
          notify()
          settlement.resolve()
        },
      }
      requests.set(ticket, request)
      notify()
      return ticket
    },
  }
  return budget
}
