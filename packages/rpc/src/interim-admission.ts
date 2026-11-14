import type { AdmissionContext } from './admission.js'

// Interim until U3 Task 14: admits every eviction (pre-U3 behaviour).
export function createInterimAdmission(): AdmissionContext {
  return {
    admit: (report) => ({
      basis: 'coverage',
      key: report.key,
      lifecycleGeneration: report.lifecycleGeneration,
      transition: report.transition,
      version: 0,
      observationHealth: 0,
      durable: { writeVersion: 0, retainedIngress: 0 },
    }),
    validate: () => true,
  }
}
