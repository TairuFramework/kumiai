import type { GroupKey, PublicControlSnapshot } from '@kumiai/rpc'

import type { GroupReadSnapshot } from '../access.js'
import type { CheckpointCommands } from './source-checkpoint-commands.js'
import type { ControlCommands } from './source-control-commands.js'
import type { CryptoCommands } from './source-crypto-commands.js'
import type { RecoveryCommands } from './source-recovery-commands.js'

export type SourceBinding = { key: GroupKey; generation: number }
export type BoundSourceResult<TValue> = { binding: SourceBinding; value: TValue }
export type SourceCommand<TInput, TOutput> = { input: TInput; output: TOutput }
export type SourceCommands = CheckpointCommands &
  CryptoCommands &
  ControlCommands &
  RecoveryCommands & {
    'source.inspect': SourceCommand<undefined, GroupReadSnapshot>
    'source.controlSnapshot': SourceCommand<
      undefined,
      { snapshot: GroupReadSnapshot; control: PublicControlSnapshot }
    >
  }
export type SourceExecutor = {
  execute<TName extends keyof SourceCommands>(request: {
    binding: SourceBinding
    command: TName
    input: SourceCommands[TName]['input']
    signal?: AbortSignal
  }): Promise<BoundSourceResult<SourceCommands[TName]['output']>>
}
export type DeviceLifecycle = {
  beforeUse(): Promise<void>
  assertCurrent(): void
}
export type SourceExecutorControl = {
  admit(key: GroupKey, purpose: 'source' | 'recovery' | 'destination'): Promise<SourceBinding>
  invalidate(key: GroupKey, reason: Error): void
  assertCurrent(binding: SourceBinding): void
}
