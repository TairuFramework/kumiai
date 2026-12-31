import {
  commitInvite,
  commitLedgerEntries,
  createInvite,
  createKeyPackageBundle,
  HUB_ENTRY_TYPE,
  restoreGroupState,
} from '@kumiai/mls'
import type { GroupPeerCommitParams, PendingCommit } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { decodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { buildRequiredCommit } from './fixtures/commit.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { nextURL } from './fixtures/team.js'

for (const method of ['ledger', 'custom', 'custom-true', 'remove', 'invite'] as const) {
  for (const path of ['live', 'restart', 'recovery', 'already-held'] as const) {
    test(`${method} controller hub commit is never sent again after ${path}`, async () => {
      const f = await createControllerTeam({ kinds: ['membership'], managers: true })
      const own = f.members[0]
      if (own == null) throw new Error('Missing manager')
      for (const device of f.devices) await device.dispose()
      const storage = own.base
      const runtime = createRuntime()
      const registry = createDeviceGroupRegistry({ storage, runtime })
      const notices: Array<DeviceCommitNotice> = []
      const admitCommit = vi.fn(async (_ledgerTokens: Array<string>) => {})
      const open = () =>
        createDeviceGroupCommits({
          device: {
            identity: own.identity,
            storage,
            runtime,
            protocols: {},
            handlers: () => ({}),
            hooks: {
              admitCommit: (_tx, { ledgerTokens }) => admitCommit(ledgerTokens),
              commitLost: async (tx, notice) => {
                storage.onCommit(tx, () => notices.push(notice))
              },
            },
          },
          registry,
          groupID: f.groupID,
          controlled: true,
        })
      const hub = await own.sign(f.groupID, {
        type: HUB_ENTRY_TYPE,
        subject: f.groupID,
        value: { hubURL: nextURL, hubStoreID: f.next.storeID, serverDID: f.next.serverDID },
      })
      const app = await own.sign(f.groupID, {
        type: 'app.value',
        subject: own.did,
        value: 'lost with move',
      })
      const tokens = [app, hub]
      const commits = open()
      let pending: PendingCommit | undefined
      const peer = {
        releaseReenact: vi.fn(async () => {}),
        catchUpCommits: async () => 'current' as const,
        commit: vi.fn(async ({ build }: GroupPeerCommitParams) => {
          pending = await buildRequiredCommit(build)
          expect(pending.replay).toBe(false)
          const record = decodeCommitRecord(pending.journal)
          expect(record.replay).toBe(false)
          expect(record.lifecycle).not.toBe(true)
          expect(record.bodies).toEqual(tokens)
          const { commit, tokens: carriedTokens, bodies, kind, journal, replay } = pending
          await commits.journal.put({
            commit,
            tokens: carriedTokens,
            bodies,
            kind,
            journal,
            replay,
            publishID: 'losing',
            expectedHead: null,
            epoch: 0,
          })
          if (path !== 'live' && path !== 'already-held') throw new Error('process interrupted')
          await commits.journal.clear({ publishID: 'losing', outcome: 'lost' })
          if (path === 'already-held')
            await registry.replaceRecovery({
              groupID: f.groupID,
              handle: await restoreGroupState({
                serialized: record.candidate,
                resolveControllerChain: storage.resolveControllerChain?.(storage.base),
              }),
            })
          return pending.kind === 'ledger'
            ? { lost: { kind: 'ledger' as const, tokens: [], journal: pending.journal } }
            : { lost: { kind: pending.kind, journal: pending.journal } }
        }),
      }
      const recipient = await f.addMember()
      const binding = await f.bindingFor({ member: recipient, kind: 'controller' })
      const bundle = await createKeyPackageBundle({
        identity: recipient.identity,
        now: Date.now,
        controller: binding.binding,
        capabilityTokens: binding.capabilityTokens,
        controllerLog: f.log,
      })
      const input = {
        build: vi.fn(
          async ({ group }: Parameters<Parameters<typeof commits.commit>[1]['build']>[0]) => {
            if (method === 'invite') {
              const { invite } = await createInvite({
                group,
                identity: own.identity,
                recipientDID: recipient.did,
              })
              return {
                kind: 'invite' as const,
                replay: true,
                invite: new Uint8Array([1]),
                result: await commitInvite({
                  group,
                  identity: own.identity,
                  invite: { ...invite, ledgerEntries: [...invite.ledgerEntries, ...tokens] },
                  keyPackage: bundle.publicPackage,
                  now: Date.now,
                }),
              }
            }
            return {
              kind: method === 'remove' ? ('remove' as const) : ('ledger' as const),
              ...(method === 'custom-true' || method === 'remove' ? { replay: true } : {}),
              result: await commitLedgerEntries({ group, identity: own.identity, tokens }),
            }
          },
        ),
      }
      if (path === 'live' || path === 'already-held') {
        const call =
          method === 'ledger' ? commits.commitLedger(peer, { tokens }) : commits.commit(peer, input)
        if (path === 'already-held') await call
        else
          await expect(call).rejects.toMatchObject({
            name: 'CommitLostError',
            droppedTokens: tokens,
          })
      } else {
        await expect(
          method === 'ledger'
            ? commits.commitLedger(peer, { tokens })
            : commits.commit(peer, input),
        ).rejects.toThrow('process interrupted')
        const restarted = open()
        const settlePeer = {
          ...peer,
          commit: vi.fn(async () => {
            throw new Error('lost entries were sent again')
          }),
          replay: async () => {
            await restarted.journal.clear({ publishID: 'losing', outcome: 'lost' })
            return {}
          },
          recover: async () => {
            await restarted.journal.clear({ publishID: 'losing', outcome: 'recovered' })
            return { advanced: true, reenact: [] }
          },
        }
        if (path === 'restart') await restarted.replay(settlePeer)
        else await restarted.recover(settlePeer, () => true)
        expect(settlePeer.commit).not.toHaveBeenCalled()
      }
      if (method !== 'ledger') expect(input.build).toHaveBeenCalledOnce()
      expect(admitCommit).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(tokens))
      expect(peer.commit).toHaveBeenCalledOnce()
      expect(notices).toMatchObject(
        path === 'restart' || path === 'recovery'
          ? [{ publishID: 'losing', droppedTokens: tokens }]
          : [],
      )
      expect((await own.read(f.groupID)).receipts).toEqual([])
      if (path !== 'already-held') expect((await registry.snapshot(f.groupID)).hub).toBeNull()
      await registry.registry.dispose()
    })
  }
}

for (const rebuild of ['null', 'throw'] as const) {
  test(`a ${rebuild} rebuild drops the earlier hub entry of the same call`, async () => {
    const f = await createControllerTeam({ kinds: ['membership'], managers: true })
    const own = f.members[0]
    if (own == null) throw new Error('Missing manager')
    for (const device of f.devices) await device.dispose()
    const storage = own.base
    const runtime = createRuntime()
    const registry = createDeviceGroupRegistry({ storage, runtime })
    const lost = vi.fn(async () => {})
    const commits = createDeviceGroupCommits({
      device: {
        identity: own.identity,
        storage,
        runtime,
        protocols: {},
        handlers: () => ({}),
        hooks: { commitLost: lost },
      },
      registry,
      groupID: f.groupID,
      controlled: true,
    })
    const token = await own.sign(f.groupID, {
      type: HUB_ENTRY_TYPE,
      subject: f.groupID,
      value: { hubURL: nextURL, hubStoreID: f.next.storeID, serverDID: f.next.serverDID },
    })
    let first = true
    const peer = {
      catchUpCommits: async () => 'current' as const,
      releaseReenact: async () => {},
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
          publishID: 'losing',
          expectedHead: null,
          epoch: 0,
        })
        await commits.journal.clear({ publishID: 'losing', outcome: 'rebuilding' })
        expect(await build()).toBeNull()
        return {}
      },
    }
    const call = commits.commit(peer, {
      build: async ({ group }) => {
        if (!first) {
          if (rebuild === 'throw') throw new Error('builder refused')
          return null
        }
        first = false
        return {
          kind: 'ledger',
          result: await commitLedgerEntries({ group, identity: own.identity, tokens: [token] }),
        }
      },
    })
    if (rebuild === 'throw')
      await expect(call).rejects.toMatchObject({ name: 'CommitLostError', droppedTokens: [token] })
    else await call
    await commits.settle()
    expect(lost).not.toHaveBeenCalled()
    expect((await registry.snapshot(f.groupID)).hub).toBeNull()
    expect((await own.read(f.groupID)).receipts).toEqual([])
    await registry.registry.dispose()
  })
}

test.each([true, false])(
  'a hub entry handed back by a recovery is reported and not sent again: manager=%s',
  async (manager) => {
    const f = await createControllerTeam({
      kinds: ['membership', manager ? 'membership' : 'management'],
      managers: true,
    })
    const [signer, own] = f.members
    if (signer == null || own == null) throw new Error('Missing member')
    for (const device of f.devices) await device.dispose()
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
    const token = await signer.sign(f.groupID, {
      type: HUB_ENTRY_TYPE,
      subject: f.groupID,
      value: { hubURL: nextURL, hubStoreID: f.next.storeID, serverDID: f.next.serverDID },
    })
    const releaseReenact = vi.fn(async () => {})
    const commit = vi.fn(async () => {
      throw new Error('the hub entry was sent again')
    })
    await commits.recover(
      {
        releaseReenact,
        commit,
        catchUpCommits: async () => 'current' as const,
        recover: async () => ({ advanced: true, reenact: [token] }),
      },
      () => true,
    )
    await commits.settle()
    expect(commit).not.toHaveBeenCalled()
    expect(notices).toMatchObject([{ droppedTokens: [token] }])
    expect(releaseReenact).toHaveBeenCalledWith([token])
    expect((await own.read(f.groupID)).receipts).toEqual([])
    await registry.registry.dispose()
  },
)
