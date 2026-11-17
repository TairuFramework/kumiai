import type { GroupHandle } from '@kumiai/mls'
import type {
  AnchorSlot,
  AnchorStore,
  ControlStore,
  GroupKey,
  PublicControlSnapshot,
  SaveControlBuild,
} from '@kumiai/rpc'

import type { HandleAccess, UnmanagedControlHandleAccess } from '../access.js'
import type { createControlValidationPort } from '../control-validation.js'
import type { AdmissionExecution } from './admission-configuration.js'
import type { SourceCryptoScope } from './source-crypto-commands.js'
import type { SourceBinding } from './source-executor-types.js'
import type { GroupHandleRegistry, RegistryHandleAccess } from './types.js'

export type RegistryControlBatchEntry = {
  key: GroupKey
  entryLabelKey: object
  registry?: GroupHandleRegistry
  run<T>(input: {
    binding?: SourceBinding
    source: string
    signal?: AbortSignal
    prepare(scope: {
      execution: AdmissionExecution
      access: UnmanagedControlHandleAccess
      control: ControlStore
      anchor: AnchorStore
      saveBuilt: SaveControlBuild
      sourceScope: SourceCryptoScope
    }): Promise<T>
  }): Promise<{
    value: T
    epoch: number
    control: PublicControlSnapshot
    anchor: AnchorSlot | null
  }>
}

const bindings = new WeakMap<
  RegistryHandleAccess | HandleAccess | UnmanagedControlHandleAccess,
  RegistryControlBatchEntry
>()
const restorers = new WeakMap<
  UnmanagedControlHandleAccess,
  (bytes: Uint8Array) => Promise<GroupHandle>
>()
const sources = new WeakMap<
  UnmanagedControlHandleAccess,
  NonNullable<Parameters<typeof createControlValidationPort>[0]['restoreSource']>
>()

export function bindControlSourceRestore(
  access: UnmanagedControlHandleAccess,
  restore: NonNullable<Parameters<typeof createControlValidationPort>[0]['restoreSource']>,
): void {
  sources.set(access, restore)
}

export function controlSourceRestore(access: UnmanagedControlHandleAccess) {
  return sources.get(access)
}

export function bindControlCandidateRestore(
  access: UnmanagedControlHandleAccess,
  restore: (bytes: Uint8Array) => Promise<GroupHandle>,
): void {
  restorers.set(access, restore)
}

export function controlCandidateRestore(access: UnmanagedControlHandleAccess) {
  const restore = restorers.get(access)
  if (restore === undefined) throw new TypeError('Missing control candidate restore')
  return restore
}

export function bindRegistryControlBatch(
  access: RegistryHandleAccess | HandleAccess | UnmanagedControlHandleAccess,
  entry: RegistryControlBatchEntry,
): void {
  bindings.set(access, entry)
}

export function registryControlBatch(
  access: RegistryHandleAccess | HandleAccess | UnmanagedControlHandleAccess,
): RegistryControlBatchEntry | undefined {
  return bindings.get(access)
}
