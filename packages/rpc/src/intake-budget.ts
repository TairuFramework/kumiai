import { defer } from '@sozai/async'

import { frameID } from './app-lane.js'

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
type IntakeObligationOccurrence = IntakeOccurrence & { epoch: number | null }
export type IntakeObligationState = {
  active(): boolean
  prefixUnknown: boolean
  retained(): Array<IntakeObligationOccurrence>
  retain(occurrence: IntakeObligationOccurrence): void
  settle(occurrence: IntakeOccurrence): void
}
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
  identifyFrame(topicID: string, bytes: Uint8Array): string
  obligations(): Array<{ key: string; state: IntakeObligationState }>
  charge(bytes: number, occurrence?: IntakeOccurrence): void
  release(bytes: number, occurrence?: IntakeOccurrence): void
  /** Inventory ownership ends on settlement or reservation closure. */
  retain(occurrence: IntakeInventoryEntry, owner: object): void
  /** Semantic retention stays charged until release, including between reservations. */
  obligationState(key: string): IntakeObligationState
  releaseObligation(key: string): void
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
  const states = new Map<string, IntakeObligationState & { release(): void }>()
  const charges = new Map<
    string,
    {
      holder?: number
      inventory: Map<object, { bytes: number; owner: object }>
      bytes: number
    }
  >()
  const frameIDs = new WeakMap<Uint8Array, Map<string, string>>()
  const identifyFrame = (topicID: string, bytes: Uint8Array): string => {
    let topics = frameIDs.get(bytes)
    if (topics === undefined) {
      topics = new Map()
      frameIDs.set(bytes, topics)
    }
    let id = topics.get(topicID)
    if (id === undefined) {
      id = frameID(topicID, bytes)
      topics.set(topicID, id)
    }
    return id
  }
  const occurrenceKey = (entry: IntakeOccurrence) =>
    JSON.stringify([entry.topicID, entry.logPosition, identifyFrame(entry.topicID, entry.bytes)])
  const listeners = new Set<() => void>()
  const bytes = () => held + [...requests.values()].reduce((sum, request) => sum + request.debt, 0)
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const updateCharge = (key: string) => {
    const charge = charges.get(key)
    if (charge == null) return
    let amount = charge.holder ?? 0
    for (const entry of charge.inventory.values()) amount = Math.max(amount, entry.bytes)
    held += amount - charge.bytes
    charge.bytes = amount
    if (charge.holder == null && charge.inventory.size === 0) charges.delete(key)
  }
  const retain = (occurrence: IntakeInventoryEntry, inventoryOwner: object, persistent = false) => {
    if (!persistent && owner !== inventoryOwner) return
    const key = occurrenceKey(occurrence)
    let charge = charges.get(key)
    if (charge == null) {
      charge = { inventory: new Map(), bytes: 0 }
      charges.set(key, charge)
    }
    const entry = { bytes: occurrence.bytes.byteLength, owner: inventoryOwner }
    charge.inventory.set(entry, entry)
    updateCharge(key)
    const release = () => {
      if (!charge.inventory.delete(entry)) return
      updateCharge(key)
      notify()
    }
    void occurrence.settled.then(release, release)
  }
  const close = (current: object) => {
    if (owner !== current) return
    owner = undefined
    for (const [key, charge] of charges) {
      for (const [id, entry] of charge.inventory) {
        if (entry.owner === current) charge.inventory.delete(id)
      }
      updateCharge(key)
    }
    for (const [ticket, request] of requests) {
      if (request.closeWith === current) requests.delete(ticket)
    }
  }
  const budget: IntakeBudget = {
    bytes,
    identifyFrame,
    obligations: () => [...states].map(([key, state]) => ({ key, state })),
    retain: (occurrence, inventoryOwner) => {
      retain(occurrence, inventoryOwner)
      notify()
    },
    obligationState: (key) => {
      let state = states.get(key)
      if (state != null) return state
      const unsettled = new Map<
        string,
        { occurrence: IntakeInventoryEntry & IntakeObligationOccurrence; settle(): void }
      >()
      let released = false
      const stateOwner = {}
      state = {
        active: () => !released,
        prefixUnknown: false,
        retained: () => [...unsettled.values()].map((entry) => entry.occurrence),
        retain: (occurrence) => {
          const id = occurrenceKey(occurrence)
          if (released || unsettled.has(id)) return
          const settled = defer<void>()
          const entry = { ...occurrence, settled: settled.promise }
          unsettled.set(id, { occurrence: entry, settle: () => settled.resolve() })
          retain(entry, stateOwner, true)
          notify()
        },
        settle: (occurrence) => {
          const id = occurrenceKey(occurrence)
          unsettled.get(id)?.settle()
          unsettled.delete(id)
        },
        release: () => {
          released = true
          for (const entry of unsettled.values()) entry.settle()
          unsettled.clear()
        },
      }
      states.set(key, state)
      return state
    },
    releaseObligation: (key) => {
      states.get(key)?.release()
      states.delete(key)
    },
    charge: (amount, occurrence) => {
      if (occurrence == null) held += amount
      else {
        const key = occurrenceKey(occurrence)
        let charge = charges.get(key)
        if (charge == null) {
          charge = { inventory: new Map(), bytes: 0 }
          charges.set(key, charge)
        }
        charge.holder = amount
        updateCharge(key)
      }
      notify()
    },
    release: (amount, occurrence) => {
      if (occurrence == null) held -= amount
      else {
        const key = occurrenceKey(occurrence)
        const charge = charges.get(key)
        if (charge != null) {
          charge.holder = undefined
          updateCharge(key)
        }
      }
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
      // Re-adoption restores all charges before waking any intake waiter.
      if (owner != null) close(owner)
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
      close(current)
      notify()
    },
    active: (current) => owner === current,
    reserve: (requested = 100) => {
      const remaining = softBudget - bytes()
      if (remaining <= 0) return null
      const reserved =
        owner != null || held > 0 || [...requests.values()].some((request) => request.reserved)
      const limit = reserved
        ? Math.min(requested, Math.max(1, Math.min(100, Math.floor(remaining / frameBytes))))
        : requested
      const settlement = defer<void>()
      const settled = settlement.promise
      const request: RequestDebt = {
        limit,
        debt: reserved ? limit * frameBytes : 0,
        reserved,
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
