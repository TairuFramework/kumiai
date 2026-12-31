import { createInception } from '@kokuin/controller'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HubClientErrors } from '@kumiai/hub-client'
import {
  type AuthorityIdentity,
  commitLedgerEntries,
  encodeGroupAnchor,
  ROLE_ENTRY_TYPE,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import type { GroupPeerCommitParams } from '@kumiai/rpc'
import { PeerErrors } from '@kumiai/rpc'
import { defineErrors } from '@sozai/error'
import { getLogger } from '@sozai/log'
import { createRuntime, getScheduler } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { encodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits, type DeviceGroupCommits } from '../src/commits.js'
import { createDevice } from '../src/device.js'
import type { DeviceProtocols } from '../src/device-types.js'
import { createDeviceGroupLoader } from '../src/group-loading.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import type { GroupRuntime } from '../src/group-runtime.js'
import { createDeviceHubConnections } from '../src/hub-connections.js'
import { createPresenceRecords } from '../src/presence-records.js'
import { createDeviceRecovery } from '../src/recovery.js'
import { isRetryableSettlementError } from '../src/settlement-retry.js'
import { createTaskScope } from '../src/tasks.js'
import { createDeviceTunnelSlots } from '../src/tunnel-limits.js'
import { buildRequiredCommit } from './fixtures/commit.js'

const releaseReenact = async () => {}
const catchUpCommits = async (): Promise<never> => {
  throw new Error('Unexpected catch-up of an ordinary group')
}

async function fixture() {
  const real = await createRealGroupFactory(createLedgerEntrySlot)(1, 'settle')
  const member = real.members[0]
  if (member == null) throw new Error('Missing member')
  const storage = await createMemoryDeviceWorld().open()
  const runtime = createRuntime()
  const group = real.committer.handle
  const groupID = group.groupID
  await (await storage.device(storage.base)).groups.insert({
    groupID,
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
  const registry = createDeviceGroupRegistry({ storage, runtime })
  await registry.seed({ groupID, handle: group, cause: 'create' })
  return { real, member, storage, runtime, registry, group, groupID }
}

type TokenOwner = { groupID: string; real: { committer: { identity: AuthorityIdentity } } }
const ledgerToken = (f: TokenOwner, value: string) =>
  signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value,
    },
  })

test('queued settlements preserve a failed loss hook receipt and app state', async () => {
  const f = await fixture()
  let refuse = true
  let effects = 0
  let calls = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (tx) => {
          calls++
          await (await f.storage.device(tx)).hubs.setServerDID({
            hubURL: 'lost-effect',
            expected: null,
            serverDID: 'lost',
          })
          if (refuse) throw new Error('loss hook failed')
          f.storage.onCommit(tx, () => {
            effects++
          })
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  await commits.journal.put({
    publishID: 'lost',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: [],
    kind: 'remove',
    journal: encodeCommitRecord({
      kind: 'remove',
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [f.member.identity.id],
      invite: new Uint8Array([5]),
    }),
  })
  await commits.journal.clear({ publishID: 'lost', outcome: 'lost' })
  const peer = {
    releaseReenact,
    catchUpCommits,
    commit: async () => {
      throw new Error('Unexpected reissue')
    },
  }
  await expect(commits.settle(peer)).rejects.toThrow('loss hook failed')
  expect(await (await f.storage.device(f.storage.base)).hubs.getServerDID('lost-effect')).toBeNull()
  expect(
    (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts,
  ).toHaveLength(1)
  refuse = false
  await Promise.all([commits.settle(peer), commits.settle(peer)])
  expect(calls).toBe(2)
  expect(effects).toBe(1)
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})

test('failed reissue retains the receipt and never reports a loss', async () => {
  const f = await fixture()
  let losses = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          losses++
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'value',
    },
  })
  await commits.journal.put({
    publishID: 'lost',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: [token],
    kind: 'ledger',
    journal: encodeCommitRecord({
      kind: 'ledger',
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [],
    }),
  })
  await commits.journal.clear({ publishID: 'lost', outcome: 'recovered' })
  await expect(
    commits.settle({
      releaseReenact,
      catchUpCommits,
      commit: async () => {
        throw new Error('reissue failed')
      },
    }),
  ).rejects.toThrow('reissue failed')
  expect(losses).toBe(0)
  expect(
    (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts,
  ).toHaveLength(1)
  await f.registry.registry.dispose()
})

test('lost ledger tokens are reissued until held and their receipt is deleted', async () => {
  const f = await fixture()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'value',
    },
  })
  const controllerChains = [
    [await createInception({ seed: new Uint8Array(32).fill(39), profile: 0 })],
  ]
  await commits.journal.put({
    publishID: 'original',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: [token],
    kind: 'ledger',
    journal: encodeCommitRecord({
      kind: 'ledger',
      controllerChains,
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [],
    }),
  })
  await commits.journal.clear({ publishID: 'original', outcome: 'lost' })
  let attempts = 0
  await commits.settle({
    releaseReenact,
    catchUpCommits,
    commit: async ({ build }) => {
      if (++attempts === 1) return {}
      const pending = await buildRequiredCommit(build)
      expect(pending.controllerChains).toEqual(controllerChains)
      await commits.journal.put({
        publishID: 'reissued',
        expectedHead: null,
        epoch: Number(f.group.epoch),
        commit: pending.commit,
        tokens: pending.tokens,
        bodies: pending.bodies,
        kind: pending.kind,
        journal: pending.journal,
      })
      await pending.onAccepted()
      await commits.journal.clear({ publishID: 'reissued', outcome: 'installed' })
      return {}
    },
  })
  expect(attempts).toBe(2)
  expect((await f.registry.snapshot(f.groupID)).ledger.some((entry) => entry.token === token)).toBe(
    true,
  )
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})

test('membership already reflected in state drops a receipt without reporting loss', async () => {
  const f = await fixture()
  let losses = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          losses++
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  await commits.journal.put({
    publishID: 'effective',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: [],
    kind: 'invite',
    journal: encodeCommitRecord({
      kind: 'invite',
      candidate: serializeGroupState(f.group),
      added: [f.member.identity.id],
      removed: [],
      invite: new Uint8Array([5]),
    }),
  })
  await commits.journal.clear({ publishID: 'effective', outcome: 'recovered' })
  expect(
    await commits.settle({
      releaseReenact,
      catchUpCommits,
      commit: async () => {
        throw new Error('Unexpected reissue')
      },
    }),
  ).toBe(false)
  expect(losses).toBe(0)
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})

test('an older loss settles through its hook while the current caller succeeds', async () => {
  const f = await fixture()
  let losses = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          losses++
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const orphan = encodeCommitRecord({
    kind: 'remove',
    candidate: serializeGroupState(f.group),
    added: [],
    removed: [f.member.identity.id],
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'value',
    },
  })
  await expect(
    commits.commitLedger(
      {
        releaseReenact,
        catchUpCommits,
        commit: async ({ build }) => {
          const pending = await buildRequiredCommit(build)
          await commits.journal.put({
            publishID: 'orphan',
            expectedHead: null,
            epoch: Number(f.group.epoch),
            commit: new Uint8Array(),
            tokens: [],
            bodies: [],
            kind: 'remove',
            journal: orphan,
          })
          await commits.journal.clear({ publishID: 'orphan', outcome: 'lost' })
          await commits.journal.put({
            publishID: 'current',
            expectedHead: null,
            epoch: Number(f.group.epoch),
            commit: pending.commit,
            tokens: pending.tokens,
            bodies: pending.bodies,
            kind: pending.kind,
            journal: pending.journal,
          })
          await pending.onAccepted()
          await commits.journal.clear({ publishID: 'current', outcome: 'installed' })
          return { lost: { kind: 'remove', journal: orphan } }
        },
      },
      { tokens: [token] },
    ),
  ).resolves.toBeUndefined()
  expect(losses).toBe(1)
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})

test('lost invites never reissue their role entries', async () => {
  const f = await fixture()
  let losses = 0
  let reissues = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          losses++
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  await commits.journal.put({
    publishID: 'invite',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: ['never-reissue'],
    kind: 'invite',
    journal: encodeCommitRecord({
      kind: 'invite',
      candidate: serializeGroupState(f.group),
      added: ['did:missing'],
      removed: [],
    }),
  })
  await commits.journal.clear({ publishID: 'invite', outcome: 'lost' })
  await commits.settle({
    releaseReenact,
    catchUpCommits,
    commit: async () => {
      reissues++
      throw new Error('Membership bodies must not be reissued')
    },
  })
  expect(reissues).toBe(0)
  expect(losses).toBe(1)
  await f.registry.registry.dispose()
})

test('a rejected ledger build reports loss and terminates settlement', async () => {
  const f = await fixture()
  let losses = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.member.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          losses++
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'value',
    },
  })
  await commits.journal.put({
    publishID: 'refused',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: [token],
    kind: 'ledger',
    journal: encodeCommitRecord({
      kind: 'ledger',
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [],
    }),
  })
  await commits.journal.clear({ publishID: 'refused', outcome: 'recovered' })
  await commits.settle({
    releaseReenact,
    catchUpCommits,
    commit: async ({ build }) => {
      await buildRequiredCommit(build)
      return {}
    },
  })
  expect(losses).toBe(1)
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})

test('a caller deadline removes its rebuilding receipt without a second loss notice', async () => {
  const f = await fixture()
  let losses = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          losses++
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  await expect(
    commits.remove(
      {
        releaseReenact,
        catchUpCommits,
        commit: async ({ build }) => {
          const pending = await buildRequiredCommit(build)
          await commits.journal.put({
            publishID: 'deadline',
            expectedHead: null,
            epoch: Number(f.group.epoch),
            commit: pending.commit,
            tokens: pending.tokens,
            bodies: pending.bodies,
            kind: pending.kind,
            journal: pending.journal,
          })
          await commits.journal.clear({ publishID: 'deadline', outcome: 'rebuilding' })
          throw new Error('Commit deadline')
        },
      },
      f.member.identity.id,
    ),
  ).rejects.toThrow('Commit deadline')
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  expect(losses).toBe(0)
  await f.registry.registry.dispose()
})

test('replay retains and installs reenact entries that the peer has drained', async () => {
  const f = await fixture()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'replay',
    },
  })
  await commits.replay({
    replay: async () => ({ reenact: [token] }),
    releaseReenact,
    catchUpCommits,
    commit: async ({ build }) => {
      const pending = await buildRequiredCommit(build)
      await commits.journal.put({
        publishID: 'reenact',
        expectedHead: null,
        epoch: Number(f.group.epoch),
        commit: pending.commit,
        tokens: pending.tokens,
        bodies: pending.bodies,
        kind: pending.kind,
        journal: pending.journal,
      })
      await pending.onAccepted()
      await commits.journal.clear({ publishID: 'reenact', outcome: 'installed' })
      return {}
    },
  })
  expect((await f.registry.snapshot(f.groupID)).ledger.some((entry) => entry.token === token)).toBe(
    true,
  )
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})

test.each(['before', 'after'] as const)(
  'a role change that recovery removed is judged by a role change made %s it',
  async (order) => {
    const f = await fixture()
    const { identity } = f.real.committer
    const role = (value: 'admin' | 'member') =>
      signLedgerEntry({
        identity,
        entry: {
          type: ROLE_ENTRY_TYPE,
          groupID: f.groupID,
          subject: f.member.identity.id,
          value,
          ord: 'unordered',
        },
      })
    const removed = await role('member')
    const other = await role('admin')
    const dropped: Array<Array<string>> = []
    const commits = createDeviceGroupCommits({
      device: {
        identity,
        runtime: f.runtime,
        storage: f.storage,
        protocols: {},
        handlers: () => ({}),
        hooks: {
          commitLost: async (_tx, { droppedTokens }) => {
            dropped.push(droppedTokens)
          },
        },
      },
      registry: f.registry,
      groupID: f.groupID,
    })
    const apply = async (group: typeof f.group, tokens: Array<string>) =>
      (await commitLedgerEntries({ group, identity, tokens })).newGroup
    const seen = order === 'before' ? await apply(f.group, [other]) : f.group
    const own = await apply(seen, [removed])
    await f.registry.adoptOwn({ groupID: f.groupID, handle: own, publishID: 'own' })
    const winner = await apply(seen, [order === 'before' ? await ledgerToken(f, 'any') : other])
    const recovered = await apply(winner, [await ledgerToken(f, 'next')])
    await f.registry.replaceRecovery({ groupID: f.groupID, handle: recovered })
    const commit = vi.fn(async ({ build }: GroupPeerCommitParams) => {
      const pending = await buildRequiredCommit(build)
      await commits.journal.put({
        publishID: 'resent',
        expectedHead: null,
        epoch: Number(recovered.epoch),
        commit: pending.commit,
        tokens: pending.tokens,
        bodies: pending.bodies,
        kind: pending.kind,
        journal: pending.journal,
      })
      await pending.onAccepted()
      await commits.journal.clear({ publishID: 'resent', outcome: 'installed' })
      return {}
    })
    const release = vi.fn(releaseReenact)
    await commits.replay({
      replay: async () => ({ reenact: [removed] }),
      releaseReenact: release,
      catchUpCommits,
      commit,
    })
    const { roster } = await f.registry.snapshot(f.groupID)
    expect(roster.roles.get(f.member.identity.id)).toBe(order === 'before' ? 'member' : 'admin')
    expect(commit).toHaveBeenCalledTimes(order === 'before' ? 1 : 0)
    expect(dropped).toEqual(order === 'before' ? [] : [[removed]])
    expect(release).toHaveBeenCalledWith([removed])
    await f.registry.registry.dispose()
  },
)

test.each(['applied', 'not applied'] as const)(
  'a loss whose receipt write was interrupted and %s is stored once',
  async (outcome) => {
    const f = await fixture()
    const StorageErrors = defineErrors('ST', { WRITE_INTERRUPTED: 'outcomeUnknown' })
    let interrupted = false
    const lost: Array<string> = []
    const commits = createDeviceGroupCommits({
      device: {
        identity: f.real.committer.identity,
        runtime: f.runtime,
        storage: {
          ...f.storage,
          withTransaction: async (scope, fn) => {
            if (interrupted) return f.storage.withTransaction(scope, fn)
            interrupted = true
            if (outcome === 'applied') await f.storage.withTransaction(scope, fn)
            throw StorageErrors.create('WRITE_INTERRUPTED')
          },
        },
        protocols: {},
        handlers: () => ({}),
        hooks: {
          commitLost: async (_tx, event) => {
            lost.push(event.publishID)
          },
        },
      },
      registry: f.registry,
      groupID: f.groupID,
    })
    const commit = vi.fn(async ({ build }: GroupPeerCommitParams) => {
      await buildRequiredCommit(build)
      return {}
    })
    const replay = vi
      .fn<() => Promise<{ reenact: Array<string> }>>()
      .mockResolvedValueOnce({ reenact: ['owed'] })
      .mockResolvedValue({ reenact: [] })
    const error = await commits
      .replay({ releaseReenact, catchUpCommits, replay, commit })
      .catch((error: unknown) => error)
    expect(isRetryableSettlementError(error)).toBe(true)
    expect(commit).not.toHaveBeenCalled()
    await commits.replay({ releaseReenact, catchUpCommits, replay, commit })
    expect(lost).toHaveLength(1)
    await commits.replay({
      releaseReenact,
      catchUpCommits,
      replay: async () => ({ reenact: ['owed'] }),
      commit,
    })
    expect(lost).toHaveLength(2)
    expect(new Set(lost).size).toBe(2)
    expect(
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts,
    ).toEqual([])
    await f.registry.registry.dispose()
  },
)

test('an owed entry replayed after a restart keeps its stored loss', async () => {
  const f = await fixture()
  const token = await ledgerToken(f, 'owed')
  const lost: Array<string> = []
  const open = () =>
    createDeviceGroupCommits({
      device: {
        identity: f.member.identity,
        runtime: f.runtime,
        storage: f.storage,
        protocols: {},
        handlers: () => ({}),
        hooks: {
          commitLost: async (_tx, event) => {
            lost.push(event.publishID)
          },
        },
      },
      registry: f.registry,
      groupID: f.groupID,
    })
  const receipts = async () =>
    (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts ?? []
  const replay = async () => ({ reenact: [token] })
  const commit = async ({ build }: GroupPeerCommitParams) => {
    await buildRequiredCommit(build)
    return {}
  }
  const offline = HubClientErrors.create('HUB_UNREACHABLE')
  await expect(
    open().replay({
      replay,
      releaseReenact,
      catchUpCommits,
      commit: async () => {
        throw offline
      },
    }),
  ).rejects.toBe(offline)
  const stored = (await receipts()).map((receipt) => receipt.publishID)
  expect(stored).toHaveLength(1)
  await open().replay({ releaseReenact, catchUpCommits, replay, commit })
  expect(lost).toEqual(stored)
  expect(await receipts()).toEqual([])
  await open().replay({ releaseReenact, catchUpCommits, replay, commit })
  expect(new Set(lost).size).toBe(2)
  expect(lost).toHaveLength(2)
  await f.registry.registry.dispose()
})

test('a replay stores only the entries that no stored loss holds', async () => {
  const f = await fixture()
  const [known, added] = await Promise.all([ledgerToken(f, 'known'), ledgerToken(f, 'added')])
  const open = () =>
    createDeviceGroupCommits({
      device: {
        identity: f.real.committer.identity,
        runtime: f.runtime,
        storage: f.storage,
        protocols: {},
        handlers: () => ({}),
      },
      registry: f.registry,
      groupID: f.groupID,
    })
  const offline = HubClientErrors.create('HUB_UNREACHABLE')
  for (const reenact of [[known], [known, added]])
    await expect(
      open().replay({
        replay: async () => ({ reenact }),
        releaseReenact,
        catchUpCommits,
        commit: async () => {
          throw offline
        },
      }),
    ).rejects.toBe(offline)
  const record = await (await f.storage.device(f.storage.base)).groups.get(f.groupID)
  expect(record?.receipts.map((receipt) => receipt.bodies)).toEqual([[known], [added]])
  await f.registry.registry.dispose()
})

async function refusable() {
  const f = await fixture()
  const token = await ledgerToken(f, 'refusable')
  const stored = new Set<string>()
  const events: Array<string> = []
  const storage: typeof f.storage = {
    ...f.storage,
    device: async (scope) => {
      const ports = await f.storage.device(scope)
      return {
        ...ports,
        groups: {
          ...ports.groups,
          replace: async (record) => {
            for (const receipt of record.receipts) stored.add(receipt.publishID)
            return ports.groups.replace(record)
          },
        },
      }
    },
  }
  const receipts = async () =>
    (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts ?? []
  const open = () =>
    createDeviceGroupCommits({
      device: {
        identity: f.real.committer.identity,
        runtime: f.runtime,
        storage,
        protocols: {},
        handlers: () => ({}),
        hooks: {
          admitCommit: async (_tx, { publishID }) => {
            events.push(`admit:${publishID}`)
          },
          commitLost: async (_tx, { publishID }) => {
            events.push(`lost:${publishID}`)
          },
        },
      },
      registry: f.registry,
      groupID: f.groupID,
    })
  const commits = open()
  const put = (publishID: string) =>
    commits.journal.put({
      publishID,
      expectedHead: null,
      epoch: Number(f.group.epoch),
      commit: new Uint8Array(),
      tokens: [],
      bodies: [token],
      kind: 'ledger',
      journal: encodeCommitRecord({
        kind: 'ledger',
        candidate: serializeGroupState(f.group),
        added: [],
        removed: [],
      }),
    })
  const refuse = async () => {
    await put('older')
    await commits.journal.clear({ publishID: 'older', outcome: 'lost' })
    await put('retry')
    await commits.journal.clear({ publishID: 'retry', outcome: 'refused' })
    events.length = 0
  }
  return { ...f, token, stored, events, receipts, open, commits, put, refuse }
}

const unexpectedCommit = async (): Promise<never> => {
  throw new Error('Unexpected reissue')
}

test('a refused ledger commit is reported once and never sent again', async () => {
  const f = await refusable()
  await f.put('stored')
  await f.commits.journal.clear({ publishID: 'stored', outcome: 'refused' })
  f.events.length = 0
  const peer = { releaseReenact, catchUpCommits, commit: vi.fn(unexpectedCommit) }
  await f.commits.settle(peer)
  await f.commits.settle(peer)
  expect(peer.commit).not.toHaveBeenCalled()
  expect(f.events).toEqual(['lost:stored'])
  expect(await f.receipts()).toEqual([])
  await f.registry.registry.dispose()
})

test('a refused ledger commit stays refused after late acceptance, failed installation and recovery', async () => {
  const f = await refusable()
  await f.put('stored')
  await f.commits.journal.clear({ publishID: 'stored', outcome: 'refused' })
  f.events.length = 0
  await f.commits.journal.acceptRefused({ publishID: 'stored', sequenceID: 'late' })
  const candidate = await commitLedgerEntries({
    group: f.group,
    identity: f.real.committer.identity,
    tokens: [f.token],
  })
  const installation = vi
    .spyOn(f.storage, 'withTransaction')
    .mockRejectedValueOnce(new Error('install failed'))
  await expect(
    f.registry.adoptOwn({ groupID: f.groupID, handle: candidate.newGroup, publishID: 'stored' }),
  ).rejects.toThrow('install failed')
  installation.mockRestore()
  const peer = {
    releaseReenact,
    catchUpCommits,
    recover: async () => {
      await f.commits.journal.clear({ publishID: 'stored', outcome: 'recovered' })
      return { advanced: true, reenact: [] }
    },
    commit: vi.fn(unexpectedCommit),
  }
  await f.commits.recover(peer, () => true)
  await f.open().settle(peer)
  expect(peer.commit).not.toHaveBeenCalled()
  expect(f.events).toEqual(['lost:stored'])
  expect(await f.receipts()).toEqual([])
  await f.registry.registry.dispose()
})

test('a refused new attempt settles the older loss', async () => {
  const f = await refusable()
  await f.refuse()
  expect(await f.receipts()).toEqual([
    expect.objectContaining({ publishID: 'older', outcome: 'refused', bodies: [f.token] }),
  ])
  await f.commits.settle({ releaseReenact, catchUpCommits, commit: unexpectedCommit })
  expect(f.events).toEqual(['lost:older'])
  expect(await f.receipts()).toEqual([])
  await f.registry.registry.dispose()
})

test('a refused receipt keeps its entries out of new receipts', async () => {
  const f = await refusable()
  await f.refuse()
  await f.open().replay({
    replay: async () => ({ reenact: [f.token] }),
    releaseReenact,
    catchUpCommits,
    commit: unexpectedCommit,
  })
  expect([...f.stored]).toEqual(['older'])
  expect(f.events).toEqual(['lost:older'])
  expect(await f.receipts()).toEqual([])
  await f.registry.registry.dispose()
})

test('the entries of a refused receipt are released before its notice', async () => {
  const f = await refusable()
  await f.refuse()
  const failure = new Error('release failed')
  const held: Array<Array<string>> = []
  let failing = true
  const peer = {
    catchUpCommits,
    commit: unexpectedCommit,
    releaseReenact: async (tokens: Array<string>) => {
      expect(tokens).toEqual([f.token])
      f.events.push('release')
      held.push((await f.receipts()).map(({ publishID }) => publishID))
      if (failing) throw failure
    },
  }
  await expect(f.commits.settle(peer)).rejects.toBe(failure)
  expect(f.events).toEqual(['release'])
  expect(await f.receipts()).toHaveLength(1)
  failing = false
  await f.commits.settle(peer)
  expect(f.events).toEqual(['release', 'release', 'lost:older'])
  expect(held).toEqual([['older'], ['older']])
  expect(await f.receipts()).toEqual([])
  await f.registry.registry.dispose()
})

test('a refusal during a settlement build that already started', async () => {
  const f = await refusable()
  await f.put('older')
  await f.commits.journal.clear({ publishID: 'older', outcome: 'lost' })
  await f.put('retry')
  f.events.length = 0
  let commits = 0
  await f.commits.settle({
    releaseReenact,
    catchUpCommits,
    commit: async ({ build }) => {
      commits += 1
      await f.commits.journal.clear({ publishID: 'retry', outcome: 'refused' })
      const { commit, tokens, bodies, kind, journal } = await buildRequiredCommit(build)
      const epoch = Number(f.group.epoch)
      await f.commits.journal.put({
        publishID: 'rebuilt',
        expectedHead: null,
        epoch,
        commit,
        tokens,
        bodies,
        kind,
        journal,
      })
      return {}
    },
  })
  expect(commits).toBe(1)
  expect(f.events).toEqual(['lost:older'])
  expect(await f.commits.journal.get()).toBeNull()
  expect(await f.receipts()).toEqual([])
  await f.registry.registry.dispose()
})

async function unreadableOnce() {
  const f = await fixture()
  await f.registry.registry.dispose()
  const failure = defineErrors('ST', { CONNECTION_DOWN: 'unavailable' }).create('CONNECTION_DOWN')
  let failing = false
  const storage: typeof f.storage = {
    ...f.storage,
    store: async (scope) => {
      if (!failing || scope !== f.storage.base) return f.storage.store(scope)
      failing = false
      throw failure
    },
  }
  const registry = createDeviceGroupRegistry({ storage, runtime: f.runtime })
  const lost = vi.fn(async () => {})
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage,
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost: lost },
    },
    registry,
    groupID: f.groupID,
  })
  return {
    ...f,
    registry,
    commits,
    lost,
    failure,
    failNextRead: async () => {
      await registry.registry.reload(f.groupID).dropped
      failing = true
    },
    receipts: async () =>
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts ?? [],
  }
}

type RebaseParams = {
  commits: DeviceGroupCommits
  epoch: number
  build: GroupPeerCommitParams['build']
  outcome?: 'rebuilding' | 'lost'
}

async function rebase({ commits, epoch, build, outcome = 'rebuilding' }: RebaseParams) {
  const { commit, tokens, bodies, kind, journal } = await buildRequiredCommit(build)
  const publishID = `rebased-${outcome}`
  await commits.journal.put({
    publishID,
    expectedHead: null,
    epoch,
    commit,
    tokens,
    bodies,
    kind,
    journal,
  })
  await commits.journal.clear({ publishID, outcome })
}

test.each(['rebuilding', 'lost'] as const)(
  'an owed entry whose attempt ended as %s is reported lost once after a restart',
  async (outcome) => {
    const f = await fixture()
    const token = await ledgerToken(f, 'owed')
    const lost: Array<string> = []
    const open = (identity: typeof f.member.identity) =>
      createDeviceGroupCommits({
        device: {
          identity,
          runtime: f.runtime,
          storage: f.storage,
          protocols: {},
          handlers: () => ({}),
          hooks: {
            commitLost: async (_tx, event) => {
              lost.push(event.publishID)
            },
          },
        },
        registry: f.registry,
        groupID: f.groupID,
      })
    const receipts = async () =>
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts ?? []
    const replay = async () => ({ reenact: [token] })
    const admin = open(f.real.committer.identity)
    const deadline = PeerErrors.create('COMMIT_DEADLINE')
    await expect(
      admin.replay({
        replay,
        releaseReenact,
        catchUpCommits,
        commit: async ({ build }) => {
          await rebase({ commits: admin, epoch: Number(f.group.epoch), build, outcome })
          throw deadline
        },
      }),
    ).rejects.toBe(deadline)
    const [owed, ...others] = await receipts()
    expect(owed?.bodies).toEqual([token])
    expect(others).toEqual([])
    await open(f.member.identity).replay({
      replay,
      releaseReenact,
      catchUpCommits,
      commit: async ({ build }) => {
        await buildRequiredCommit(build)
        return {}
      },
    })
    expect(lost).toEqual([owed?.publishID])
    expect(await receipts()).toEqual([])
    await f.registry.registry.dispose()
  },
)

test.each(['a failed storage read', 'a commit deadline'] as const)(
  'an owed entry survives %s and is committed later',
  async (cause) => {
    const f = await unreadableOnce()
    const token = await ledgerToken(f, 'owed')
    const deadline = PeerErrors.create('COMMIT_DEADLINE')
    const error = await f.commits
      .replay({
        replay: async () => ({ reenact: [token] }),
        releaseReenact,
        catchUpCommits,
        commit: async ({ build }) => {
          if (cause === 'a commit deadline') {
            await rebase({ commits: f.commits, epoch: Number(f.group.epoch), build })
            throw deadline
          }
          await f.failNextRead()
          await buildRequiredCommit(build)
          return {}
        },
      })
      .catch((error: unknown) => error)
    expect(error).toBe(cause === 'a commit deadline' ? deadline : f.failure)
    expect(isRetryableSettlementError(error)).toBe(true)
    expect((await f.receipts()).map((receipt) => receipt.bodies)).toEqual([[token]])
    await f.commits.settle({
      releaseReenact,
      catchUpCommits,
      commit: async ({ build }) => {
        const { commit, tokens, bodies, kind, journal, onAccepted } =
          await buildRequiredCommit(build)
        await f.commits.journal.put({
          publishID: 'later',
          expectedHead: null,
          epoch: Number(f.group.epoch),
          commit,
          tokens,
          bodies,
          kind,
          journal,
        })
        await onAccepted()
        await f.commits.journal.clear({ publishID: 'later', outcome: 'installed' })
        return {}
      },
    })
    expect(await f.receipts()).toEqual([])
    expect((await f.registry.snapshot(f.groupID)).ledger.map((entry) => entry.token)).toContain(
      token,
    )
    expect(f.lost).not.toHaveBeenCalled()
    await f.registry.registry.dispose()
  },
)

test('a command whose rebuild cannot read storage is unavailable, not lost', async () => {
  const f = await unreadableOnce()
  const token = await ledgerToken(f, 'value')
  await expect(
    f.commits.commitLedger(
      {
        releaseReenact,
        catchUpCommits,
        commit: async ({ build }) => {
          const { commit, tokens, bodies, kind, journal } = await buildRequiredCommit(build)
          await f.commits.journal.put({
            publishID: 'rebuilt',
            expectedHead: null,
            epoch: Number(f.group.epoch),
            commit,
            tokens,
            bodies,
            kind,
            journal,
          })
          await f.commits.journal.clear({ publishID: 'rebuilt', outcome: 'rebuilding' })
          await f.failNextRead()
          await buildRequiredCommit(build)
          return {}
        },
      },
      { tokens: [token] },
    ),
  ).rejects.toBe(f.failure)
  expect(await f.receipts()).toEqual([])
  expect(f.lost).not.toHaveBeenCalled()
  await f.registry.registry.dispose()
})

test('a loss is stored before settlement consumes the receipts of other commits', async () => {
  const f = await fixture()
  const StorageErrors = defineErrors('ST', { WRITE_INTERRUPTED: 'outcomeUnknown' })
  let interrupted = false
  const lost: Array<string> = []
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: {
        ...f.storage,
        withTransaction: async (scope, fn) => {
          const result = await f.storage.withTransaction(scope, fn)
          if (interrupted) return result
          interrupted = true
          throw StorageErrors.create('WRITE_INTERRUPTED')
        },
      },
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (_tx, event) => {
          lost.push(event.publishID)
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const commit = async ({ build }: GroupPeerCommitParams) => {
    await buildRequiredCommit(build)
    return {}
  }
  await expect(
    commits.replay({
      releaseReenact,
      catchUpCommits,
      replay: async () => ({ reenact: ['owed'] }),
      commit,
    }),
  ).rejects.toThrow()
  await commits.settle()
  await commits.replay({ releaseReenact, catchUpCommits, replay: async () => ({}), commit })
  expect(lost).toHaveLength(1)
  await f.registry.registry.dispose()
})

test('a second settlement keeps its caller after the first settlement rejects', async () => {
  const f = await fixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          entered.resolve()
          await release.promise
          throw new Error('first failed')
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  await commits.journal.put({
    publishID: 'queued',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: [],
    kind: 'remove',
    journal: encodeCommitRecord({
      kind: 'remove',
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [f.member.identity.id],
    }),
  })
  await commits.journal.clear({ publishID: 'queued', outcome: 'lost' })
  const peer = { releaseReenact, catchUpCommits, commit: async () => ({}) }
  const first = expect(commits.settle(peer)).rejects.toThrow('first failed')
  await entered.promise
  const second = commits.settle(peer, () => true)
  release.resolve()
  await first
  expect(await second).toBe(true)
  await f.registry.registry.dispose()
})

test('a removed group settles missing ledger receipts without constructing a peer', async () => {
  const f = await fixture()
  let losses = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async () => {
          losses++
        },
      },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'removed',
    },
  })
  await commits.journal.put({
    publishID: 'removed',
    expectedHead: null,
    epoch: Number(f.group.epoch),
    commit: new Uint8Array(),
    tokens: [],
    bodies: [token],
    kind: 'ledger',
    journal: encodeCommitRecord({
      kind: 'ledger',
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [],
    }),
  })
  await commits.journal.clear({ publishID: 'removed', outcome: 'lost' })
  await commits.settle()
  expect(losses).toBe(1)
  expect((await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts).toEqual(
    [],
  )
  await f.registry.registry.dispose()
})

test('cleanup failure preserves the commit error and logs the cleanup error', async () => {
  const f = await fixture()
  const commitError = new Error('commit failed')
  const cleanupError = new Error('cleanup failed')
  const logger = getLogger('commit-cleanup')
  const warnings = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  const storage = {
    ...f.storage,
    withTransaction: async () => {
      throw cleanupError
    },
  }
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage,
      protocols: {},
      handlers: () => ({}),
      logger,
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  await expect(
    commits.commitLedger(
      {
        releaseReenact,
        catchUpCommits,
        commit: async () => {
          throw commitError
        },
      },
      { tokens: [] },
    ),
  ).rejects.toBe(commitError)
  expect(warnings).toHaveBeenCalledTimes(1)
  warnings.mockRestore()
  await f.registry.registry.dispose()
}, 30_000)

for (const outcome of ['lost', 'recovered'] as const) {
  test(`an unobservable custom commit reports its ${outcome} receipt`, async () => {
    const f = await fixture()
    const commitLost = vi.fn(async () => {})
    const commits = createDeviceGroupCommits({
      device: {
        identity: f.real.committer.identity,
        runtime: f.runtime,
        storage: f.storage,
        protocols: {},
        handlers: () => ({}),
        hooks: { commitLost },
      },
      registry: f.registry,
      groupID: f.groupID,
    })
    try {
      await commits.journal.put({
        publishID: 'unobservable',
        expectedHead: null,
        epoch: Number(f.group.epoch),
        commit: new Uint8Array(),
        tokens: [],
        bodies: [],
        kind: 'ledger',
        journal: encodeCommitRecord({
          kind: 'ledger',
          candidate: serializeGroupState(f.group),
          added: [],
          removed: [],
        }),
      })
      await commits.journal.clear({ publishID: 'unobservable', outcome })
      await commits.settle()
      expect(commitLost).toHaveBeenCalledTimes(1)
    } finally {
      await f.registry.registry.dispose()
    }
  }, 30_000)
}

test('a removed group logs a failing settlement hook during startup', async () => {
  const f = await fixture()
  await f.registry.registry.dispose()
  const records = (await f.storage.device(f.storage.base)).groups
  const record = await records.get(f.groupID)
  if (record == null) throw new Error('Missing group')
  await records.replace({
    ...record,
    status: 'removed',
    receipts: [
      {
        publishID: 'removed-loss',
        outcome: 'lost',
        kind: 'remove',
        bodies: [],
        journal: encodeCommitRecord({
          kind: 'remove',
          candidate: serializeGroupState(f.group),
          added: [],
          removed: [f.member.identity.id],
        }),
      },
    ],
  })
  const logger = getLogger('removed-settlement')
  const warnings = vi.spyOn(logger, 'warn').mockImplementation(() => {})
  const device = await createDevice({
    identity: f.real.committer.identity,
    runtime: f.runtime,
    storage: f.storage,
    protocols: {},
    handlers: () => ({}),
    logger,
    hooks: {
      commitLost: async () => {
        throw new RangeError('removed hook failed')
      },
    },
  })
  try {
    expect(warnings).toHaveBeenCalledWith(
      'Removed group settlement failed',
      expect.objectContaining({ groupID: f.groupID }),
    )
    expect((await records.get(f.groupID))?.receipts).toHaveLength(1)
  } finally {
    await device.dispose().catch(() => {})
    warnings.mockRestore()
  }
}, 30_000)

test('a waiting commit keeps its loss outcome while automatic and manual recovery queue', async () => {
  const f = await fixture()
  const lost = vi.fn(async () => {})
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost: lost },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'queued',
    },
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const recovering = vi.fn(async () => ({ advanced: false, reenact: [] }))
  const peer = {
    recover: recovering,
    releaseReenact,
    catchUpCommits,
    commit: async ({ build }: GroupPeerCommitParams) => {
      const built = await buildRequiredCommit(build)
      await commits.journal.put({
        publishID: 'waiting',
        expectedHead: null,
        epoch: Number(f.group.epoch),
        commit: new Uint8Array(),
        tokens: [],
        bodies: [],
        kind: 'ledger',
        journal: built.journal,
      })
      await commits.journal.clear({ publishID: 'waiting', outcome: 'recovered' })
      entered.resolve()
      await release.promise
      return {}
    },
  }
  const recoveryEntered = Promise.withResolvers<void>()
  const recovery = createDeviceRecovery({
    groupID: f.groupID,
    runtime: f.runtime,
    scheduler: getScheduler(f.runtime),
    eligible: () => true,
    run: () => {
      recoveryEntered.resolve()
      return commits.recover(peer, () => true)
    },
  })
  try {
    const committing = expect(
      commits.commitLedger(peer, { tokens: [token] }),
    ).rejects.toMatchObject({ name: 'CommitLostError' })
    await entered.promise
    recovery.report('stateMismatch')
    await recoveryEntered.promise
    const manual = recovery.recover()
    expect(recovering).not.toHaveBeenCalled()
    release.resolve()
    await Promise.all([committing, manual])
    expect(lost).not.toHaveBeenCalled()
    expect(recovering).toHaveBeenCalledTimes(1)
    expect(
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts,
    ).toEqual([])
  } finally {
    release.resolve()
    recovery.dispose()
    await f.registry.registry.dispose()
  }
})

async function loadGroup() {
  const f = await fixture()
  const device = {
    identity: f.real.committer.identity,
    runtime: f.runtime,
    storage: f.storage,
    protocols: {},
    handlers: () => ({}),
  }
  const work = createTaskScope()
  const hubs = createDeviceHubConnections(device)
  const runtimes = new Map<string, GroupRuntime<DeviceProtocols>>()
  const load = createDeviceGroupLoader({
    params: device,
    tunnelSlots: createDeviceTunnelSlots({ now: () => performance.now() }),
    registry: f.registry,
    work,
    scheduler: getScheduler(f.runtime),
    hubs,
    runtimes,
    views: new Map(),
    restarts: new Map(),
    failures: new Map(),
    commits: new Map(),
    emit: () => {},
    start: async () => {},
    fail: async () => {},
    interrupt: async () => {},
    mover: {
      wake: () => {},
      changed: () => {},
      retry: () => {},
      drop: () => {},
      expect: () => ({ committed: async () => {}, cancel: () => {} }),
      settled: () => {},
      health: () => null,
    },
    presenceRecords: createPresenceRecords({
      storage: f.storage,
      did: device.identity.id,
      members: async () => [],
      emit: () => {},
      run: async (fn) => fn(),
    }),
    localPresence: { get: () => null, set: async () => {}, advanceClock: async () => {} },
  })
  const record = await (await f.storage.device(f.storage.base)).groups.get(f.groupID)
  if (record == null) throw new Error('Missing record')
  await load(record, false)
  const runtime = runtimes.get(f.groupID)
  if (runtime?.recovery == null) throw new Error('Missing runtime')
  const close = async () => {
    work.close()
    await runtime.stop()
    await hubs.dispose()
    await f.registry.registry.dispose()
  }
  return { ...f, load, loaded: runtime, recovery: runtime.recovery, close }
}

test('decrypt reports require a ratchet failure in the current or unknown epoch and an active runtime', async () => {
  const f = await loadGroup()
  const { load } = f
  const report = vi.spyOn(f.recovery, 'report').mockImplementation(() => {})
  const epoch = f.registry.registry.groupEpoch(f.groupID)
  if (epoch == null) throw new Error('Missing epoch')
  const error = Object.assign(new Error('Desired generation too far in the future'), {
    name: 'ValidationError',
  })
  try {
    load.decryptFailure({ groupID: f.groupID, epoch: epoch - 1, error })
    load.decryptFailure({ groupID: f.groupID, epoch: epoch + 1, error })
    load.decryptFailure({ groupID: f.groupID, epoch, error: new Error('other') })
    expect(report).not.toHaveBeenCalled()
    load.decryptFailure({ groupID: f.groupID, epoch, error })
    load.decryptFailure({ groupID: f.groupID, error })
    expect(report).toHaveBeenCalledTimes(2)
    load.update(f.groupID, { status: 'removed' })
    load.decryptFailure({ groupID: f.groupID, epoch, error })
    expect(report).toHaveBeenCalledTimes(2)
  } finally {
    await f.close()
  }
})

test('recovery rejects a failed owed-entry write and retains the entries before settlement on retry', async () => {
  const f = await fixture()
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'retained',
    },
  })
  const writeError = new Error('receipt storage unavailable')
  const settlementError = new Error('connection lost')
  let refuseWrite = true
  const storage = {
    ...f.storage,
    withTransaction: async <T>(
      scope: typeof f.storage.base,
      fn: (tx: typeof f.storage.base) => Promise<T>,
    ): Promise<T> => {
      if (refuseWrite) throw writeError
      return f.storage.withTransaction(scope, fn)
    },
  }
  const reconcile = vi.fn()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  commits.events.on('settlementNeeded', reconcile)
  const peer = {
    recover: vi
      .fn()
      .mockResolvedValueOnce({ advanced: false, reenact: [token] })
      .mockResolvedValue({ advanced: false, reenact: [] }),
    releaseReenact,
    catchUpCommits,
    commit: vi.fn(async () => {
      throw settlementError
    }),
  }
  try {
    await expect(commits.recover(peer, () => true)).rejects.toBe(writeError)
    expect(peer.commit).not.toHaveBeenCalled()
    expect(reconcile).toHaveBeenCalledTimes(1)
    refuseWrite = false
    await expect(commits.recover(peer, () => true)).rejects.toBe(settlementError)
    expect(
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts.map(
        (receipt) => receipt.bodies,
      ),
    ).toEqual([[token]])
  } finally {
    await f.registry.registry.dispose()
  }
})

test('a storage outage after the peer recovered reports an interrupted recovery', async () => {
  const f = await fixture()
  const outage = unreachable()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const read = vi.spyOn(f.storage, 'device')
  const peer = {
    recover: async () => {
      read.mockRejectedValue(outage)
      return { advanced: true, reenact: [] }
    },
    releaseReenact,
    catchUpCommits,
    commit: vi.fn(async () => ({})),
  }
  try {
    await expect(commits.recover(peer, () => true)).rejects.toMatchObject({
      reason: 'RECOVERY_INTERRUPTED',
      cause: outage,
    })
  } finally {
    read.mockRestore()
    await f.registry.registry.dispose()
  }
})

test('a recovery whose group stops keeps the owed entries for later and writes nothing', async () => {
  const f = await fixture()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let eligible = true
  const peer = {
    recover: async () => {
      entered.resolve()
      await release.promise
      return { advanced: true, reenact: ['owed'] }
    },
    releaseReenact,
    catchUpCommits,
    commit: vi.fn(async () => ({})),
  }
  try {
    const write = vi.spyOn(f.storage, 'withTransaction')
    const recovering = expect(commits.recover(peer, () => eligible)).rejects.toMatchObject({
      reason: 'RECOVERY_INTERRUPTED',
    })
    await entered.promise
    let drained = false
    const draining = commits.drained().then(() => {
      drained = true
    })
    eligible = false
    await Promise.resolve()
    expect(drained).toBe(false)
    release.resolve()
    await Promise.all([recovering, draining])
    expect(write).not.toHaveBeenCalled()
    expect(peer.commit).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await f.registry.registry.dispose()
  }
})

const unreachable = () => HubClientErrors.create('HUB_UNREACHABLE', { message: 'hub is offline' })

test('a commit held back by an unresolved earlier settlement reports that it did not run', async () => {
  const f = await fixture()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'earlier',
    },
  })
  const unknown = PeerErrors.create('COMMIT_OUTCOME_UNKNOWN', { cause: unreachable() })
  const peer = {
    recover: async () => ({ advanced: false, reenact: [token] }),
    releaseReenact,
    catchUpCommits,
    commit: vi.fn(async () => {
      throw unknown
    }),
  }
  const build = vi.fn(async () => {
    throw new Error('not reached')
  })
  try {
    await expect(commits.recover(peer, () => true)).rejects.toBe(unknown)
    await expect(commits.commit(peer, { build })).rejects.toMatchObject({
      reason: 'HUB_UNAVAILABLE',
      cause: unknown,
    })
    expect(build).not.toHaveBeenCalled()
  } finally {
    await f.registry.registry.dispose()
  }
})

test('a published commit whose settlement cannot reach the hub reports an unknown outcome', async () => {
  const f = await fixture()
  const error = unreachable()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const token = await signLedgerEntry({
    identity: f.real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: f.groupID,
      subject: f.real.committer.identity.id,
      value: 'published',
    },
  })
  let published = false
  const peer = {
    releaseReenact,
    catchUpCommits,
    commit: async ({ build }: GroupPeerCommitParams) => {
      if (published) throw error
      published = true
      const built = await buildRequiredCommit(build)
      await commits.journal.put({
        publishID: 'published',
        expectedHead: null,
        epoch: Number(f.group.epoch),
        commit: built.commit,
        tokens: built.tokens,
        bodies: [token],
        kind: built.kind,
        journal: built.journal,
      })
      await commits.journal.clear({ publishID: 'published', outcome: 'rebuilding' })
      return {}
    },
  }
  try {
    await expect(commits.commitLedger(peer, { tokens: [token] })).rejects.toMatchObject({
      reason: 'COMMIT_OUTCOME_UNKNOWN',
      cause: error,
    })
  } finally {
    await f.registry.registry.dispose()
  }
}, 30_000)

test('a rejected commit whose cleanup fails still asks for settlement', async () => {
  const f = await fixture()
  const onReconcile = vi.fn()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: {
        ...f.storage,
        withTransaction: async () => {
          throw new Error('Storage failed')
        },
      },
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  commits.events.on('settlementNeeded', onReconcile)
  const refused = new Error('Commit refused')
  await expect(
    commits.remove(
      {
        releaseReenact,
        catchUpCommits,
        commit: async ({ build }) => {
          await buildRequiredCommit(build)
          throw refused
        },
      },
      f.member.identity.id,
    ),
  ).rejects.toBe(refused)
  expect(onReconcile).toHaveBeenCalledOnce()
  await f.registry.registry.dispose()
})

test('entries that a closed log returns after the membership changed are not written', async () => {
  const f = await fixture()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const { groups } = await f.storage.device(f.storage.base)
  const read = async () => {
    const record = await groups.get(f.groupID)
    if (record == null) throw new Error('Missing record')
    return record
  }
  const result = { advanced: false, reenact: ['owed'] }
  const reads: Array<boolean> = []
  const peer = (between: () => Promise<unknown>) => ({
    releaseReenact,
    leaveLog: async ({ read }: { read: boolean }) => {
      reads.push(read)
      await between()
      return result
    },
  })
  const rejoin = async () => groups.replace({ ...(await read()), membership: 1 })
  await expect(commits.leaveLog({ peer: peer(rejoin), read: true })).rejects.toMatchObject({
    name: 'GroupRecordConflictError',
  })
  expect((await read()).receipts).toEqual([])
  await commits.leaveLog({ peer: peer(async () => {}), read: false })
  expect((await read()).receipts).toMatchObject([{ outcome: 'recovered', bodies: ['owed'] }])
  expect(reads).toEqual([true, false])
  await f.registry.registry.dispose()
})

test('entries that a closed log returned are kept when saving them fails', async () => {
  const f = await fixture()
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      runtime: f.runtime,
      storage: f.storage,
      protocols: {},
      handlers: () => ({}),
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const receipts = async () =>
    (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts
  vi.spyOn(f.storage, 'withTransaction').mockRejectedValueOnce(new Error('disk full'))
  const reenact = [['owed']]
  const leaveLog = async () => ({ advanced: false, reenact: reenact.shift() })
  await expect(
    commits.leaveLog({ peer: { releaseReenact, leaveLog }, read: true }),
  ).rejects.toThrow('disk full')
  expect(await receipts()).toEqual([])
  await commits.leaveLog({ peer: { releaseReenact, leaveLog }, read: true })
  expect(await receipts()).toMatchObject([{ outcome: 'recovered', bodies: ['owed'] }])
  await commits.leaveLog({ peer: { releaseReenact, leaveLog }, read: true })
  expect(await receipts()).toHaveLength(1)
  await f.registry.registry.dispose()
})

test.each(['first', 'second'] as const)(
  'two holds are independent when the %s is released first',
  async (order) => {
    const f = await fixture()
    const commits = createDeviceGroupCommits({
      device: {
        identity: f.real.committer.identity,
        runtime: f.runtime,
        storage: f.storage,
        protocols: {},
        handlers: () => ({}),
      },
      registry: f.registry,
      groupID: f.groupID,
    })
    const errors = { first: new Error('first'), second: new Error('second') }
    const releases = { first: commits.hold(errors.first), second: commits.hold(errors.second) }
    const last = order === 'first' ? 'second' : 'first'
    releases[order]()
    releases[order]()
    expect(commits.refusal()).toBe(errors[last])
    releases[last]()
    expect(commits.refusal()).toBeUndefined()
    await f.registry.registry.dispose()
  },
)

test('a log that a move closed stays closed for its runtime', async () => {
  const f = await loadGroup()
  const { load } = f
  try {
    load.update(f.groupID, { designatedHubURL: 'https://old.example/' })
    const hubChange = {
      hubURL: 'https://new.example/',
      hubStoreID: 'new',
      serverDID: 'did:key:new',
      readOwed: false,
    }
    expect(f.loaded.status().closed).toBe(false)
    load.hubChanged({ groupID: f.groupID, hubChange, revision: 1 })
    load.hubChanged({ groupID: f.groupID, hubChange: null, revision: 2 })
    expect(f.loaded.status().closed).toBe(true)
  } finally {
    await f.close()
  }
})

test.each(['replay', 'commit', 'recover', 'leaveLog'] as const)(
  'an owed entry from %s is released before its loss is reported, also after a failed release and a restart',
  async (path) => {
    const f = await fixture()
    const owed = await ledgerToken(f, 'owed')
    const steps: Array<string> = []
    let intent = [owed]
    let failing = true
    const open = () =>
      createDeviceGroupCommits({
        device: {
          identity: f.member.identity,
          runtime: f.runtime,
          storage: f.storage,
          protocols: {},
          handlers: () => ({}),
          hooks: {
            commitLost: async () => {
              steps.push('lost')
            },
          },
        },
        registry: f.registry,
        groupID: f.groupID,
      })
    const drain = async () => ({ advanced: false, reenact: [...intent] })
    let ownCommit = path === 'commit'
    const peer = {
      replay: drain,
      recover: drain,
      leaveLog: drain,
      commit: async ({ build }: GroupPeerCommitParams) => {
        if (ownCommit) {
          ownCommit = false
          return drain()
        }
        await buildRequiredCommit(build)
        return {}
      },
      catchUpCommits,
      releaseReenact: async (tokens: Array<string>) => {
        steps.push('release')
        if (failing) throw HubClientErrors.create('HUB_UNREACHABLE')
        intent = intent.filter((token) => !tokens.includes(token))
      },
    }
    const receipts = async () =>
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts
    const first = open()
    const unavailable = { category: 'unavailable' }
    if (path === 'replay') await expect(first.replay(peer)).rejects.toMatchObject(unavailable)
    if (path === 'commit') {
      const tokens = [await ledgerToken(f, 'own')]
      await expect(first.commitLedger(peer, { tokens })).rejects.toMatchObject({
        reason: 'COMMIT_OUTCOME_UNKNOWN',
      })
    }
    if (path === 'recover')
      await expect(first.recover(peer, () => true)).rejects.toMatchObject({
        reason: 'RECOVERY_INTERRUPTED',
      })
    if (path === 'leaveLog') {
      await first.leaveLog({ peer, read: false })
      await expect(first.replay(peer)).rejects.toMatchObject(unavailable)
    }
    expect(new Set(steps)).toEqual(new Set(['release']))
    steps.length = 0
    expect(await receipts()).toMatchObject([{ bodies: [owed] }])
    failing = false
    await open().replay(peer)
    expect(steps).toEqual(['release', 'lost'])
    expect(await receipts()).toEqual([])
    await open().replay(peer)
    expect(steps).toEqual(['release', 'lost'])
    await f.registry.registry.dispose()
  },
)

test.each([false, true])(
  'a non-replayable empty-body receipt judges the original entry: installed=%s',
  async (installed) => {
    const f = await fixture()
    const token = await ledgerToken(f, 'non-replayable')
    const result = await commitLedgerEntries({
      group: f.group,
      identity: f.real.committer.identity,
      tokens: [token],
    })
    const lost = vi.fn(async () => {})
    const commits = createDeviceGroupCommits({
      device: {
        identity: f.real.committer.identity,
        storage: f.storage,
        runtime: f.runtime,
        protocols: {},
        handlers: () => ({}),
        hooks: { commitLost: lost },
      },
      registry: f.registry,
      groupID: f.groupID,
    })
    const entryID = result.newGroup.ledger.find((entry) => entry.token === token)?.entryID
    if (entryID == null) throw new Error('Missing entry')
    await commits.journal.put({
      kind: 'ledger',
      replay: false,
      publishID: 'non-replayable',
      expectedHead: null,
      epoch: 0,
      commit: result.commitMessage,
      tokens: result.carriedTokens,
      bodies: [token],
      journal: encodeCommitRecord({
        kind: 'ledger',
        replay: false,
        candidate: serializeGroupState(result.newGroup),
        added: [],
        removed: [],
        bodies: [token],
      }),
    })
    await commits.journal.clear({ publishID: 'non-replayable', outcome: 'lost' })
    if (installed)
      await f.registry.access(f.groupID).mutate(async (_live, persist) => persist(result.newGroup))
    const peer = { commit: vi.fn(), releaseReenact, catchUpCommits }
    await commits.settle(peer)
    expect(peer.commit).not.toHaveBeenCalled()
    expect(lost).toHaveBeenCalledTimes(installed ? 0 : 1)
    if (!installed) expect(lost.mock.calls[0]).toMatchObject([{}, { droppedTokens: [token] }])
    expect(
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts,
    ).toEqual([])
    await f.registry.registry.dispose()
  },
)

test.each([undefined, false])(
  'a null build settles earlier receipts and drops its race: replay=%s',
  async (replay) => {
    const f = await fixture()
    const notices: Array<string> = []
    const admitCommit = vi.fn(async () => {})
    const commits = createDeviceGroupCommits({
      device: {
        identity: f.real.committer.identity,
        storage: f.storage,
        runtime: f.runtime,
        protocols: {},
        handlers: () => ({}),
        hooks: {
          admitCommit,
          commitLost: async (_tx, notice) => {
            notices.push(notice.publishID)
          },
        },
      },
      registry: f.registry,
      groupID: f.groupID,
    })
    await commits.journal.put({
      kind: 'remove',
      publishID: 'earlier',
      expectedHead: null,
      epoch: 0,
      commit: new Uint8Array([1]),
      tokens: [],
      bodies: [],
      journal: encodeCommitRecord({
        kind: 'remove',
        candidate: serializeGroupState(f.group),
        added: ['missing'],
        removed: [],
      }),
    })
    await commits.journal.clear({ publishID: 'earlier', outcome: 'lost' })
    let attempts = 0
    const peer = {
      catchUpCommits,
      releaseReenact,
      commit: async ({ build }: GroupPeerCommitParams) => {
        const built = await buildRequiredCommit(build)
        const { commit, tokens, bodies, kind, journal, replay } = built
        await commits.journal.put({
          commit,
          tokens,
          bodies,
          kind,
          journal,
          replay,
          publishID: 'racing',
          expectedHead: null,
          epoch: 0,
        })
        await commits.journal.clear({ publishID: 'racing', outcome: 'rebuilding' })
        expect(await build()).toBeNull()
        return {}
      },
    }
    await commits.commit(peer, {
      build: async ({ group }) => {
        if (++attempts > 1) return null
        return {
          kind: 'ledger',
          replay,
          result: await commitLedgerEntries({
            group,
            identity: f.real.committer.identity,
            tokens: [await ledgerToken(f, 'racing')],
          }),
        }
      },
    })
    expect(attempts).toBe(2)
    expect(notices).toEqual(['earlier'])
    expect(admitCommit).toHaveBeenCalledTimes(2)
    expect(
      (await (await f.storage.device(f.storage.base)).groups.get(f.groupID))?.receipts,
    ).toEqual([])
    await f.registry.registry.dispose()
  },
)

test('a non-replayable record never reissues populated receipt bodies', async () => {
  const f = await fixture()
  const token = await ledgerToken(f, 'non-replayable populated receipt')
  const records = (await f.storage.device(f.storage.base)).groups
  const group = await records.get(f.groupID)
  if (group == null) throw new Error('Missing group')
  const receipt = {
    kind: 'ledger' as const,
    outcome: 'lost' as const,
    publishID: 'populated',
    bodies: [token],
    journal: encodeCommitRecord({
      kind: 'ledger',
      replay: false,
      bodies: [token],
      candidate: serializeGroupState(f.group),
      added: [],
      removed: [],
    }),
  }
  await records.replace({ ...group, receipts: [receipt] })
  const commitLost = vi.fn(async () => {})
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      storage: f.storage,
      runtime: f.runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const peer = { commit: vi.fn(), releaseReenact, catchUpCommits }
  await commits.settle(peer)
  expect(peer.commit).not.toHaveBeenCalled()
  expect(commitLost).toHaveBeenCalledTimes(1)
  await f.registry.registry.dispose()
})

test('lost lifecycle requests keep offline targets and reset metadata across a rolled back hook', async () => {
  const f = await fixture()
  const removal = {
    deny: ['offline'],
    remove: [{ did: 'manager', add: 'add' }],
    alsoRemove: ['dependent'],
  }
  const reset = { generation: 2, head: { sequence: 3, digest: 'reset' } }
  let refuse = true
  const commitLost = vi.fn(async (_tx: MemoryScope, notice: DeviceCommitNotice) => {
    expect(notice).toMatchObject({ kind: 'remove', removal, reset })
    notice.removal?.deny.push('changed')
    if (notice.reset != null) notice.reset.head.digest = 'changed'
    if (refuse) throw new Error('app failure')
  })
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.real.committer.identity,
      storage: f.storage,
      runtime: f.runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost },
    },
    registry: f.registry,
    groupID: f.groupID,
  })
  const blob = encodeCommitRecord({
    kind: 'remove',
    replay: false,
    removal,
    reset,
    candidate: serializeGroupState(f.group),
    added: ['missing'],
    removed: [],
  })
  await commits.journal.put({
    kind: 'remove',
    replay: false,
    publishID: 'lifecycle',
    expectedHead: null,
    epoch: 0,
    journal: blob,
    commit: new Uint8Array([1]),
    tokens: [],
    bodies: [],
  })
  await commits.journal.clear({ publishID: 'lifecycle', outcome: 'lost' })
  await expect(commits.settle()).rejects.toThrow()
  const records = (await f.storage.device(f.storage.base)).groups
  expect((await records.get(f.groupID))?.receipts).toHaveLength(1)
  refuse = false
  await commits.settle()
  expect(commitLost).toHaveBeenCalledTimes(2)
  expect((await records.get(f.groupID))?.receipts).toEqual([])
  await f.registry.registry.dispose()
})
