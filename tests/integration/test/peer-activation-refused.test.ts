import { StaleEpochError } from '@kumiai/hub-protocol'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { signLedgerEntry } from '@kumiai/mls'
import { buildLedgerCommit } from '@kumiai/mls-rpc'
import { afterEach, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test('a failed late refused installation preserves the overtaken loss before replay can classify it', async () => {
  let mode: 'online' | 'store' | 'refresh' = 'online'
  let refuse = false
  let failInstall = false
  const failure = new Error('Late installation interrupted')
  const publications: Array<HubPublishParams> = []
  const f = await activationScenario({
    variant: 'registry',
    cleanup,
    creatorHooks: {
      hub: (adapter) => {
        const hub = withholdLiveCommitTraffic(adapter)
        return {
          ...hub,
          publish: async (request) => {
            if (request.publishID != null && mode === 'store') {
              publications.push(request)
              throw new Error('Publication interrupted')
            }
            if (request.publishID != null && mode === 'refresh')
              throw new StaleEpochError('Replay needs another proof')
            return hub.publish(request)
          },
        }
      },
      params: (params) => ({
        ...params,
        journal: { ...params.journal, readmit: async () => (refuse ? 'refused' : 'admitted') },
        adoptJournalled: async (bytes) => {
          if (failInstall) throw failure
          await params.adoptJournalled(bytes)
        },
      }),
    },
  })
  await f.creator.peer.resync()
  const groupID = await f.creator.access.read((group) => group.groupID)
  const token = (value: string) =>
    signLedgerEntry({
      identity: f.creator.identity,
      entry: { type: 'app.value', groupID, subject: f.creator.identity.id, value },
    })
  const commit = async (value: string) => {
    const body = await token(value)
    await expect(
      f.creator.peer.commit({
        build: buildLedgerCommit({
          identity: f.creator.identity,
          access: f.creator.access,
          tokens: [body],
          options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
        }),
      }),
    ).rejects.toThrow('Publication interrupted')
    return body
  }
  mode = 'store'
  await commit('refused')
  const refused = await f.creator.journal.get()
  if (refused == null) throw new Error('Missing refused attempt')
  refuse = true
  expect((await f.creator.peer.replay()).lost).toMatchObject({ refused: true })
  refuse = false
  const body = await commit('overtaken')
  const overtaken = await f.creator.journal.get()
  const original = publications[0]
  if (overtaken == null || original == null) throw new Error('Missing publication')
  await f.creator.connection.adapter.publish(original)
  mode = 'refresh'
  failInstall = true
  await expect(f.creator.peer.replay()).rejects.toBe(failure)
  expect(await f.creator.journal.get()).toMatchObject({
    publishID: refused.publishID,
    refused: true,
  })
  failInstall = false
  mode = 'online'
  expect((await f.creator.peer.replay()).lost).toEqual({
    kind: 'ledger',
    tokens: [body],
    journal: overtaken.journal,
  })
}, 90_000)
