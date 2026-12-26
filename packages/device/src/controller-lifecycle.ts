import type { AuthorityIdentity, GroupHandle } from '@kumiai/mls'
import { publishControllerLog, removeLapsedLeaves, survivorTargets } from '@kumiai/mls'
import type { HandleAccess } from '@kumiai/mls-rpc'

import type { DeviceGroupCommits, SettlementPeer } from './commits.js'
import type { DeviceCommitParams } from './device-types.js'
import { DeviceErrors } from './error-registry.js'

export type ControllerLifecycleParams = {
  identity: AuthorityIdentity
  access: HandleAccess
  commit(peer: SettlementPeer, input: DeviceCommitParams): Promise<void>
}

function assertController(group: GroupHandle): void {
  if (group.anchor.controller == null)
    throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
      message: 'This operation requires a controller',
    })
}

export function createControllerLifecycle({
  identity,
  access,
  commit,
}: ControllerLifecycleParams): Pick<
  DeviceGroupCommits,
  'dependentsOf' | 'publishLog' | 'removeLapsed'
> {
  return {
    dependentsOf: (add) =>
      access.read(async (group) => {
        assertController(group)
        return survivorTargets({ group, add })
      }),
    publishLog: async (peer, input) => {
      const params = structuredClone(input)
      await access.read(assertController)
      return commit(peer, {
        build: async ({ group }) => {
          assertController(group)
          if (params?.log == null)
            throw DeviceErrors.create('CONTROLLER_LOG_MISSING', {
              message: 'A controller log is required',
            })
          const result = await publishControllerLog({ group, identity, log: params.log })
          return result == null ? null : { kind: 'ledger', replay: false, result }
        },
      })
    },
    removeLapsed: async (peer, input = {}) => {
      const params = structuredClone(input)
      await access.read(assertController)
      return commit(peer, {
        build: async ({ group }) => {
          assertController(group)
          const { result } = await removeLapsedLeaves({ group, identity, dids: params.dids })
          return result == null ? null : { kind: 'remove', replay: false, result }
        },
      })
    },
  }
}
