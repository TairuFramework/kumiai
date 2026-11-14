import type { GroupKey } from './control/types.js'
import type { SubmitContext } from './handler-completion.js'

export type EvictionReport = {
  key: GroupKey
  lifecycleGeneration: number
  transition: string
  path: 'received' | 'own' | 'replacement'
  fromEpoch: number
  toEpoch: number
  removal: boolean
  evicted: Array<number>
}

export type CoverageToken = {
  basis: 'coverage' | 'exemption'
  transition: string
  key: GroupKey
  lifecycleGeneration: number
  version: number
  observationHealth: number
  durable: { writeVersion: number; retainedIngress: number }
}

export type AdmissionContext = {
  admit(report: EvictionReport): CoverageToken | null
  validate(token: CoverageToken, context: SubmitContext): boolean
}

export type AppDrainPrerequisite = { kind: 'app-drain'; report: EvictionReport }

/** Adapter-only rollback sentinel. Never surfaced to hosts. */
export class EvictionRefused extends Error {
  override name = 'EvictionRefused'
  #report: EvictionReport

  constructor(report: EvictionReport) {
    super('Epoch eviction requires an app drain')
    this.#report = report
  }

  get report(): EvictionReport {
    return this.#report
  }
}
