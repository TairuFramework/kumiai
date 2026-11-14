export const APP_DRAIN_SOFT_BUDGET_BYTES = 16 * 1024 * 1024
export const APP_DRAIN_FRAME_BYTES = 786_432

export type IntakeRequest = {
  limit: number
  /** Convert debt only after the observer has charged the occurrence's retained bytes. */
  observed(bytes: number): void
  release(observedBytes: number): void
}

type RequestDebt = { limit: number; debt: number; reserved: boolean }

/** Shared accounting for retained ciphertext and unsettled requests, across mux lifetimes. */
export type IntakeBudget = {
  bytes(): number
  charge(bytes: number): void
  release(bytes: number): void
  available(): boolean
  subscribe(listener: () => void): () => void
  open(params: {
    owner: object
    softBudget: number
    frameBytes: number
    inherited: Array<{ limit: number }>
    inventoryBytes: number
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
  const listeners = new Set<() => void>()
  const bytes = () => held + [...requests.values()].reduce((sum, request) => sum + request.debt, 0)
  const notify = () => {
    for (const listener of listeners) listener()
  }
  const budget: IntakeBudget = {
    bytes,
    charge: (amount) => {
      held += amount
      notify()
    },
    release: (amount) => {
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
      owner = params.owner
      softBudget = params.softBudget
      frameBytes = params.frameBytes
      // Inventory includes bytes already charged by the holder or another observation path.
      held = Math.max(held, params.inventoryBytes)
      for (const inherited of params.inherited) {
        if (!requests.has(inherited)) {
          const request = { limit: inherited.limit, debt: 0, reserved: false }
          requests.set(inherited, request)
          if ('settled' in inherited && inherited.settled instanceof Promise) {
            void inherited.settled
              .finally(() => {
                requests.delete(inherited)
                notify()
              })
              .catch(() => {})
          }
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
      if (owner === current) owner = undefined
    },
    active: (current) => owner === current,
    reserve: (requested = 100) => {
      const remaining = softBudget - bytes()
      if (remaining <= 0) return null
      const limit =
        owner == null
          ? requested
          : Math.min(requested, Math.max(1, Math.min(100, Math.floor(remaining / frameBytes))))
      const request: RequestDebt = {
        limit,
        debt: owner == null ? 0 : limit * frameBytes,
        reserved: owner != null,
      }
      const ticket: IntakeRequest = {
        limit,
        observed: (amount) => {
          if (!requests.has(ticket)) return
          request.debt = Math.max(0, request.debt - amount)
          notify()
        },
        release: (observedBytes) => {
          if (!requests.has(ticket)) return
          if (request.reserved) held += observedBytes
          requests.delete(ticket)
          notify()
        },
      }
      requests.set(ticket, request)
      notify()
      return ticket
    },
  }
  return budget
}
