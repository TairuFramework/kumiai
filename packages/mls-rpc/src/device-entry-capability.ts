import type { ClosingPreparation, EntryReads, Prepared } from './entry-capability.js'
import type {
  DevicePersistence,
  DeviceRecord,
  DeviceStores,
  GroupTransaction,
} from './persistence-types.js'

export type DeviceEntryReads = {
  device(): Promise<DeviceRecord>
  ordinarySources(ref: string): Promise<Array<string>>
  group: EntryReads
  ordinary(
    sourceID: string,
  ): Pick<ReturnType<DeviceStores<GroupTransaction>['ordinary']>, 'list' | 'receipt'>
  lastResort(
    sourceID: string,
  ): Pick<ReturnType<DeviceStores<GroupTransaction>['lastResort']>, 'list' | 'receipt'>
}
export type PreparedDevice<TPrepared> = Prepared<TPrepared> & { expectedDeviceRevision: number }
export type DeviceEntryCapability<TTx extends GroupTransaction> = {
  assertRoot(): void
  quarantineRestoredGroup(request: { workID: string; groupID: string }): Promise<void>
  read<TValue>(work: (stores: DeviceStores<TTx>) => Promise<TValue>): Promise<TValue>
  readCombined<TValue>(
    groupID: string,
    work: (reads: DeviceEntryReads) => Promise<TValue>,
  ): Promise<TValue>
  runCombined<TPrepared, TResult>(
    request: { groupID: string; mutationID: string; signal?: AbortSignal },
    prepare: (
      reads: DeviceEntryReads,
      closing: ClosingPreparation,
    ) => Promise<PreparedDevice<TPrepared>>,
    work: (stores: DeviceStores<TTx>, prepared: TPrepared) => Promise<TResult>,
  ): Promise<TResult>
}

const bindings = new WeakMap<object, { capability: unknown; coordinatorBinding: object }>()

export function bindDeviceEntryCapability<TTx extends GroupTransaction>(params: {
  device: DevicePersistence<TTx>
  capability: DeviceEntryCapability<TTx>
  coordinatorBinding: object
}): void {
  bindings.set(params.device, params)
}

export function deviceEntryCapability<TTx extends GroupTransaction>(
  device: DevicePersistence<TTx>,
): DeviceEntryCapability<TTx> | null {
  return (bindings.get(device)?.capability as DeviceEntryCapability<TTx> | undefined) ?? null
}
