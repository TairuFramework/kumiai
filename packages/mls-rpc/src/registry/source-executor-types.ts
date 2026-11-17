import type { GroupHandle } from '@kumiai/mls'
import type { GroupKey, PublicControlSnapshot, QuiesceLease, SourceBinding } from '@kumiai/rpc'

import type { GroupReadSnapshot } from '../access.js'
import type { PackageUse } from '../persistence-types.js'
import type { CheckpointCommands } from './source-checkpoint-commands.js'
import type { ControlCommands } from './source-control-commands.js'
import type { CryptoCommands } from './source-crypto-commands.js'
import type { RecoveryCommands } from './source-recovery-commands.js'

export type { SourceBinding } from '@kumiai/rpc'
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
  quiesce(key: GroupKey, transition: string, options: { owner: object }): Promise<QuiesceLease>
  quiescing(key: GroupKey): { transition: string } | null
  afterQuiesce(key: GroupKey): Promise<void>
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

export type WelcomeCommands = {
  'welcome.install': SourceCommand<
    { candidate: GroupHandle; replace: boolean; packageUse: PackageUse | null },
    GroupKey
  >
}
