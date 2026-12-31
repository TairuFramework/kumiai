import { createGroup, encodeGroupAnchor } from '@kumiai/mls'
import type { GroupPeerCommitParams, PendingCommit } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { type Mock, vi } from 'vitest'

import type { DeviceCommitNotice } from '../../src/commit-journal.js'
import { createDeviceGroupCommits } from '../../src/commits.js'
import { createDeviceGroupRegistry } from '../../src/group-registry.js'
import { buildRequiredCommit } from './commit.js'
import { controllerFixture } from './controller-team.js'
import { cleanup } from './team.js'

export async function renewalFixture() {
  const f = await controllerFixture()
  const member = f.first.member
  const initial = await f.bindingFor({ member, kind: 'controller' })
  const params = await f.bindingFor({ member, kind: 'management', manager: f.second })
  const runtime = createRuntime()
  const { group } = await createGroup({
    groupID: 'renewal',
    identity: member.identity,
    now: runtime.now,
    controller: initial.binding,
    capabilityTokens: initial.capabilityTokens,
    controllerLog: f.log,
    resolveControllerChain: member.base.resolveControllerChain?.(member.base.base),
    directGrantsOnly: true,
  })
  const storage = member.base
  const registry = createDeviceGroupRegistry({ storage, runtime })
  await (await storage.device(storage.base)).groups.insert({
    groupID: group.groupID,
    revision: 0,
    status: 'active',
    membership: 0,
    anchored: false,
    anchor: encodeGroupAnchor(group.anchor),
    hubStoreID: null,
    designatedHubURL: null,
    source: null,
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  })
  await registry.seed({ groupID: group.groupID, handle: group, cause: 'create' })
  const lost: Mock<(tx: typeof storage.base, notice: DeviceCommitNotice) => Promise<void>> = vi.fn(
    async (_tx: typeof storage.base, _notice: DeviceCommitNotice) => {},
  )
  const admit: Mock<(tx: typeof storage.base, notice: DeviceCommitNotice) => Promise<void>> = vi.fn(
    async (_tx: typeof storage.base, _notice: DeviceCommitNotice) => {},
  )
  const reconcile: Mock<(options?: { preserveRetry?: boolean }) => void> = vi.fn()
  const commits = createDeviceGroupCommits({
    device: {
      identity: member.identity,
      storage,
      runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost: lost, admitCommit: admit },
    },
    registry,
    groupID: group.groupID,
    controlled: true,
  })
  commits.events.on('settlementNeeded', reconcile)
  const signal = new AbortController()
  cleanup.push(async () => {
    signal.abort(new Error('test ended'))
    await commits.drained()
    await registry.registry.dispose()
  })
  let sequence = 0
  const put = async (built: PendingCommit) => {
    const publishID = `attempt-${++sequence}`
    await commits.journal.put({
      kind: built.kind,
      journal: built.journal,
      commit: built.commit,
      tokens: built.tokens,
      bodies: built.bodies,
      epoch: Number(registry.registry.groupEpoch(group.groupID)),
      expectedHead: null,
      publishID,
    })
    return publishID
  }
  const accept = async (built: PendingCommit, publishID: string) => {
    await commits.journal.markAccepted({ publishID, sequenceID: `position-${sequence}` })
    await built.onAccepted()
    await commits.journal.clear({ publishID, outcome: 'installed' })
  }
  const peer = {
    releaseReenact: async () => {},
    catchUpCommits: async () => 'current' as const,
    replay: async () => ({}),
    commit: async ({ build }: GroupPeerCommitParams) => {
      const built = await buildRequiredCommit(build)
      await accept(built, await put(built))
      return {}
    },
  }
  return {
    ...f,
    member,
    runtime,
    params,
    group,
    storage,
    registry,
    commits,
    signal,
    lost,
    admit,
    reconcile,
    put,
    accept,
    peer,
  }
}
