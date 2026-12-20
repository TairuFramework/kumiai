import { signLedgerEntry } from '@kumiai/mls'
import { buildLedgerCommit } from '@kumiai/mls-rpc'
import { encodeOwedIntent } from '@kumiai/rpc'
import { afterEach, describe, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { activationScenario } from './fixtures/activation-peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

for (const timing of ['before', 'landed'] as const) {
  describe(`owed intent clearance ${timing}`, () => {
    test.each(['ordinary', 'registry'] as const)(
      'owed entries survive uncertain clearance until the ledger holds them (%s)',
      async (variant) => {
        let active = false
        let hits = 0
        const f = await activationScenario({ variant, cleanup })
        await f.creator.peer.resync()
        const bob = await f.invite({
          member: f.creator,
          permission: 'admin',
          hooks: {
            params: (params) => {
              const journal = params.recoveryJournal
              return {
                ...params,
                recoveryJournal: {
                  ...journal,
                  clearIntent: async () => {
                    if (!active) return journal.clearIntent()
                    hits++
                    if (timing === 'landed') await journal.clearIntent()
                    throw new Error('Owed intent clearance uncertain')
                  },
                },
              }
            },
          },
        })
        await bob.peer.resync()
        const token = await signLedgerEntry({
          identity: bob.identity,
          entry: {
            type: 'activation.owed',
            groupID: 'activation-scenario',
            subject: bob.identity.id,
            value: 'must survive uncertain clearance',
          },
        })
        await bob.close()
        const originalIntent = encodeOwedIntent({ owed: [token], awaitingBootstrap: null })
        await bob.recoveryJournal.putIntent(originalIntent)
        active = true
        await bob.restart({ resync: false })
        const first = await bob.peer.replay()
        expect((await bob.peer.replay()).reenact).toBeUndefined()
        await bob.close()
        const intentAfterCrash = await bob.recoveryJournal.getIntent()
        expect(intentAfterCrash).toEqual(originalIntent)
        expect(hits).toBe(0)
        active = false
        await bob.restart({ resync: false })
        const restarted = await bob.peer.replay()
        expect([...(first.reenact ?? []), ...(restarted.reenact ?? [])]).toContain(token)
        expect(first.reenact).toEqual([token])
        expect(restarted.reenact).toEqual([token])
        active = true
        await expect(
          bob.peer.commit({
            build: buildLedgerCommit({
              identity: bob.identity,
              access: bob.access,
              tokens: [token],
              options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
            }),
          }),
        ).rejects.toThrow('Owed intent clearance uncertain')
        expect(hits).toBeGreaterThan(0)
        expect(await bob.access.read((handle) => handle.getLedger())).toContain(token)
        active = false
        await bob.restart({ resync: false })
        expect((await bob.peer.replay()).reenact).toBeUndefined()
        expect(await bob.recoveryJournal.getIntent()).toBeNull()
      },
    )
  })
}
