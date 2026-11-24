import type { AdmissionContext, CoverageToken, EvictionReport } from './admission.js'
import { AppDrainCoordinatorDisposedError, type DrainCoordinator } from './drain-coordinator.js'
import type { DrainOperationHandle } from './drain-operation.js'
import type { SubmitHook } from './handler-completion.js'

// Connect the concrete MLS adapter to the live peer’s removal lifecycle.
type Callbacks = {
  prepare(
    token: CoverageToken,
    work?: () => Promise<{ remaining: number }>,
  ): Promise<{ remaining: number }>
  captureCancel(report: EvictionReport): () => void
  close(): void
  settled(committed: boolean): void
  retry(report: EvictionReport, error: unknown): void
}
type CleanupFactory = (report: EvictionReport, handle: DrainOperationHandle) => () => void
type Lifecycle = Callbacks & {
  onDispose(fn: () => void): void
  operation(report: EvictionReport): DrainOperationHandle | undefined
  onCaptureAbandon(factory: CleanupFactory): void
  captureAbandon(report: EvictionReport): () => void
  dispose(): void
}
const lifecycles = new WeakMap<AdmissionContext, Lifecycle>()
export function bindRemovalLifecycle(admission: AdmissionContext, callbacks: Callbacks): Lifecycle {
  return bindLifecycle(admission, callbacks)
}

// Peer-only routing stays out of the public lifecycle binder.
export function bindPeerRemovalLifecycle(
  admission: AdmissionContext,
  callbacks: Callbacks,
  coordinator: Pick<DrainCoordinator, 'operation' | 'findOperation' | 'reportFor' | 'onRetired'>,
): Lifecycle {
  return bindLifecycle(admission, callbacks, coordinator)
}
function bindLifecycle(
  admission: AdmissionContext,
  callbacks: Callbacks,
  coordinator?: Pick<DrainCoordinator, 'operation' | 'findOperation' | 'reportFor' | 'onRetired'>,
): Lifecycle {
  const disposers = new Set<() => void>()
  const abandoners = new Set<CleanupFactory>()
  const local = new Map<string, DrainOperationHandle>()
  let disposed = false
  let generation = 0
  const operation = (report: EvictionReport) => {
    if (coordinator !== undefined) return coordinator.findOperation(report)
    const key = JSON.stringify([report.key, report.lifecycleGeneration, report.transition])
    let handle = local.get(key)
    if (handle === undefined) {
      handle = {
        selection: {
          key: report.key,
          lifecycleGeneration: report.lifecycleGeneration,
          transition: report.transition,
        },
        generation: ++generation,
      }
      local.set(key, handle)
    }
    return handle
  }
  const cleanups = new WeakMap<DrainOperationHandle, Map<CleanupFactory, () => void>>()
  const captureCleanup = (report: EvictionReport, handle: DrainOperationHandle) => {
    let owned = cleanups.get(handle)
    if (owned === undefined) {
      owned = new Map()
      cleanups.set(handle, owned)
    }
    const captured = [...abandoners].map((factory) => {
      let cleanup = owned.get(factory)
      if (cleanup === undefined) {
        const release = factory(report, handle)
        let invoked = false
        cleanup = () => {
          if (invoked) return
          invoked = true
          release()
        }
        owned.set(factory, cleanup)
      }
      return cleanup
    })
    return () => {
      for (const release of captured) release()
      for (const [key, candidate] of local) if (candidate === handle) local.delete(key)
    }
  }
  const unsubscribe = coordinator?.onRetired((handle) => {
    const report = coordinator.reportFor(handle)
    if (report !== undefined) captureCleanup(report, handle)()
  })
  const lifecycle = {
    ...callbacks,
    operation,
    onDispose(fn: () => void) {
      disposers.add(fn)
    },
    onCaptureAbandon(factory: CleanupFactory) {
      abandoners.add(factory)
    },
    captureAbandon(report: EvictionReport) {
      if (disposed) return () => {}
      let handle: DrainOperationHandle | undefined
      try {
        handle = coordinator?.operation(report) ?? operation(report)
      } catch (error) {
        if (error instanceof AppDrainCoordinatorDisposedError) return () => {}
        throw error
      }
      if (handle === undefined) return () => {}
      const cancel = callbacks.captureCancel(report)
      const cleanup = captureCleanup(report, handle)
      let invoked = false
      return () => {
        if (invoked) return
        invoked = true
        cancel()
        cleanup()
      }
    },
    dispose() {
      disposed = true
      for (const fn of disposers) fn()
      unsubscribe?.()
      disposers.clear()
      abandoners.clear()
      local.clear()
      lifecycles.delete(admission)
    },
  }
  lifecycles.set(admission, lifecycle)
  return lifecycle
}
export function removalLifecycle(admission: AdmissionContext | undefined) {
  return admission === undefined ? undefined : lifecycles.get(admission)
}
export function forwardRemovalLifecycle(from: AdmissionContext, to: AdmissionContext): void {
  const lifecycle = lifecycles.get(from)
  if (lifecycle !== undefined) lifecycles.set(to, lifecycle)
}
export function removalSubmission(admission: AdmissionContext): SubmitHook | undefined {
  const lifecycle = lifecycles.get(admission)
  return lifecycle === undefined ? undefined : { close: lifecycle.close }
}
