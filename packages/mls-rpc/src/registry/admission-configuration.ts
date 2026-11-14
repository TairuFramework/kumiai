import {
  type AdmissionContext,
  type DurableClock,
  durableClockOf,
  type EvictionReport,
  type SubmitHook,
} from '@kumiai/rpc'

export type AdmissionExecution = { admission?: AdmissionContext; submit?: SubmitHook }

const admissions = new WeakMap<object, AdmissionContext>()

export function setAdmission(request: object, admission: AdmissionContext): void {
  admissions.set(request, admission)
}

export function admissionOf(request: object): AdmissionContext | undefined {
  return admissions.get(request)
}

export function transferAdmission(from: object, to: object): void {
  const admission = admissionOf(from)
  if (admission !== undefined) setAdmission(to, admission)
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
