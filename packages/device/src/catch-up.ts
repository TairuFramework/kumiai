import { PeerErrors } from '@kumiai/rpc'

import type { DeviceGroupCommits } from './commits.js'
import type { DeviceProtocols, GroupCatchUp } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { HubChangingError, HubUnavailableError } from './errors.js'
import type { GroupRuntime } from './group-runtime.js'
import type { GroupRecord } from './records.js'
import { withTimeout } from './timeout.js'

export function createCallRunner<TValue>(run: () => Promise<TValue>): () => Promise<TValue> {
  let active: Promise<TValue> | undefined
  let queued: Promise<TValue> | undefined
  const start = () => {
    queued = undefined
    const current = Promise.resolve().then(run)
    active = current
    const clear = () => {
      if (active === current) active = undefined
    }
    void current.then(clear, clear)
    return current
  }
  return () => {
    if (queued != null) return queued
    if (active == null) return start()
    queued = active.then(start, start)
    return queued
  }
}

export type GroupCatchUpParams<Protocols extends DeviceProtocols> = {
  record(): Pick<GroupRecord, 'groupID' | 'anchored' | 'designatedHubURL'>
  runtime(): Pick<GroupRuntime<Protocols>, 'recovery' | 'refusal' | 'run' | 'status'>
  commits: Pick<DeviceGroupCommits, 'catchUp' | 'closing'>
  isBlocked(): boolean
}

export function createGroupCatchUp<Protocols extends DeviceProtocols>({
  record,
  runtime,
  commits,
  isBlocked,
}: GroupCatchUpParams<Protocols>): () => Promise<GroupCatchUp> {
  const isRecovering = () => runtime().recovery?.state().recovery === 'running'
  const read = async (): Promise<GroupCatchUp> => {
    const closing = commits.closing()
    if (closing != null) throw closing
    if (isRecovering()) return 'behind'
    try {
      const state = await runtime().run((peer) => commits.catchUp(peer))
      if (state === 'closed') throw new HubChangingError(record().groupID)
      return state === 'current' ? 'current' : 'behind'
    } catch (error) {
      throw PeerErrors.isDirect(error, 'LOG_CLOSED')
        ? new HubChangingError(record().groupID)
        : error
    }
  }
  const join = createCallRunner(read)
  return async () => {
    const { anchored, designatedHubURL } = record()
    if (anchored)
      throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
        message: 'An anchored group cannot catch up on request',
      })
    if (runtime().status().stopped) throw runtime().refusal()
    const closing = commits.closing()
    if (closing != null) throw closing
    if (isBlocked())
      throw DeviceErrors.create('GROUP_COMMANDS_PENDING', {
        message: 'A hook or a commit builder of this device is running',
      })
    if (isRecovering()) return 'behind'
    return await withTimeout({
      work: join(),
      delay: 30_000,
      error: () => new HubUnavailableError(designatedHubURL ?? 'local'),
    })
  }
}
