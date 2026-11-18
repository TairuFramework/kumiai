import type { AdmissionContext } from './admission.js'
import type { AppDrainExemption } from './crypto.js'

export type AppDrainSkipParams = { topics?: Array<string>; unknownExtent?: true }
export class AppDrainSupersededError extends Error {
  override name = 'AppDrainSupersededError'
  constructor() {
    super('App drain selection was superseded')
  }
}

export class AppDrainUnknownExtentError extends Error {
  override name = 'AppDrainUnknownExtentError'
  constructor() {
    super('App drain extent is unknown; explicit unknownExtent authority is required')
  }
}

export class AppDrainSourceUnreadableError extends Error {
  override name = 'AppDrainSourceUnreadableError'
  constructor() {
    super('Source application extent is unreadable; explicit unknownExtent authority is required')
  }
}

type GiveUp = (cause: AppDrainExemption['cause']) => Promise<void>
const giveUps = new WeakMap<object, GiveUp>()
const admissions = new WeakMap<object, AdmissionContext>()
export function sourceDrainAdmission(peer: object): AdmissionContext | undefined {
  return admissions.get(peer)
}
export function bindSourceDrainAdmission(peer: object, admission: AdmissionContext): void {
  admissions.set(peer, admission)
}
const obligations = new WeakMap<object, Array<string>>()
/** Null means an attached custom peer has not supplied an obligation inventory. */
export function appDrainObligatedProtocols(peer: object): Array<string> | null {
  const protocols = obligations.get(peer)
  return protocols === undefined ? null : [...protocols]
}
/** Package bridge for registry-owned explicit recovery, without widening skip authority. */
export function bindAppDrainGiveUp(peer: object, giveUp: GiveUp, protocols?: Array<string>): void {
  giveUps.set(peer, giveUp)
  if (protocols !== undefined) obligations.set(peer, [...protocols])
}
export async function giveUpAppDrain(
  peer: object,
  cause: 'manual-recovery' | 'successor',
): Promise<void> {
  await giveUps.get(peer)?.(cause)
}
