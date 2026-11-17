import type { AppDrainExemption } from './crypto.js'

export type AppDrainSkipParams = { topics?: Array<string>; unknownExtent?: true }
export class AppDrainUnknownExtentError extends Error {
  override name = 'AppDrainUnknownExtentError'
  constructor() {
    super('App drain extent is unknown; explicit unknownExtent authority is required')
  }
}

type GiveUp = (cause: AppDrainExemption['cause']) => Promise<void>
const giveUps = new WeakMap<object, GiveUp>()
/** Package bridge for registry-owned explicit recovery, without widening skip authority. */
export function bindAppDrainGiveUp(peer: object, giveUp: GiveUp): void {
  giveUps.set(peer, giveUp)
}
export async function giveUpAppDrain(
  peer: object,
  cause: 'manual-recovery' | 'successor',
): Promise<void> {
  await giveUps.get(peer)?.(cause)
}
