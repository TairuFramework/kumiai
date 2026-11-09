import { deviceEntryCapability } from './device-entry-capability.js'
import { coordinatorBinding } from './entry-capability.js'
import { copyStoredValue, sameStoredValue } from './memory-incarnation-stores.js'
import type {
  DevicePackageAdapters,
  DevicePersistence,
  GroupTransaction,
  HubCleanupRow,
} from './persistence-types.js'

type CleanupRequester = { cancelled(): boolean; run(): Promise<void> }
type PassSlot = { active: Promise<void> | null; pending: Set<CleanupRequester> }
type Retry = { row: HubCleanupRow; delay: number; at: number; kind: 'adapter' | 'removal' }
const devices = new WeakMap<object, Map<string, PassSlot>>()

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
    slot = { active: null, pending: new Set() }
    slots.set(persistence.ownerDID, slot)
  }
  const deviceSlot = slot
  const retries = new Map<string, Retry>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let started: Promise<void> | null = null
  const cancelled = () => stopped || signal.aborted
  function clearTimer(): void {
    clearTimeout(timer)
    timer = undefined
  }

  function retry(row: HubCleanupRow, kind: Retry['kind'], unsupported = false): void {
    const previous = retries.get(row.id)
    const delay = Math.min((previous?.kind === kind ? previous.delay : 500) * 2, 60_000)
    retries.set(row.id, {
      row,
      delay,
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
      retries.delete(row.id)
    } catch {
      if (!cancelled()) retry(row, 'removal')
    }
  }

  async function clean(row: HubCleanupRow): Promise<void> {
    if (cancelled()) return
    let previous = retries.get(row.id)
    if (previous !== undefined && !sameStoredValue(previous.row, row)) {
      retries.delete(row.id)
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
    let next = Number.POSITIVE_INFINITY
    try {
      const rows = await capability.read(async (stores) =>
        copyStoredValue(await stores.cleanup.list()),
      )
      const ids = new Set(rows.map((row) => row.id))
      for (const id of retries.keys()) if (!ids.has(id)) retries.delete(id)
      for (const row of rows) {
        if (cancelled()) return
        try {
          await clean(row)
        } catch {
          // External and storage failures preserve debt; cleanup never changes group admission.
          if (!cancelled()) retry(row, 'adapter')
        }
        const pending = retries.get(row.id)
        if (pending !== undefined) {
          const expiry = row.notAfter * 1000
          const expiryRetry = pending.kind === 'removal' ? pending.at : Date.now()
          next = Math.min(next, pending.at, expiry > Date.now() ? expiry : expiryRetry)
        }
      }
    } catch {
      next = Date.now() + 1000
    } finally {
      if (!cancelled() && Number.isFinite(next)) {
        timer = setTimeout(kick, Math.max(0, Math.min(next - Date.now(), 2_147_483_647)))
      }
    }
  }

  const requester: CleanupRequester = {
    cancelled,
    async run() {
      clearTimer()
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
    clearTimer()
    deviceSlot.pending.delete(requester)
  }
  signal.addEventListener('abort', withdraw, { once: true })

  function runOnce(): Promise<void> {
    capability.assertRoot()
    if (cancelled()) return Promise.resolve()
    deviceSlot.pending.add(requester)
    if (deviceSlot.active !== null) return deviceSlot.active
    const active = Promise.resolve().then(async () => {
      try {
        while (deviceSlot.pending.size !== 0) {
          const batch = [...deviceSlot.pending]
          deviceSlot.pending.clear()
          const next = batch.find((request) => !request.cancelled())
          if (next === undefined) continue
          await next.run()
          // A cancelled pass cannot acknowledge another worker's coalesced request.
          if (next.cancelled()) {
            for (const request of batch) if (!request.cancelled()) deviceSlot.pending.add(request)
          }
        }
      } finally {
        if (deviceSlot.active === active) deviceSlot.active = null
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
