import { createCrashingStorage } from '@kumiai/device-testing'
import {
  type CommitLedgerEntriesResult,
  commitLedgerEntries,
  HUB_ENTRY_TYPE,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { decodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, nextURL, teamURL, waitFor } from './fixtures/team.js'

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
