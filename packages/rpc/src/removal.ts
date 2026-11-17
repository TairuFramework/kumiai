import type { AdmissionContext, CoverageToken, EvictionReport } from './admission.js'
import type { SubmitHook } from './handler-completion.js'

// Connect the concrete MLS adapter to the live peer’s removal lifecycle.
type Callbacks = {
  prepare(
    token: CoverageToken,
    work?: () => Promise<{ remaining: number }>,
  ): Promise<{ remaining: number }>
  close(): void
  settled(committed: boolean): void
  retry(report: EvictionReport, error: unknown): void
}
type Lifecycle = Callbacks & {
  onDispose(fn: () => void): void
  onAbandon(fn: (transition?: string) => void): void
  abandon(transition?: string): void
  dispose(): void
}
const lifecycles = new WeakMap<AdmissionContext, Lifecycle>()
export function bindRemovalLifecycle(admission: AdmissionContext, callbacks: Callbacks): Lifecycle {
  const disposers = new Set<() => void>()
  const abandoners = new Set<(transition?: string) => void>()
  const lifecycle = {
    ...callbacks,
    onDispose(fn: () => void) {
      disposers.add(fn)
    },
    onAbandon(fn: (transition?: string) => void) {
      abandoners.add(fn)
    },
    abandon(transition?: string) {
      for (const fn of abandoners) fn(transition)
    },
    dispose() {
      for (const fn of disposers) fn()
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
