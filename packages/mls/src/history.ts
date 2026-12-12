import {
  type ControllerLog,
  didFromInception,
  type InceptionEvent,
  isControllerLog,
} from '@kokuin/controller'
import type { CryptoOptions } from '@kokuin/token'

import { foldControllerLog } from './controller-log.js'
import type { ControllerHeadResolutionOptions } from './embedded-resolver.js'
import type { TreeView } from './engine/tree.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { DEVICE_ENTRY_TYPE } from './registry.js'
import type { YieldOptions } from './types.js'

export const HISTORY_HORIZON = 2_379_223
export const MAX_EPOCH_EVENTS_FOR_LEAVES = 32
export const SETTLE_PROMPT_EPOCH_EVENTS = 24

export type EpochEventCountParams = {
  log: ControllerLog
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function epochEventCount({ log, ...options }: EpochEventCountParams): Promise<number> {
  const inception = log.chain[0]?.event
  if (inception?.t !== 'icp') throw new Error('Missing controller inception')
  const folded = await foldControllerLog({
    did: didFromInception(inception as InceptionEvent),
    log,
    options,
  })
  if (!folded.ok) throw new Error(folded.reason)
  return folded.applied.length
}

export type SettleAdvisoryParams = {
  log: ControllerLog
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function settleAdvisory({
  log,
  ...options
}: SettleAdvisoryParams): Promise<'ok' | 'prompt' | 'blocked'> {
  const count = await epochEventCount({ log, ...options })
  if (count > MAX_EPOCH_EVENTS_FOR_LEAVES) return 'blocked'
  return count >= SETTLE_PROMPT_EPOCH_EVENTS ? 'prompt' : 'ok'
}

const utf8 = new TextEncoder()

export function controllerLogSize(events: ReadonlyArray<unknown>): number {
  return events.reduce<number>(
    (total, event) => total + utf8.encode(JSON.stringify(event)).length,
    0,
  )
}

export function proofSize(value: unknown): number {
  return isControllerLog(value)
    ? controllerLogSize(value.chain) + controllerLogSize(value.events)
    : 0
}

export type HistorySizeParams = {
  tree: TreeView
  entries: ReadonlyArray<VerifiedLedgerEntry>
}

export function historySize({ entries }: HistorySizeParams): number {
  let size = 0
  for (const { entry } of entries) {
    if (
      entry.type !== DEVICE_ENTRY_TYPE ||
      entry.value == null ||
      typeof entry.value !== 'object'
    ) {
      continue
    }
    const proof = (entry.value as { proof?: unknown }).proof
    size += proofSize(proof)
  }
  return size
}
