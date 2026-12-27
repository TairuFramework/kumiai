import { createCrashingStorage } from '@kumiai/device-testing'
import { HubClientErrors } from '@kumiai/hub-client'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import type { GroupPeerCommitParams } from '@kumiai/rpc'
import { PeerErrors } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { decodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import type { DeviceStorage } from '../src/storage.js'
import { buildRequiredCommit } from './fixtures/commit.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, together, waitFor } from './fixtures/team.js'

const operations = ['leave', 'removeLeaving'] as const

for (const operation of operations) {
  test(`${operation} survives a crash at every durable write`, async () => {
    const boundaries: Array<{ pending: boolean; installed: boolean }> = []
    for (let write = 1; ; write++) {
      const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
      const own = f.members[0]
      const target = operation === 'leave' ? own : f.members[1]
      if (own == null || target == null) throw new Error('Missing members')
      if (operation === 'removeLeaving') {
        await f.groups[1]?.leave()
        await together(...f.groups)
      }
      for (const device of f.devices) await device.dispose()
      const crash = createCrashingStorage(own.base)
      const storage = { ...crash.storage, resolveControllerChain: own.base.resolveControllerChain }
      let effects = 0
      const stateChanged = async (tx: MemoryScope) => {
        await (await own.base.device(tx)).hubs.setAddress({
          hubURL: 'installed-leave',
          address: operation,
        })
        own.base.onCommit(tx, () => {
          effects++
        })
      }
      const device = await own.open({ storage, hooks: { stateChanged } })
      const group = groupOf(device, f.groupID)
      await active(group)
      const epoch = (await group.snapshot()).epoch
      const count = f.hub.commits.length
      const publications: Array<HubPublishParams> = []
      f.hub.beforeCommit = async (params) => {
        publications.push(structuredClone(params))
      }
      const start = crash.writes()
      crash.crashAfter(write)
      let ended = false
      const action = group[operation]()
        .catch(() => {})
        .finally(() => {
          ended = true
        })
      await waitFor(() => expect(ended || crash.writes() - start >= write).toBe(true))
      const crashed = crash.writes() - start >= write
      await device.dispose().catch(() => {})
      await action
      const journal = (await own.ports(f.groupID)).commitJournal
      const pending = await journal.get()
      boundaries.push({
        pending: pending != null,
        installed: Number((await own.handle(f.groupID)).epoch) > epoch,
      })
      if (pending != null) {
        expect(pending.replay).toBe(false)
        expect(decodeCommitRecord(pending.journal)).toMatchObject({
          kind: operation === 'leave' ? 'ledger' : 'remove',
          lifecycle: true,
          replay: false,
          ...(operation === 'leave' ? { operation: 'leave' } : {}),
        })
      }
      const restarted = await own.open({ hooks: { stateChanged } })
      const restored = groupOf(restarted, f.groupID)
      await active(restored)
      await waitFor(async () => expect(await journal.get()).toBeNull())
      if ((await restored.snapshot()).epoch === epoch) await restored[operation]()
      const snapshot = await restored.snapshot()
      expect(snapshot.epoch).toBe(epoch + 1)
      expect(snapshot.leaving).toEqual(operation === 'leave' ? [own.did] : [])
      expect(snapshot.members.some(({ id }) => id === target.did)).toBe(operation === 'leave')
      expect(f.hub.commits).toHaveLength(count + 1)
      expect(effects).toBe(1)
      for (const publication of publications) {
        expect(publication.publishID).toBe(publications[0]?.publishID)
        expect(publication.payload).toEqual(publications[0]?.payload)
      }
      expect((await own.read(f.groupID)).receipts).toEqual([])
      expect(own.lost).toEqual([])
      await restarted.dispose()
      if (!crashed) break
      expect(write).toBeLessThan(20)
    }
    expect(boundaries.some(({ pending }) => pending)).toBe(true)
    expect(boundaries.some(({ installed }) => installed)).toBe(true)
  }, 120_000)

  for (const point of ['put', 'install', 'publish'] as const) {
    test(`${operation} resolves unknown ${point} from durable publication identity`, async () => {
      const f = await createControllerTeam()
      const own = f.members[0]
      if (own == null) throw new Error('Missing member')
      if (operation === 'removeLeaving') {
        await f.groups[1]?.leave()
        await together(...f.groups)
      }
      await f.devices[0]?.dispose()
      const base = own.base
      let armed = false
      let unknown = 0
      const storage: DeviceStorage<MemoryScope> = {
        ...base,
        withTransaction: async (scope, fn) => {
          const before = await own.read(f.groupID)
          const pending = await (await own.ports(f.groupID)).commitJournal.get()
          const result = await base.withTransaction(scope, fn)
          const after = await own.read(f.groupID)
          const next = await (await own.ports(f.groupID)).commitJournal.get()
          if (
            armed &&
            unknown === 0 &&
            ((point === 'put' && pending == null && next != null) ||
              (point === 'install' && after.installedPublishID !== before.installedPublishID))
          ) {
            unknown++
            throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
          }
          return result
        },
      }
      const device = await own.open({ storage })
      const group = groupOf(device, f.groupID)
      await active(group)
      const epoch = (await group.snapshot()).epoch
      const count = f.hub.commits.length
      if (point === 'publish') {
        f.hub.afterCommit = async (did) => {
          if (did === own.did) {
            unknown++
            throw HubClientErrors.create('HUB_REQUEST_INTERRUPTED')
          }
        }
        f.hub.beforeFetch = async (did) => {
          if (did === own.did && unknown > 0) throw HubClientErrors.create('HUB_UNREACHABLE')
        }
      }
      armed = true
      await group[operation]().catch(() => {})
      await device.dispose()
      f.hub.afterCommit = async () => {}
      f.hub.beforeFetch = async () => {}
      const restored = groupOf(
        await own.open({
          hooks:
            point === 'publish'
              ? {
                  admitCommit: async () => {
                    throw new Error('Accepted bytes were readmitted')
                  },
                }
              : {},
        }),
        f.groupID,
      )
      await active(restored)
      expect(unknown).toBeGreaterThan(0)
      expect((await restored.snapshot()).epoch).toBe(epoch + 1)
      expect(f.hub.commits).toHaveLength(count + 1)
      expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
      expect(own.lost).toEqual([])
    })
  }

  test(`${operation} admission rollback leaves no partial wish or extra loss notice`, async () => {
    const f = await createControllerTeam()
    const own = f.members[0]
    if (own == null) throw new Error('Missing member')
    if (operation === 'removeLeaving') {
      await f.groups[1]?.leave()
      await together(...f.groups)
    }
    await f.devices[0]?.dispose()
    const count = f.hub.commits.length
    const group = groupOf(
      await own.open({
        hooks: {
          admitCommit: async (tx) => {
            await (await own.base.device(tx)).hubs.setAddress({
              hubURL: 'rollback',
              address: operation,
            })
            throw new Error('admission rollback')
          },
        },
      }),
      f.groupID,
    )
    await active(group)
    const before = await group.snapshot()
    await expect(group[operation]()).rejects.toThrow('admission rollback')
    expect(await group.snapshot()).toEqual(before)
    expect(await (await own.base.device(own.base.base)).hubs.getAddress('rollback')).toBeNull()
    expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
    expect(f.hub.commits).toHaveLength(count)
    expect(own.lost).toEqual([])
  })
}

for (const operation of operations) {
  for (const boundary of [
    'inside hook',
    'after receipt deletion',
    'committed reply lost',
  ] as const) {
    test(`${operation} loss is transactional once at ${boundary}`, async () => {
      const f = await createControllerTeam()
      const own = f.members[0]
      if (own == null) throw new Error('Missing member')
      if (operation === 'removeLeaving') {
        await f.groups[1]?.leave()
        await together(...f.groups)
      }
      await f.devices[0]?.dispose()
      const base = own.base
      let armed = false
      const storage: DeviceStorage<MemoryScope> = {
        ...base,
        device: async (tx) => {
          const ports = await base.device(tx)
          return {
            ...ports,
            groups: {
              ...ports.groups,
              replace: async (record) => {
                const changed = await ports.groups.replace(record)
                if (
                  armed &&
                  boundary === 'after receipt deletion' &&
                  record.receipts.length === 0
                ) {
                  armed = false
                  throw new Error('receipt rollback')
                }
                return changed
              },
            },
          }
        },
        withTransaction: async (scope, fn) => {
          const result = await base.withTransaction(scope, fn)
          if (
            armed &&
            boundary === 'committed reply lost' &&
            (await own.read(f.groupID)).receipts.length === 0
          ) {
            armed = false
            throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
          }
          return result
        },
      }
      const registry = createDeviceGroupRegistry({ storage, runtime: createRuntime() })
      const notices: Array<DeviceCommitNotice> = []
      const commits = createDeviceGroupCommits({
        device: {
          identity: own.identity,
          storage,
          runtime: createRuntime(),
          protocols: {},
          handlers: () => ({}),
          hooks: {
            commitLost: async (tx, notice) => {
              await (await base.device(tx)).hubs.setAddress({
                hubURL: 'loss-effect',
                address: notice.publishID,
              })
              base.onCommit(tx, () => notices.push(notice))
              if (armed && boundary === 'inside hook') {
                armed = false
                throw new Error('hook rollback')
              }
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
            publishID: 'lost-request',
            expectedHead: null,
            epoch: 0,
          })
          throw new Error('parked')
        },
      }
      try {
        await expect(commits[operation](peer)).rejects.toThrow('parked')
        await commits.journal.clear({ publishID: 'lost-request', outcome: 'lost' })
        armed = true
        await expect(commits.settle()).rejects.toThrow()
        expect(notices).toHaveLength(boundary === 'committed reply lost' ? 1 : 0)
        expect((await own.read(f.groupID)).receipts).toHaveLength(
          boundary === 'committed reply lost' ? 0 : 1,
        )
        await commits.settle()
        await commits.settle()
        expect(notices).toMatchObject([
          {
            publishID: 'lost-request',
            kind: operation === 'leave' ? 'leave' : 'remove',
            droppedTokens: [],
          },
        ])
        expect(notices).toHaveLength(1)
        expect(await (await base.device(base.base)).hubs.getAddress('loss-effect')).toBe(
          'lost-request',
        )
        expect((await own.read(f.groupID)).receipts).toEqual([])
      } finally {
        await registry.registry.dispose()
      }
    })
  }
}

for (const operation of operations) {
  for (const boundary of ['before journal clear', 'committed refusal reply lost'] as const) {
    test(`${operation} restart refusal survives ${boundary} without publication`, async () => {
      const f = await createControllerTeam()
      const own = f.members[0]
      if (own == null) throw new Error('Missing member')
      if (operation === 'removeLeaving') {
        await f.groups[1]?.leave()
        await together(...f.groups)
      }
      await f.devices[0]?.dispose()
      f.hub.beforeCommit = async () => {
        throw HubClientErrors.create('HUB_UNREACHABLE')
      }
      let admissions = 0
      const device = await own.open({
        hooks: {
          admitCommit: async () => {
            if (++admissions > 1) throw HubClientErrors.create('HUB_UNREACHABLE')
          },
        },
      })
      const group = groupOf(device, f.groupID)
      await active(group)
      await group[operation]().catch(() => {})
      const pending = await (await own.ports(f.groupID)).commitJournal.get()
      if (pending == null) throw new Error('Missing stored attempt')
      await device.dispose()
      f.hub.beforeCommit = async () => {}
      const count = f.hub.commits.length
      const base = own.base
      let failed = false
      const storage: DeviceStorage<MemoryScope> = {
        ...base,
        group: async (scope, groupID) => {
          const ports = await base.group(scope, groupID)
          return {
            ...ports,
            commitJournal: {
              ...ports.commitJournal,
              clear: async (input) => {
                if (!failed && boundary === 'before journal clear' && input.outcome === 'refused') {
                  failed = true
                  throw HubClientErrors.create('HUB_UNREACHABLE')
                }
                await ports.commitJournal.clear(input)
              },
            },
          }
        },
        withTransaction: async (scope, fn) => {
          const before = await (await own.ports(f.groupID)).commitJournal.listRefused()
          const result = await base.withTransaction(scope, fn)
          const after = await (await own.ports(f.groupID)).commitJournal.listRefused()
          if (
            !failed &&
            boundary === 'committed refusal reply lost' &&
            after.length > before.length
          ) {
            failed = true
            throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
          }
          return result
        },
      }
      const refusing = await own.open({
        storage,
        hooks: {
          admitCommit: async () => {
            throw new Error('consent changed')
          },
        },
      })
      await waitFor(() => expect(failed).toBe(true))
      await refusing.dispose()
      const restarted = await own.open({
        hooks: {
          admitCommit: async () => {
            throw new Error('consent changed')
          },
        },
      })
      const restored = groupOf(restarted, f.groupID)
      await active(restored)
      await waitFor(() => expect(own.lost).toHaveLength(1))
      expect(own.lost[0]).toMatchObject({
        publishID: pending.publishID,
        kind: operation === 'leave' ? 'leave' : 'remove',
        droppedTokens: [],
      })
      expect(f.hub.commits).toHaveLength(count)
      expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
      expect((await own.read(f.groupID)).receipts).toEqual([])
    })
  }
}
