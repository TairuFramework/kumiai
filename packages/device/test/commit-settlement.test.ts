import { createInception } from '@kokuin/controller'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HubClientErrors } from '@kumiai/hub-client'
import { encodeGroupAnchor, serializeGroupState, signLedgerEntry } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import type { CommitJournalOutcome, GroupPeerCommitParams } from '@kumiai/rpc'
import { getLogger } from '@sozai/log'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { encodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDevice } from '../src/device.js'
import type { DeviceProtocols } from '../src/device-types.js'
import { createDeviceGroupLoader } from '../src/group-loading.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import type { GroupRuntime } from '../src/group-runtime.js'
import { createDeviceHubConnections } from '../src/hub-connections.js'
import { createPresenceRecords } from '../src/presence-records.js'
import { createDeviceRecovery } from '../src/recovery.js'
import { createTaskScope } from '../src/tasks.js'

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
    commit: async ({ build }) => {
      if (++attempts === 1) return {}
      const pending = await build()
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
        commit: async ({ build }) => {
          const pending = await build()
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
    commit: async ({ build }) => {
      await build()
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
        commit: async ({ build }) => {
          const pending = await build()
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
    commit: async ({ build }) => {
      const pending = await build()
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
  const peer = { commit: async () => ({}) }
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
    commit: async ({ build }: GroupPeerCommitParams) => {
      const built = await build()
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
    eligible: () => true,
    onChange: () => {},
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

test('decrypt reports require a ratchet failure in the current or unknown epoch and an active runtime', async () => {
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
    registry: f.registry,
    work,
    hubs,
    runtimes,
    views: new Map(),
    restarts: new Map(),
    failures: new Map(),
    commits: new Map(),
    emit: () => {},
    start: async () => {},
    fail: async () => {},
    presenceRecords: createPresenceRecords({
      storage: f.storage,
      did: device.identity.id,
      members: async () => [],
      emit: () => {},
      run: async (fn) => fn(),
    }),
    localPresence: { get: () => null, set: async () => {} },
  })
  const record = await (await f.storage.device(f.storage.base)).groups.get(f.groupID)
  if (record == null) throw new Error('Missing record')
  await load(record, false)
  const runtime = runtimes.get(f.groupID)
  if (runtime?.recovery == null) throw new Error('Missing runtime')
  const report = vi.spyOn(runtime.recovery, 'report').mockImplementation(() => {})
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
    work.close()
    await runtime.stop()
    await hubs.dispose()
    await f.registry.registry.dispose()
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
    onReconcile: reconcile,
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
  const peer = {
    recover: vi
      .fn()
      .mockResolvedValueOnce({ advanced: false, reenact: [token] })
      .mockResolvedValue({ advanced: false, reenact: [] }),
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

type PublishCase = {
  name: string
  journalled: boolean
  error: Error
  outcome?: CommitJournalOutcome
  reported: 'unknown' | 'same'
}
const unreachable = () => HubClientErrors.create('HUB_UNREACHABLE', { message: 'hub is offline' })
const publishCases: Array<PublishCase> = [
  { name: 'before its journal write', journalled: false, error: unreachable(), reported: 'same' },
  {
    name: 'with its entry journalled',
    journalled: true,
    error: unreachable(),
    reported: 'unknown',
  },
  {
    name: 'after its entry was withdrawn',
    journalled: true,
    error: unreachable(),
    outcome: 'rebuilding',
    reported: 'same',
  },
  {
    name: 'with an uncoded error and its entry journalled',
    journalled: true,
    error: new Error('host failed'),
    reported: 'same',
  },
]
for (const { name, journalled, error, outcome, reported } of publishCases) {
  test(`a commit that fails ${name} reports ${reported === 'same' ? 'the original error' : 'an unknown outcome'}`, async () => {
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
        value: 'attempt',
      },
    })
    const peer = {
      commit: async ({ build }: GroupPeerCommitParams) => {
        const built = await build()
        if (journalled)
          await commits.journal.put({
            publishID: 'attempt',
            expectedHead: null,
            epoch: Number(f.group.epoch),
            commit: built.commit,
            tokens: built.tokens,
            bodies: built.bodies,
            kind: built.kind,
            journal: built.journal,
          })
        if (outcome != null) await commits.journal.clear({ publishID: 'attempt', outcome })
        throw error
      },
    }
    try {
      const failure = await commits
        .commitLedger(peer, { tokens: [token] })
        .catch((failure: unknown) => failure)
      if (reported === 'same') expect(failure).toBe(error)
      else
        expect(failure).toMatchObject({
          code: 'KM09',
          reason: 'COMMIT_OUTCOME_UNKNOWN',
          message: 'hub is offline',
          cause: error,
        })
    } finally {
      await f.registry.registry.dispose()
    }
  }, 30_000)
}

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
    commit: async ({ build }: GroupPeerCommitParams) => {
      if (published) throw error
      published = true
      const built = await build()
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
