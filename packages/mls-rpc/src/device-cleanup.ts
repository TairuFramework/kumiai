import { getRetryDelay, toPromise } from '@sozai/async'

import { deviceEntryCapability } from './device-entry-capability.js'
import { coordinatorBinding } from './entry-capability.js'
import { copyStoredValue, sameStoredValue } from './memory-incarnation-stores.js'
import type {
  DevicePackageAdapters,
  DevicePersistence,
  GroupTransaction,
  HubCleanupRow,
} from './persistence-types.js'

type CleanupRequester = { cancelled(): boolean; run(): Promise<void>; kick(): void }
type Retry = { row: HubCleanupRow; attempts: number; at: number; kind: 'adapter' | 'removal' }
type PassSlot = {
  active: Promise<void> | null
  pending: Set<CleanupRequester>
  requesters: Set<CleanupRequester>
  retries: Map<string, Retry>
  readRetryAt: number
  timer: ReturnType<typeof setTimeout> | undefined
  timerOwner: CleanupRequester | null
}
const devices = new WeakMap<object, Map<string, PassSlot>>()

function clearDeviceTimer(slot: PassSlot): void {
  clearTimeout(slot.timer)
  slot.timer = undefined
  slot.timerOwner = null
}

function armDeviceTimer(slot: PassSlot, preferred: CleanupRequester | null = null): void {
  const previousOwner = slot.timerOwner
  clearDeviceTimer(slot)
  if (slot.active !== null) return
  let next = slot.readRetryAt
  if (!Number.isFinite(next)) {
    for (const retry of slot.retries.values()) {
      const expiry = retry.row.notAfter * 1000
      next = Math.min(
        next,
        retry.at,
        retry.kind === 'removal' && expiry <= Date.now() ? retry.at : expiry,
      )
    }
  }
  if (!Number.isFinite(next)) return
  const eligible = (request: CleanupRequester | null): request is CleanupRequester =>
    request !== null && slot.requesters.has(request) && !request.cancelled()
  const owner = eligible(preferred)
    ? preferred
    : eligible(previousOwner)
      ? previousOwner
      : [...slot.requesters].find((request) => !request.cancelled())
  if (owner === undefined) return
  const timer = setTimeout(
    () => {
      if (slot.timer !== timer) return
      clearDeviceTimer(slot)
      if (owner.cancelled()) armDeviceTimer(slot)
      else owner.kick()
    },
    Math.max(0, Math.min(next - Date.now(), 2_147_483_647)),
  )
  slot.timer = timer
  slot.timerOwner = owner
}

export function createDeviceCleanup<TTx extends GroupTransaction>(params: {
  persistence: DevicePersistence<TTx>
  packages: DevicePackageAdapters
  signal: AbortSignal
  assertDeviceNetwork(): void
}): { runOnce(): Promise<void>; kick(): void; stop(): Promise<void> } {
  const { persistence, packages, signal, assertDeviceNetwork } = params
  const participant = deviceEntryCapability(persistence)
  const coordinator = coordinatorBinding(persistence.groups)
  if (participant === null || coordinator === null)
    throw new TypeError('Cleanup requires a registered device participant')
  const capability = participant
  let slots = devices.get(coordinator)
  if (slots === undefined) {
    slots = new Map()
    devices.set(coordinator, slots)
  }
  let slot = slots.get(persistence.ownerDID)
  if (slot === undefined) {
    slot = {
      active: null,
      pending: new Set(),
      requesters: new Set(),
      retries: new Map(),
      readRetryAt: Number.POSITIVE_INFINITY,
      timer: undefined,
      timerOwner: null,
    }
    slots.set(persistence.ownerDID, slot)
  }
  const deviceSlot = slot
  let stopped = false
  let started: Promise<void> | null = null
  const cancelled = () => stopped || signal.aborted
  function retry(row: HubCleanupRow, kind: Retry['kind'], unsupported = false): void {
    const previous = deviceSlot.retries.get(row.id)
    const attempts = previous?.kind === kind ? previous.attempts + 1 : 1
    const delay = getRetryDelay(
      { maxAttempts: 1, backoff: { initialMs: 500, multiplier: 2, maxMs: 60_000, jitter: false } },
      attempts + 1,
    )
    deviceSlot.retries.set(row.id, {
      row,
      attempts,
      at: unsupported ? Number.POSITIVE_INFINITY : Date.now() + delay,
      kind,
    })
  }

  async function remove(row: HubCleanupRow): Promise<void> {
    try {
      if (cancelled()) return
      const before = await persistence.load()
      if (cancelled()) return
      await persistence.transition(
        { mutationID: crypto.randomUUID(), expectedRevision: before.revision, group: null },
        async (stores) => {
          const current = (await stores.cleanup.list()).find((value) => value.id === row.id)
          if (!cancelled() && sameStoredValue(current, row)) await stores.cleanup.remove(row.id)
        },
      )
      deviceSlot.retries.delete(row.id)
    } catch {
      if (!cancelled()) retry(row, 'removal')
    }
  }

  async function clean(row: HubCleanupRow): Promise<void> {
    if (cancelled()) return
    let previous = deviceSlot.retries.get(row.id)
    if (previous !== undefined && !sameStoredValue(previous.row, row)) {
      deviceSlot.retries.delete(row.id)
      previous = undefined
    }
    if (Date.now() >= row.notAfter * 1000) {
      if (previous?.kind === 'removal' && Date.now() < previous.at) return
      await remove(row)
      return
    }
    if (previous !== undefined && Date.now() < previous.at) return

    // Admission and actual invocation share one synchronous turn, after Read released D.
    const input = copyStoredValue(row)
    if (cancelled()) return
    assertDeviceNetwork()
    if (cancelled()) return
    const result = await packages.cleanup(input)
    if (cancelled()) return
    if (result === 'removed' || result === 'expired' || Date.now() >= row.notAfter * 1000)
      await remove(row)
    else retry(row, 'adapter', result === 'unsupported')
  }

  async function pass(): Promise<void> {
    try {
      const rows = await capability.read(async (stores) =>
        copyStoredValue(await stores.cleanup.list()),
      )
      deviceSlot.readRetryAt = Number.POSITIVE_INFINITY
      const ids = new Set(rows.map((row) => row.id))
      for (const id of deviceSlot.retries.keys()) if (!ids.has(id)) deviceSlot.retries.delete(id)
      for (const row of rows) {
        if (cancelled()) return
        try {
          await clean(row)
        } catch {
          // External and storage failures preserve debt; cleanup never changes group admission.
          if (!cancelled()) retry(row, 'adapter')
        }
      }
    } catch {
      deviceSlot.readRetryAt = Date.now() + 1000
    }
  }

  const requester: CleanupRequester = {
    cancelled,
    kick,
    async run() {
      clearDeviceTimer(deviceSlot)
      const running = pass()
      started = running
      try {
        await running
      } finally {
        if (started === running) started = null
      }
    },
  }
  function withdraw(): void {
    deviceSlot.pending.delete(requester)
    deviceSlot.requesters.delete(requester)
    if (deviceSlot.timerOwner === requester) armDeviceTimer(deviceSlot)
  }
  signal.addEventListener('abort', withdraw, { once: true })

  function runOnce(): Promise<void> {
    capability.assertRoot()
    if (cancelled()) return Promise.resolve()
    deviceSlot.requesters.add(requester)
    deviceSlot.pending.add(requester)
    if (deviceSlot.active !== null) return deviceSlot.active
    const active = toPromise(async () => {
      let selected: CleanupRequester | null = null
      try {
        while (deviceSlot.pending.size !== 0) {
          const batch = [...deviceSlot.pending]
          deviceSlot.pending.clear()
          const next = batch.find((request) => !request.cancelled())
          if (next === undefined) continue
          selected = next
          await next.run()
          // A cancelled pass cannot acknowledge another worker's coalesced request.
          if (next.cancelled()) {
            for (const request of batch) if (!request.cancelled()) deviceSlot.pending.add(request)
          }
        }
      } finally {
        if (deviceSlot.active === active) {
          deviceSlot.active = null
          armDeviceTimer(deviceSlot, selected)
        }
      }
    })
    deviceSlot.active = active
    return active
  }
  function kick(): void {
    void runOnce()
  }
  return {
    runOnce,
    kick,
    async stop() {
      stopped = true
      withdraw()
      signal.removeEventListener('abort', withdraw)
      await started
    },
  }
}
