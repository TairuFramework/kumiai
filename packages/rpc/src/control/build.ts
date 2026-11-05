import type { GroupCrypto } from '../crypto.js'
import type { LogPosition } from '../cursor.js'
import type { AdoptionExpected, ControlSlot, HostBuilt, Operation } from './types.js'

export type ControlFrameInput = Omit<HostBuilt, 'journal'>
export type ControlFrameResult = {
  payload: Uint8Array
  publishID: string
  expectedHead: LogPosition | null
}
export type ManagedBuiltFrame = {
  id: string
  built: ControlFrameInput
  entries: Awaited<ReturnType<GroupCrypto['sealEntries']>>
}
export type FrameControlBuild = (
  built: ControlFrameInput,
  entries: ManagedBuiltFrame['entries'],
) => Promise<ControlFrameResult>

export type PrepareControlResult =
  | { kind: 'saved' | 'occupied' | 'moved' | 'expired'; operation: Operation }
  | { kind: 'rejected'; operation: Operation; reason: string }

export type ControlBuildPort = {
  prepareBuild(op: Operation, frame: FrameControlBuild): Promise<PrepareControlResult>
}

export type SaveControlBuild = (
  intent: Operation & { stage: 'intent' },
  built: ControlSlot,
  expected: AdoptionExpected,
  mutationID: string,
) => Promise<'saved' | 'moved' | 'occupied'>
