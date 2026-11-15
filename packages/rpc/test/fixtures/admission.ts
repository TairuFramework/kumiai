import type { AdmissionContext } from '../../src/admission.js'

/** Crypto-only fixtures have no retained-handler obligations. */
export const testAdmission: AdmissionContext = {
  admit: (report) => ({
    ...report,
    basis: 'coverage',
    version: 0,
    observationHealth: 0,
    durable: { writeVersion: 0, retainedIngress: 0 },
  }),
  validate: () => true,
}
