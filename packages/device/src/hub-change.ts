import { normalizeDID } from '@kokuin/token'
import {
  commitLedgerEntries,
  type GroupHandle,
  HUB_ENTRY_TYPE,
  isGroupCreator,
  isManagementDevice,
  signLedgerEntry,
} from '@kumiai/mls'
import { createKeyedQueue } from '@sozai/async'
import { toB64U } from '@sozai/codec'

import type { DeviceGroupCommits } from './commits.js'
import type { CreateDeviceParams, DeviceCommitParams, DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import {
  AnchoredHubChangeError,
  GroupForgottenError,
  HubChangeUnsupportedError,
  HubChangingError,
  HubMovePendingError,
} from './errors.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import type { GroupRuntime } from './group-runtime.js'
import type { DeviceHubConnections } from './hub-connections.js'
import type { HubMover } from './hub-move.js'
import type { HubSwitch, RefusedSends } from './hub-switch.js'
import type { GroupRecord } from './records.js'
import type { TaskScope } from './tasks.js'

export type DeviceHubChangeParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  hubs: HubSwitch<TScope, Protocols> & Pick<DeviceHubConnections, 'during'>
  canonical(url: string): string
  mover: HubMover
  work: TaskScope
  control<TValue>(groupID: string, fn: () => Promise<TValue>): Promise<TValue>
  commits: Map<string, DeviceGroupCommits>
  runtimes: Map<string, GroupRuntime<Protocols>>
}
type HubTarget = { groupID: string; hubURL: string }

export function createDeviceHubChange<TScope, Protocols extends DeviceProtocols>({
  device,
  registry,
  hubs,
  canonical,
  mover,
  work,
  control,
  commits,
  runtimes,
}: DeviceHubChangeParams<TScope, Protocols>) {
  const { storage } = device
  const did = normalizeDID(device.identity.id)
  const moves = createKeyedQueue<string>()
  const isAlone = (members: Array<{ id: string }>) =>
    members.length === 1 && members.every((member) => normalizeDID(member.id) === did)
  const assertManagement = async (group: GroupHandle) => {
    const controller = group.anchor.controller
    if (
      controller != null &&
      !(await isManagementDevice({
        registry: group.registry,
        controller,
        did,
        crypto: group.crypto,
        yield: false,
      }))
    )
      throw DeviceErrors.create('HUB_CHANGE_DENIED', {
        message: 'Only a recorded management device may change the hub',
      })
  }
  const assertRecordedManagement = (groupID: string) =>
    registry.registry.readHandle({ groupID, fn: assertManagement })
  const readChangeable = async (groupID: string): Promise<GroupRecord> => {
    const deviceStore = await storage.device(storage.base)
    const record = await deviceStore.groups.get(groupID)
    if (record == null || record.status === 'forgotten') throw new GroupForgottenError()
    if (record.status !== 'active')
      throw DeviceErrors.create('GROUP_NOT_ACTIVE', { message: 'Group is not active' })
    if (record.anchored) throw new AnchoredHubChangeError(groupID)
    return record
  }
  const activeGroup = (groupID: string) => {
    const runtime = runtimes.get(groupID)
    const groupCommits = commits.get(groupID)
    if (runtime == null || groupCommits == null)
      throw DeviceErrors.create('GROUP_NOT_ACTIVE', { message: 'Group is not active' })
    return { runtime, groupCommits }
  }
  const leaveLocalLog = async ({ groupID, hubURL }: HubTarget) => {
    await assertRecordedManagement(groupID)
    const { source } = await hubs.checkHub({ groupID, hubURL })
    await control(groupID, async () => {
      const record = await readChangeable(groupID)
      if (record.designatedHubURL === hubURL) return
      if (record.designatedHubURL != null) throw new HubChangeUnsupportedError(groupID)
      const { runtime, groupCommits } = activeGroup(groupID)
      if (!isAlone((await registry.snapshot(groupID)).members))
        throw new HubChangeUnsupportedError(groupID)
      const resume = groupCommits.hold(new HubChangingError(groupID))
      let sends: RefusedSends | undefined
      const release = () => {
        sends?.release()
        resume()
      }
      try {
        await runtime.run((peer) => groupCommits.replay(peer))
        sends = await hubs.refuseSends({ groupID, commits: groupCommits })
        await hubs.switchGroup({
          runtime,
          reason: sends.reason,
          expected: record,
          hubURL,
          source,
          release,
          verify: async (tx) => {
            const alone = await registry.registry.readHandle({
              groupID,
              scope: tx,
              fn: async (handle) => {
                await assertManagement(handle)
                return isAlone(handle.listMembers())
              },
            })
            if (!alone) throw new HubChangeUnsupportedError(groupID)
          },
        })
      } finally {
        release()
      }
    })
  }
  const moveGroup = async ({ groupID, hubURL }: HubTarget) => {
    const record = await readChangeable(groupID)
    await assertRecordedManagement(groupID)
    const snapshot = await registry.snapshot(groupID)
    if (snapshot.anchor?.controller == null && snapshot.roster.roles.get(did) !== 'admin')
      throw DeviceErrors.create('HUB_CHANGE_DENIED', {
        message: 'Only an admin may change the hub',
      })
    if (snapshot.anchor?.creatorManaged === true) {
      if (!isGroupCreator(snapshot.anchor, did))
        throw DeviceErrors.create('HUB_CHANGE_DENIED', {
          message: 'Only the creator may change the hub',
        })
      const refused = activeGroup(groupID).groupCommits.refusal()
      if (refused != null) throw refused
    }
    if (record.hubChange != null)
      throw new HubMovePendingError({ groupID, hubURL: record.hubChange.hubURL })
    if (record.designatedHubURL === hubURL) return
    const { source, serverDID } = await hubs.checkHub({ groupID, hubURL })
    const { hubStoreID } = source
    if (hubStoreID == null)
      throw DeviceErrors.create('HUB_IDENTITY_MISSING', {
        message: `Hub ${hubURL} has no store ID`,
      })
    const { runtime, groupCommits } = activeGroup(groupID)
    const token = await signLedgerEntry({
      identity: device.identity,
      entry: {
        type: HUB_ENTRY_TYPE,
        groupID,
        subject: groupID,
        value: { hubURL, hubStoreID, serverDID },
        ...(snapshot.anchor?.controller == null
          ? {}
          : { ord: toB64U(device.runtime.getRandomValues(new Uint8Array(16))) }),
      },
    })
    const { membership } = record
    const build: DeviceCommitParams['build'] = async ({ group }) => {
      await assertManagement(group)
      const latest = await readChangeable(groupID)
      if (
        latest.hubChange != null ||
        latest.membership !== membership ||
        latest.designatedHubURL !== record.designatedHubURL
      )
        throw new HubChangingError(groupID)
      const result = await commitLedgerEntries({
        group,
        identity: device.identity,
        tokens: [token],
      })
      return { kind: 'ledger', result }
    }
    let committed = false
    const move = mover.expect({ groupID, hubURL, hubStoreID })
    try {
      await runtime
        .commit(async (peer) => {
          await groupCommits.commit(peer, { build })
          committed = true
        })
        .catch((error) => {
          if (!committed) throw error
        })
      await move.committed()
    } finally {
      move.cancel()
    }
  }
  return (groupID: string, hub: string): Promise<void> =>
    work.run(async () => {
      const hubURL = canonical(hub)
      const record = await readChangeable(groupID)
      await hubs.during(hubURL, async () => {
        if (record.designatedHubURL == null) await leaveLocalLog({ groupID, hubURL })
        else await moves.run(groupID, () => moveGroup({ groupID, hubURL }))
      })
    })
}
