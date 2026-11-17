import type { GroupKey } from '@kumiai/rpc'

// Only registry internals can mark a build after submission validation succeeds.
export const registryPeerExpectedClosure = new WeakMap<object, (transition: string) => void>()

export const registryPeerAppDrainGiveUp = new WeakMap<
  object,
  Map<string, (key: GroupKey, cause: 'successor') => Promise<(retired: boolean) => void>>
>()
