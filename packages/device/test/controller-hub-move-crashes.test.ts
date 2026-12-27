import { createCrashingStorage } from '@kumiai/device-testing'
import {
  type CommitLedgerEntriesResult,
  commitLedgerEntries,
  HUB_ENTRY_TYPE,
  removeMember,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { decodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, nextURL, teamURL, together, waitFor } from './fixtures/team.js'

for (const cause of ['own', 'remote', 'recovery', 'bootstrap'] as const) {
  test(`${cause} controller move survives a crash after every durable write`, async () => {
    const boundaries: Array<number> = []
    for (let write = 1; ; write++) {
      const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
      const own = f.members[0]
      const initialDevice = f.devices[0]
      const helper = f.groups[1]
      const signer = f.members[1]
      if (own == null || initialDevice == null || helper == null || signer == null)
        throw new Error('Missing manager')
      await initialDevice.dispose()
      const crash = createCrashingStorage(own.base)
      const storage = { ...crash.storage, resolveControllerChain: own.base.resolveControllerChain }
      let install: (() => Promise<unknown>) | undefined
      if (cause === 'recovery' || cause === 'bootstrap') {
        const receiver = (await own.handle(f.groupID)).clone({
          resolveLedgerEntries: async () => [app, token],
        })
        const token = await signer.sign(f.groupID, {
          type: HUB_ENTRY_TYPE,
          subject: f.groupID,
          value: { hubURL: nextURL, hubStoreID: f.next.storeID, serverDID: f.next.serverDID },
        })
        const app = await signer.sign(f.groupID, {
          type: 'app.value',
          subject: signer.did,
          value: 'retained',
        })
        let built: CommitLedgerEntriesResult | undefined
        await helper.commit({
          build: async ({ group }) => {
            built = await commitLedgerEntries({
              group,
              identity: signer.identity,
              tokens: [app, token],
            })
            return { kind: 'ledger', result: built }
          },
        })
        if (built == null) throw new Error('Missing commit')
        await receiver.processMessage({
          message: built.commitMessage,
          resolveCarriedTokens: async () => built?.carriedTokens ?? [],
        })
        const registry = createDeviceGroupRegistry({ storage, runtime: createRuntime() })
        if (cause === 'bootstrap') {
          const partial = await restoreGroupState({
            serialized: {
              ...serializeGroupState(receiver),
              ledgerEntries: JSON.stringify((await own.handle(f.groupID)).ledgerTokens),
            },
            resolveControllerChain: own.base.resolveControllerChain?.(own.base.base),
          })
          await registry.replaceRecovery({ groupID: f.groupID, handle: partial })
          install = () =>
            registry.access(f.groupID).mutate(async (working, persist) => {
              await working.bootstrapLedger({ tokens: await receiver.getLedger(), persist })
            })
        } else install = () => registry.replaceRecovery({ groupID: f.groupID, handle: receiver })
        crash.crashAfter(write)
        await install().catch(() => {})
        await registry.registry.dispose().catch(() => {})
      } else {
        const device = await own.open({ storage })
        const group = groupOf(device, f.groupID)
        await active(group)
        const start = crash.writes()
        crash.crashAfter(write)
        let ended = false
        const moving = (cause === 'own' ? group : helper)
          .setHub({ hub: nextURL })
          .catch(() => {})
          .finally(() => {
            ended = true
          })
        await waitFor(() =>
          expect(
            (cause === 'own' ? ended : group.hubURL === nextURL && group.health().move == null) ||
              crash.writes() - start >= write,
          ).toBe(true),
        )
        await device.dispose().catch(() => {})
        await moving
      }
      const crashed = await crash.storage.device(crash.storage.base).then(
        () => false,
        () => true,
      )
      boundaries.push(write)
      const pending = await (await own.ports(f.groupID)).commitJournal.get()
      if (pending != null) {
        expect(pending.replay).toBe(false)
        expect(decodeCommitRecord(pending.journal).lifecycle).not.toBe(true)
      }
      const row = await own.read(f.groupID)
      expect([teamURL, nextURL]).toContain(row.source?.hubURL)
      if (row.hubChange != null) expect(row.hubChange.hubURL).toBe(nextURL)
      f.next.onReceive = (did) => {
        if (did === own.did) expect(f.hub.receiving.get(did) ?? 0).toBe(0)
      }
      const restarted = await own.open()
      const restored = groupOf(restarted, f.groupID)
      await active(restored)
      if (cause === 'own' && restored.hubURL === teamURL) await restored.setHub({ hub: nextURL })
      await waitFor(() => {
        expect(restored.hubURL).toBe(nextURL)
        expect(restored.health().move).toBeNull()
      })
      await active(restored)
      expect(f.hub.receiving.get(own.did) ?? 0).toBe(0)
      expect(f.next.receiving.get(own.did)).toBe(1)
      const current = await own.read(f.groupID)
      expect(current.source).toEqual({
        hubURL: nextURL,
        hubStoreID: f.next.storeID,
        logSource: `hub:${f.next.storeID}`,
      })
      expect(current.receipts).toEqual([])
      expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
      await restored.protocol('app').dispatch('note')
      await restarted.dispose()
      for (const device of f.devices) await device.dispose()
      if (!crashed) {
        expect(boundaries.length).toBeGreaterThan(cause === 'own' || cause === 'remote' ? 3 : 1)
        break
      }
    }
  }, 120_000)
}

for (const operation of ['leave', 'left'] as const) {
  for (const installation of ['recovery', 'bootstrap'] as const) {
    test(`${installation} keeps a combined hub and ${operation} commit through every installation write`, async () => {
      for (let write = 1; ; write++) {
        const f = await createControllerTeam({
          kinds: ['membership', 'membership', 'management'],
          managers: true,
        })
        const [own, signer, target] = f.members
        const helper = f.groups[1]
        if (own == null || signer == null || target == null || helper == null)
          throw new Error('Missing members')
        if (operation === 'left') {
          await f.groups[2]?.leave()
          await together(...f.groups)
        }
        await f.devices[0]?.dispose()
        const prior = await own.handle(f.groupID)
        const tokens = [
          await signer.sign(f.groupID, {
            type: HUB_ENTRY_TYPE,
            subject: f.groupID,
            value: { hubURL: nextURL, hubStoreID: f.next.storeID, serverDID: f.next.serverDID },
          }),
        ]
        if (operation === 'leave')
          tokens.push(
            await signer.sign(f.groupID, {
              type: 'kumiai.device',
              subject: signer.did,
              value: { op: 'leave' },
            }),
          )
        let built: CommitLedgerEntriesResult | undefined
        await helper.commit({
          build: async ({ group }) => {
            if (operation === 'leave')
              built = await commitLedgerEntries({ group, identity: signer.identity, tokens })
            else {
              const leafIndex = group.findMemberLeafIndex(target.did)
              if (leafIndex == null) throw new Error('Missing target')
              built = await removeMember({
                group,
                identity: signer.identity,
                leafIndex,
                ledgerEntries: tokens,
              })
            }
            return { kind: 'ledger', replay: true, result: built }
          },
        })
        if (built == null) throw new Error('Missing commit')
        const candidate = prior.clone({
          resolveLedgerEntries: async () => built?.newGroup.ledgerTokens ?? [],
        })
        await candidate.processMessage({
          message: built.commitMessage,
          resolveCarriedTokens: async () => built?.carriedTokens ?? [],
        })
        const crash = createCrashingStorage(own.base)
        const storage = {
          ...crash.storage,
          resolveControllerChain: own.base.resolveControllerChain,
        }
        const registry = createDeviceGroupRegistry({ storage, runtime: createRuntime() })
        if (installation === 'bootstrap') {
          const partial = await restoreGroupState({
            serialized: {
              ...serializeGroupState(candidate),
              ledgerEntries: JSON.stringify(prior.ledgerTokens),
            },
            resolveControllerChain: storage.resolveControllerChain?.(storage.base),
          })
          await registry.replaceRecovery({ groupID: f.groupID, handle: partial })
        }
        const start = crash.writes()
        crash.crashAfter(write)
        await (installation === 'recovery'
          ? registry.replaceRecovery({ groupID: f.groupID, handle: candidate })
          : registry
              .access(f.groupID)
              .mutate(async (handle, persist) =>
                handle.bootstrapLedger({ tokens: built?.newGroup.ledgerTokens ?? [], persist }),
              )
        ).catch(() => {})
        const crashed = crash.writes() - start >= write
        await registry.registry.dispose().catch(() => {})
        const restarted = await own.open()
        const restored = groupOf(restarted, f.groupID)
        await waitFor(() => {
          expect(restored.hubURL).toBe(nextURL)
          expect(restored.health().move).toBeNull()
        })
        await active(restored)
        const snapshot = await restored.snapshot()
        expect(snapshot.leaving).toEqual(operation === 'leave' ? [signer.did] : [])
        expect([...snapshot.registry.leaves.values()].some(({ closed }) => closed)).toBe(
          operation === 'left',
        )
        expect(await (await own.ports(f.groupID)).recoveryJournal.getIntent()).toBeNull()
        await restarted.dispose()
        for (const device of f.devices) await device.dispose()
        if (!crashed) break
        expect(write).toBeLessThan(12)
      }
    }, 120_000)
  }
}
