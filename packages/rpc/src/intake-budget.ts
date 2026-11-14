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
/** Scalar inventory has no occurrence identity and is released at close. */
export type IntakeInventory = number | Array<IntakeInventoryEntry>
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
  const retained = new Set<IntakeOccurrence>()
  const inventory = new Set<{ bytes: number }>()
  const listeners = new Set<() => void>()
  const bytes = () => held + [...requests.values()].reduce((sum, request) => sum + request.debt, 0)
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const releaseInventory = (entry: { bytes: number }) => {
    if (!inventory.delete(entry)) return
    held -= entry.bytes
    notify()
  }
  const budget: IntakeBudget = {
    bytes,
    charge: (amount, occurrence) => {
      if (occurrence != null) retained.add(occurrence)
      held += amount
      notify()
    },
    release: (amount, occurrence) => {
      if (occurrence != null) retained.delete(occurrence)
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
      if (typeof params.inventoryBytes === 'number') {
        const entry = { bytes: params.inventoryBytes }
        inventory.add(entry)
        held += entry.bytes
      } else {
        for (const occurrence of params.inventoryBytes) {
          // Only the same holder-backed occurrence shares its existing charge.
          if (
            [...retained].some(
              (entry) =>
                entry.topicID === occurrence.topicID &&
                entry.logPosition === occurrence.logPosition &&
                entry.bytes === occurrence.bytes,
            )
          )
            continue
          const entry = { bytes: occurrence.bytes.byteLength }
          inventory.add(entry)
          held += entry.bytes
          void occurrence.settled.then(
            () => releaseInventory(entry),
            () => releaseInventory(entry),
          )
        }
      }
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
      for (const entry of inventory) releaseInventory(entry)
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
