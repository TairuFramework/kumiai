import {
  type AdmissionContext,
  type DurableClock,
  durableClockOf,
  type EvictionReport,
  type QuiesceLease,
  type SubmitHook,
} from '@kumiai/rpc'

export type AdmissionExecution = {
  admission?: AdmissionContext
  submit?: SubmitHook
  lease?: QuiesceLease
  fenceRefused?: () => boolean
  drainSource?: (report: EvictionReport, unreadable: boolean) => Promise<void>
  prepareSource?: (work: () => Promise<{ remaining: number }>) => Promise<{ remaining: number }>
  settleSource?: () => void
  retrySource?: (error: unknown) => void
}

const admissions = new WeakMap<object, AdmissionExecution>()
export function setAdmissionExecution(request: object, execution: AdmissionExecution): void {
  admissions.set(request, execution)
}
export function admissionExecutionOf(request: object): AdmissionExecution {
  return admissions.get(request) ?? {}
}

export function setAdmission(request: object, admission: AdmissionContext): void {
  admissions.set(request, { ...admissions.get(request), admission })
}

export function admissionOf(request: object): AdmissionContext | undefined {
  return admissions.get(request)?.admission
}

export function transferAdmission(from: object, to: object): void {
  const execution = admissions.get(from)
  if (execution !== undefined) admissions.set(to, execution)
}

export class AdmissionMissingError extends Error {
  override name = 'AdmissionMissingError'
}

export function requireAdmission(
  request: object,
  report: EvictionReport,
  mode: 'managed' | 'portable-obligated' | 'unobligated',
): AdmissionContext {
  const admission = admissionOf(request)
  if (admission !== undefined) return admission
  if (mode !== 'unobligated') throw new AdmissionMissingError('Missing eviction admission')
  return {
    admit: () => ({
      basis: 'coverage',
      transition: report.transition,
      key: report.key,
      lifecycleGeneration: report.lifecycleGeneration,
      version: 0,
      observationHealth: 0,
      durable: { writeVersion: 0, retainedIngress: 0 },
    }),
    validate: () => true,
  }
}

type AdmissionAccess = { mode: 'managed' | 'portable-obligated'; lifecycleGeneration: number }
const accessModes = new WeakMap<object, AdmissionAccess>()

export function bindAdmissionAccess(access: object, source: AdmissionAccess): void {
  accessModes.set(access, source)
  if (source.mode === 'portable-obligated') {
    const clock = Reflect.get(access, durableClockOf) as DurableClock | undefined
    if (clock !== undefined) accessModes.set(clock, source)
  }
}

export function admissionAccess(access: object): {
  mode: 'managed' | 'portable-obligated' | 'unobligated'
  lifecycleGeneration: number
} {
  const clock = Reflect.get(access, durableClockOf) as DurableClock | undefined
  return (
    accessModes.get(access) ??
    (clock === undefined ? undefined : accessModes.get(clock)) ?? {
      mode: 'unobligated',
      lifecycleGeneration: 0,
    }
  )
}
