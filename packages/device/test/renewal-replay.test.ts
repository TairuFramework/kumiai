import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import {
  createGroup,
  DEVICE_ENTRY_TYPE,
  encodeGroupAnchor,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { GroupPeerCommitParams } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { encodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { buildRequiredCommit } from './fixtures/commit.js'

async function fixture(controlled: boolean, op = 'log') {
  const identity = await randomDeviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const runtime = createRuntime()
  const { group } = await createGroup({ identity, groupID: 'replay', now: runtime.now })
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
  const lost: Array<DeviceCommitNotice> = []
  const commits = createDeviceGroupCommits({
    device: {
      identity,
      storage,
      runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (_tx, notice) => {
          lost.push(notice)
        },
      },
    },
    registry,
    groupID: group.groupID,
    controlled,
  })
  const sign = (type: string, value: unknown) =>
    signLedgerEntry({
      identity,
      entry: { type, value, groupID: group.groupID, subject: identity.id },
    })
  const log = await sign(DEVICE_ENTRY_TYPE, { op })
  const app = await sign('app', 'app')
  return { storage, registry, group, commits, log, app, lost }
}

test.each(['log', 'revoke', 'reset'])(
  'lifecycle %s entries are never sent alone through recovery',
  async (op) => {
    const f = await fixture(true, op)
    const published: Array<Array<string>> = []
    const released: Array<string> = []
    const peer = {
      recover: async () => ({ advanced: true, reenact: [f.log, f.app] }),
      catchUpCommits: async () => 'current' as const,
      releaseReenact: async (tokens: Array<string>) => {
        released.push(...tokens)
      },
      commit: async ({ build }: GroupPeerCommitParams) => {
        const built = await buildRequiredCommit(build)
        published.push(built.bodies)
        const { commit, tokens, bodies, kind, journal } = built
        const entry = {
          commit,
          tokens,
          bodies,
          kind,
          journal,
          publishID: 'app',
          expectedHead: null,
          epoch: Number(f.group.epoch),
        }
        await f.commits.journal.put(entry)
        await f.commits.journal.markAccepted({ publishID: 'app', sequenceID: 'position' })
        await built.onAccepted()
        await f.commits.journal.clear({ publishID: 'app', outcome: 'installed' })
        return {}
      },
    }
    await f.commits.recover(peer, () => true)
    expect(published.flat()).toEqual([f.app])
    expect(released).toContain(f.log)
    expect(f.lost).toEqual([])
    await f.registry.registry.dispose()
  },
)

test('a lost renewal reports its binding and tokens without replacement metadata', async () => {
  const f = await fixture(true)
  const renewal = {
    binding: { id: 'controller', head: { sequence: 0, digest: 'head' } },
    capabilityTokens: ['grant'],
    replaces: 'old',
  }
  const entry = {
    kind: 'renew' as const,
    replay: false,
    publishID: 'renewal',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array([1]),
    tokens: [],
    bodies: [f.log],
    journal: encodeCommitRecord({
      kind: 'renew',
      replay: false,
      bodies: [f.log],
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [],
      renewal,
    }),
  }
  await f.commits.journal.put(entry)
  await f.commits.journal.clear({ publishID: entry.publishID, outcome: 'recovered' })
  await f.commits.settle()
  expect(f.lost).toMatchObject([
    {
      publishID: 'renewal',
      renewal: { binding: renewal.binding, capabilityTokens: renewal.capabilityTokens },
      droppedTokens: [],
    },
  ])
  expect(f.lost[0]?.renewal).not.toHaveProperty('replaces')
  expect((await (await f.storage.device(f.storage.base)).groups.get('replay'))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})
