import type { AdmissionContext, CoverageToken, EvictionReport } from './admission.js'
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
type Lifecycle = Callbacks & {
  onDispose(fn: () => void): void
  onCaptureAbandon(factory: (report: EvictionReport) => () => void): void
  captureAbandon(report: EvictionReport): () => void
  dispose(): void
}
const lifecycles = new WeakMap<AdmissionContext, Lifecycle>()
export function bindRemovalLifecycle(
  admission: AdmissionContext,
  callbacks: Callbacks,
  subscribeRetired?: (listener: (report: EvictionReport) => void) => () => void,
): Lifecycle {
  const disposers = new Set<() => void>()
  const abandoners = new Set<(report: EvictionReport) => () => void>()
  const cancelling = new Set<string>()
  const selection = (report: EvictionReport) =>
    JSON.stringify([
      report.key.groupID,
      report.key.incarnation,
      report.lifecycleGeneration,
      report.transition,
    ])
  const captureCleanup = (report: EvictionReport) =>
    [...abandoners].map((factory) => factory(report))
  const unsubscribe = subscribeRetired?.((report) => {
    if (!cancelling.has(selection(report))) for (const cleanup of captureCleanup(report)) cleanup()
  })
  const lifecycle = {
    ...callbacks,
    onDispose(fn: () => void) {
      disposers.add(fn)
    },
    onCaptureAbandon(factory: (report: EvictionReport) => () => void) {
      abandoners.add(factory)
    },
    captureAbandon(report: EvictionReport) {
      const cancel = callbacks.captureCancel(report)
      const cleanups = captureCleanup(report)
      const key = selection(report)
      let invoked = false
      return () => {
        if (invoked) return
        invoked = true
        cancelling.add(key)
        try {
          cancel()
          for (const cleanup of cleanups) cleanup()
        } finally {
          cancelling.delete(key)
        }
      }
    },
    dispose() {
      for (const fn of disposers) fn()
      unsubscribe?.()
      disposers.clear()
      abandoners.clear()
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
