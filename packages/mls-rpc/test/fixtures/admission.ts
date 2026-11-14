import type { AdmissionContext } from '@kumiai/rpc'

/** Crypto-only fixtures explicitly admit transitions without retained handler obligations. */
export const testAdmission: AdmissionContext = {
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
