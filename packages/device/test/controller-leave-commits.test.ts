import {
  commitInvite,
  commitSelfRemovals,
  createInvite,
  createKeyPackageBundle,
  DEVICE_ENTRY_TYPE,
  ledgerEntryDigest,
  removeLeavingLeaves,
  requestLeave,
} from '@kumiai/mls'
import type { GroupPeerCommitParams } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { decodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { buildRequiredCommit } from './fixtures/commit.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { together } from './fixtures/team.js'

for (const operation of ['leave', 'left'] as const) {
  for (const replay of [undefined, true]) {
    test(`${operation} forces replay off for a custom build with replay=${replay}`, async () => {
      const f = await createControllerTeam()
      const own = f.members[0]
      if (own == null) throw new Error('Missing member')
      if (operation === 'left') {
        await f.groups[1]?.leave()
        await together(...f.groups)
      }
      await f.devices[0]?.dispose()
      const storage = own.base
      const runtime = createRuntime()
      const registry = createDeviceGroupRegistry({ storage, runtime })
      const commits = createDeviceGroupCommits({
        device: { identity: own.identity, storage, runtime, protocols: {}, handlers: () => ({}) },
        registry,
        groupID: f.groupID,
        controlled: true,
      })
      const peer = {
        catchUpCommits: async () => 'current' as const,
        releaseReenact: async () => {},
        commit: async ({ build }: GroupPeerCommitParams) => {
          const pending = await buildRequiredCommit(build)
          expect(pending.replay).toBe(false)
          expect(decodeCommitRecord(pending.journal)).toMatchObject({
            replay: false,
            bodies: operation === 'left' ? [] : pending.bodies,
          })
          expect(pending.bodies).toHaveLength(1)
          const { commit, tokens, bodies, kind, journal, replay } = pending
          await commits.journal.put({
            commit,
            tokens,
            bodies,
            kind,
            journal,
            replay,
            publishID: 'installed',
            expectedHead: null,
            epoch: 0,
          })
          await pending.onAccepted()
          await commits.journal.clear({ publishID: 'installed', outcome: 'lost' })
          return {}
        },
      }
      try {
        await commits.commit(peer, {
          build: async ({ group }) => {
            const result =
              operation === 'leave'
                ? await requestLeave({ group, identity: own.identity })
                : (await removeLeavingLeaves({ group, identity: own.identity })).result
            if (result == null) throw new Error('Missing result')
            return { kind: 'ledger', replay, result }
          },
        })
      } finally {
        await registry.registry.dispose()
      }
    })
  }
}

for (const operation of ['leave', 'removeLeaving'] as const) {
  for (const equivalent of [false, true]) {
    test(`${operation} reports a lost publication once despite equivalent state=${equivalent}`, async () => {
      const f = await createControllerTeam()
      const own = f.members[0]
      if (own == null) throw new Error('Missing member')
      if (operation === 'removeLeaving') {
        await f.groups[1]?.leave()
        await together(...f.groups)
      }
      await f.devices[0]?.dispose()
      const storage = own.base
      const runtime = createRuntime()
      const registry = createDeviceGroupRegistry({ storage, runtime })
      const notices: Array<DeviceCommitNotice> = []
      const admitted: Array<DeviceCommitNotice> = []
      const commits = createDeviceGroupCommits({
        device: {
          identity: own.identity,
          storage,
          runtime,
          protocols: {},
          handlers: () => ({}),
          hooks: {
            admitCommit: async (_tx, notice) => {
              admitted.push(notice)
            },
            commitLost: async (tx, notice) => {
              storage.onCommit(tx, () => notices.push(notice))
            },
          },
        },
        registry,
        groupID: f.groupID,
        controlled: true,
      })
      const peer = {
        catchUpCommits: async () => 'current' as const,
        releaseReenact: vi.fn(async () => {}),
        commit: async ({ build }: GroupPeerCommitParams) => {
          const pending = await buildRequiredCommit(build)
          const { commit, tokens, bodies, kind, journal, replay } = pending
          expect(decodeCommitRecord(journal)).toMatchObject({ lifecycle: true, replay: false })
          await commits.journal.put({
            commit,
            tokens,
            bodies,
            kind,
            journal,
            replay,
            publishID: 'original-publication',
            expectedHead: null,
            epoch: 0,
          })
          if (equivalent)
            await registry.adoptOwn({
              groupID: f.groupID,
              handle: await (async () => {
                const group = await own.handle(f.groupID)
                const result =
                  operation === 'leave'
                    ? await requestLeave({ group, identity: own.identity })
                    : (await removeLeavingLeaves({ group, identity: own.identity })).result
                if (result == null) throw new Error('Missing result')
                return result.newGroup
              })(),
              publishID: 'different-publication',
            })
          throw new Error('restart')
        },
      }
      try {
        await expect(commits[operation](peer)).rejects.toThrow('restart')
        await commits.journal.clear({ publishID: 'original-publication', outcome: 'lost' })
        await commits.settle()
        await commits.settle()
        expect(admitted).toMatchObject([
          { kind: operation === 'leave' ? 'leave' : 'remove', publishID: 'original-publication' },
        ])
        expect(notices).toMatchObject([
          {
            kind: operation === 'leave' ? 'leave' : 'remove',
            publishID: 'original-publication',
            droppedTokens: [],
          },
        ])
        expect((await own.read(f.groupID)).receipts).toEqual([])
      } finally {
        await registry.registry.dispose()
      }
    })
  }
}

test('recovery reports only an open own leave and resends app entries', async () => {
  const f = await createControllerTeam()
  const [own, other] = f.members
  if (own == null || other == null) throw new Error('Missing member')
  await f.devices[0]?.dispose()
  const storage = own.base
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const notices: Array<DeviceCommitNotice> = []
  const commits = createDeviceGroupCommits({
    device: {
      identity: own.identity,
      storage,
      runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (tx, notice) => {
          storage.onCommit(tx, () => notices.push(notice))
        },
      },
    },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  const leave = await own.sign(f.groupID, {
    type: DEVICE_ENTRY_TYPE,
    subject: own.did,
    value: { op: 'leave' },
  })
  const closed = await own.sign(f.groupID, {
    type: DEVICE_ENTRY_TYPE,
    subject: own.did,
    ord: 'earlier',
    value: { op: 'leave' },
  })
  expect(ledgerEntryDigest(closed)).not.toBe(ledgerEntryDigest(leave))
  const foreign = await other.sign(f.groupID, {
    type: DEVICE_ENTRY_TYPE,
    subject: other.did,
    value: { op: 'leave' },
  })
  const left = await other.sign(f.groupID, {
    type: DEVICE_ENTRY_TYPE,
    subject: own.did,
    value: { op: 'left', leave: ledgerEntryDigest(closed) },
  })
  const app = await own.sign(f.groupID, { type: 'app.value', subject: own.did, value: 'keep' })
  const released: Array<string> = []
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async (tokens: Array<string>) => {
      released.push(...tokens)
    },
    recover: async () => ({ advanced: true, reenact: [closed, leave, foreign, left, app] }),
    commit: vi.fn(async ({ build }: GroupPeerCommitParams) => {
      const pending = await buildRequiredCommit(build)
      expect(pending.bodies).toEqual([app])
      const { commit, tokens, bodies, kind, journal, replay } = pending
      await commits.journal.put({
        commit,
        tokens,
        bodies,
        kind,
        journal,
        replay,
        publishID: 'app-installed',
        expectedHead: null,
        epoch: 0,
      })
      await pending.onAccepted()
      await commits.journal.clear({ publishID: 'app-installed', outcome: 'lost' })
      return {}
    }),
  }
  try {
    await commits.recover(
      { ...peer, recover: async () => ({ advanced: true, reenact: [closed, left, foreign] }) },
      () => true,
    )
    expect(notices).toEqual([])
    expect(peer.commit).not.toHaveBeenCalled()
    await commits.recover(peer, () => true)
    await commits.settle(peer)
    expect(peer.commit).toHaveBeenCalledOnce()
    expect(notices).toMatchObject([{ kind: 'leave', droppedTokens: [] }])
    expect(notices).toHaveLength(1)
    expect(new Set(released)).toEqual(new Set([closed, leave, foreign, left, app]))
  } finally {
    await registry.registry.dispose()
  }
})

test('a stored removal of a leaver is not lost when another member removed it', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership', 'membership'] })
  const [own, , other] = f.members
  if (own == null || other == null) throw new Error('Missing member')
  await f.groups[1]?.leave()
  await together(...f.groups)
  for (const device of f.devices) await device.dispose()
  const storage = own.base
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const commitLost = vi.fn(async () => {})
  const commits = createDeviceGroupCommits({
    device: {
      identity: own.identity,
      storage,
      runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost },
    },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  const build = async (params: Parameters<typeof removeLeavingLeaves>[0]) => {
    const { result } = await removeLeavingLeaves(params)
    if (result == null) throw new Error('Missing removal')
    return result
  }
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async () => {},
    commit: async (params: GroupPeerCommitParams) => {
      const { commit, tokens, bodies, kind, journal, replay } = await buildRequiredCommit(
        params.build,
      )
      expect(bodies).toHaveLength(1)
      await commits.journal.put({
        commit,
        tokens,
        bodies,
        kind,
        journal,
        replay,
        publishID: 'overtaken',
        expectedHead: null,
        epoch: 0,
      })
      const winner = await build({
        group: await other.handle(f.groupID),
        identity: other.identity,
      })
      const handle = (await own.handle(f.groupID)).clone({
        resolveLedgerEntries: async (ids) =>
          winner.newGroup.ledgerTokens.filter((token) => ids.includes(ledgerEntryDigest(token))),
      })
      await handle.processMessage({ message: winner.commitMessage })
      expect(handle.ledgerTokens).not.toContain(bodies[0])
      await registry.adoptOwn({ groupID: f.groupID, handle, publishID: 'other' })
      throw new Error('restart')
    },
  }
  try {
    await expect(
      commits.commit(peer, {
        build: async ({ group }) => ({
          kind: 'remove',
          result: await build({ group, identity: own.identity }),
        }),
      }),
    ).rejects.toThrow('restart')
    await commits.journal.clear({ publishID: 'overtaken', outcome: 'lost' })
    await commits.settle()
    expect((await own.read(f.groupID)).receipts).toEqual([])
    expect(commitLost).not.toHaveBeenCalled()
  } finally {
    await registry.registry.dispose()
  }
})

test('two members remove a leaver at once and the loser gets back only its own entry', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership', 'membership'] })
  const leaver = f.members[2]
  if (leaver == null) throw new Error('Missing member')
  await f.groups[2]?.leave()
  await together(...f.groups)
  const callers = [0, 1].map((index) => {
    const member = f.members[index]
    const group = f.groups[index]
    if (member == null || group == null) throw new Error('Missing caller')
    return { member, group }
  })
  const entries = await Promise.all(
    callers.map(({ member }) =>
      member.sign(f.groupID, { type: 'app.note', subject: member.did, value: member.did }),
    ),
  )
  const settled = await Promise.allSettled(
    callers.map(({ group }, index) =>
      group.remove(leaver.did, { ledgerEntries: [entries[index] ?? ''] }),
    ),
  )
  const lost = settled.flatMap((result, index) =>
    result.status === 'rejected' ? [{ reason: result.reason, entry: entries[index] }] : [],
  )
  expect(lost).toHaveLength(1)
  expect(lost[0]?.reason).toMatchObject({
    name: 'CommitLostError',
    droppedTokens: [lost[0]?.entry],
  })
})

for (const builder of ['invite', 'retained-proposal'] as const) {
  test(`${builder} with an automatic closure is never replayable`, async () => {
    const f = await createControllerTeam()
    const [own, target] = f.members
    const binding = f.bindings[1]
    if (own == null || target == null || binding == null) throw new Error('Missing members')
    await f.groups[1]?.leave()
    await together(...f.groups)
    for (const device of f.devices) await device.dispose()
    const storage = own.base
    const runtime = createRuntime()
    const registry = createDeviceGroupRegistry({ storage, runtime })
    const commits = createDeviceGroupCommits({
      device: { identity: own.identity, storage, runtime, protocols: {}, handlers: () => ({}) },
      registry,
      groupID: f.groupID,
      controlled: true,
    })
    const bundle = await createKeyPackageBundle({
      identity: target.identity,
      now: Date.now,
      controller: binding.binding,
      capabilityTokens: binding.capabilityTokens,
      controllerLog: f.log,
    })
    const proposal =
      builder === 'retained-proposal'
        ? await (await target.handle(f.groupID)).proposeSelfRemoval({ persist: () => {} })
        : undefined
    const peer = {
      catchUpCommits: async () => 'current' as const,
      releaseReenact: async () => {},
      commit: async ({ build }: GroupPeerCommitParams) => {
        const pending = await buildRequiredCommit(build)
        expect(pending.replay).toBe(false)
        expect(decodeCommitRecord(pending.journal).replay).toBe(false)
        const record = decodeCommitRecord(pending.journal)
        expect(pending.bodies.length).toBe((record.bodies?.length ?? 0) + 1)
        const { commit, tokens, bodies, kind, journal, replay } = pending
        await commits.journal.put({
          commit,
          tokens,
          bodies,
          kind,
          journal,
          replay,
          publishID: 'closure',
          expectedHead: null,
          epoch: 0,
        })
        throw new Error('parked closure')
      },
    }
    try {
      await expect(
        commits.commit(peer, {
          build: async ({ group }) => {
            if (builder === 'invite') {
              const { invite } = await createInvite({
                group,
                identity: own.identity,
                recipientDID: target.did,
              })
              return {
                kind: 'invite',
                replay: true,
                invite: new Uint8Array([1]),
                result: await commitInvite({
                  group,
                  identity: own.identity,
                  invite,
                  keyPackage: bundle.publicPackage,
                  now: Date.now,
                }),
              }
            }
            if (proposal == null) throw new Error('Missing proposal')
            await group.processMessage({ message: proposal.frame })
            const result = await commitSelfRemovals({ group, identity: own.identity })
            if (result == null) throw new Error('Missing retained removal')
            return { kind: 'ledger', replay: true, result }
          },
        }),
      ).rejects.toThrow('parked closure')
      await commits.journal.clear({ publishID: 'closure', outcome: 'lost' })
      const commit = vi.fn(async () => {
        throw new Error('isolated closure resent')
      })
      await commits.settle({ ...peer, commit })
      expect(commit).not.toHaveBeenCalled()
      expect((await own.read(f.groupID)).receipts).toEqual([])
    } finally {
      await registry.registry.dispose()
    }
  })
}

test('an ordinary lifecycle no-op settles a stored leave first', async () => {
  const f = await createControllerTeam()
  const own = f.members[0]
  if (own == null) throw new Error('Missing member')
  await f.devices[0]?.dispose()
  const storage = own.base
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const notices: Array<DeviceCommitNotice> = []
  const commits = createDeviceGroupCommits({
    device: {
      identity: own.identity,
      storage,
      runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (tx, notice) => {
          storage.onCommit(tx, () => notices.push(notice))
        },
      },
    },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async () => {},
    commit: async ({ build }: GroupPeerCommitParams) => {
      const pending = await buildRequiredCommit(build)
      const { commit, tokens, bodies, kind, journal, replay } = pending
      await commits.journal.put({
        commit,
        tokens,
        bodies,
        kind,
        journal,
        replay,
        publishID: 'stored-leave',
        expectedHead: null,
        epoch: 0,
      })
      throw new Error('parked')
    },
  }
  try {
    await expect(commits.leave(peer)).rejects.toThrow('parked')
    const commit = vi.fn(async () => {
      await commits.journal.clear({ publishID: 'stored-leave', outcome: 'lost' })
      return {}
    })
    await commits.publishLog({ ...peer, commit }, { log: f.log })
    expect(commit).toHaveBeenCalledOnce()
    expect(notices).toMatchObject([{ kind: 'leave', publishID: 'stored-leave', droppedTokens: [] }])
    expect(await commits.journal.get()).toBeNull()
    expect((await own.read(f.groupID)).receipts).toEqual([])
  } finally {
    await registry.registry.dispose()
  }
})

test('an installed leave stays successful after a closure replaces its visible effect', async () => {
  const f = await createControllerTeam()
  const [own, other] = f.members
  if (own == null || other == null) throw new Error('Missing members')
  for (const device of f.devices) await device.dispose()
  const storage = own.base
  const registry = createDeviceGroupRegistry({ storage, runtime: createRuntime() })
  const lost = vi.fn(async () => {})
  const commits = createDeviceGroupCommits({
    device: {
      identity: own.identity,
      storage,
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost: lost },
    },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  let published: Uint8Array | undefined
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async () => {},
    commit: async ({ build }: GroupPeerCommitParams) => {
      const pending = await buildRequiredCommit(build)
      const { commit, tokens, bodies, kind, journal, replay } = pending
      published = commit
      await commits.journal.put({
        commit,
        tokens,
        bodies,
        kind,
        journal,
        replay,
        publishID: 'installed-leave',
        expectedHead: null,
        epoch: 0,
      })
      await pending.onAccepted()
      throw new Error('after installation')
    },
  }
  try {
    await commits.leave(peer)
    if (published == null) throw new Error('Missing publication')
    let removalTokens: Array<string> = []
    const current = (await own.handle(f.groupID)).clone({
      resolveLedgerEntries: async () => removalTokens,
    })
    const remover = (await other.handle(f.groupID)).clone({
      resolveLedgerEntries: async () => current.ledgerTokens,
    })
    await remover.processMessage({ message: published })
    const removal = await removeLeavingLeaves({ group: remover, identity: other.identity })
    if (removal.result == null) throw new Error('Missing removal')
    removalTokens = removal.result.newGroup.ledgerTokens
    await current.processMessage({ message: removal.result.commitMessage })
    await registry.replaceRecovery({ groupID: f.groupID, handle: current })
    await commits.journal.clear({ publishID: 'installed-leave', outcome: 'lost' })
    await commits.settle()
    expect(lost).not.toHaveBeenCalled()
    expect((await own.read(f.groupID)).receipts).toEqual([])
  } finally {
    await registry.registry.dispose()
  }
})

test('a live leave rebuild that becomes impossible reports no abandoned internal entries or extra loss hook', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const [own, other] = f.members
  if (own == null || other == null) throw new Error('Missing members')
  for (const device of f.devices) await device.dispose()
  const storage = own.base
  const registry = createDeviceGroupRegistry({ storage, runtime: createRuntime() })
  const lost = vi.fn(async () => {})
  const commits = createDeviceGroupCommits({
    device: {
      identity: own.identity,
      storage,
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
      hooks: { commitLost: lost },
    },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async () => {},
    commit: async ({ build }: GroupPeerCommitParams) => {
      const pending = await buildRequiredCommit(build)
      const { commit, tokens, bodies, kind, journal, replay } = pending
      await commits.journal.put({
        commit,
        tokens,
        bodies,
        kind,
        journal,
        replay,
        publishID: 'rebuilding-leave',
        expectedHead: null,
        epoch: 0,
      })
      await commits.journal.clear({ publishID: 'rebuilding-leave', outcome: 'rebuilding' })
      const group = await own.handle(f.groupID)
      const proposal = await (await other.handle(f.groupID)).proposeSelfRemoval({
        persist: () => {},
      })
      await group.processMessage({ message: proposal.frame })
      const removed = await commitSelfRemovals({ group, identity: own.identity })
      if (removed == null) throw new Error('Missing competing removal')
      await registry.replaceRecovery({ groupID: f.groupID, handle: removed.newGroup })
      await build()
      return {}
    },
  }
  try {
    await expect(commits.leave(peer)).rejects.toMatchObject({
      name: 'CommitLostError',
      droppedTokens: [],
    })
    await commits.settle()
    expect(lost).not.toHaveBeenCalled()
    expect((await own.read(f.groupID)).receipts).toEqual([])
  } finally {
    await registry.registry.dispose()
  }
})
