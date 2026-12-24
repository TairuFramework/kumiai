import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { randomIdentity } from '@kokuin/token'
import { type HubProtocol, isVerifiableHubProcedure } from '@kumiai/hub-protocol'
import { buildRemoveCommit } from '@kumiai/mls-rpc'
import { afterEach, expect, test } from 'vitest'

import { encodeJournal } from './app-lane-e2e.js'
import { activationScenario, withholdLiveCommitTraffic } from './fixtures/activation-peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const outages: Array<[string, () => Promise<Response>]> = [
  ['HTTP 502', async () => new Response('Bad gateway', { status: 502 })],
  ['HTTP 403', async () => new Response('Forbidden', { status: 403 })],
  ['HTTP 429', async () => new Response('Slow down', { status: 429 })],
  ['no reply', () => new Promise(() => {})],
]

test.each(outages)(
  'a verifying peer resumes publishing without reconnecting after %s during a commit replay',
  async (_, respond) => {
    const client = new Client<HubProtocol>({
      transport: new ClientTransport<HubProtocol>({ url: 'http://hub.test', fetch: respond }),
      identity: randomIdentity(),
      serverID: randomIdentity().id,
      verifyReply: isVerifiableHubProcedure,
      requestTimeoutMs: 200,
    })
    cleanup.push(() => client.dispose())
    let mode: 'healthy' | 'lost' | 'outage' = 'healthy'
    let failures = 0
    const f = await activationScenario({
      variant: 'ordinary',
      cleanup,
      approveController: true,
      creatorHooks: {
        hub: (adapter) => {
          const hub = withholdLiveCommitTraffic(adapter)
          return {
            ...hub,
            publish: async (request) => {
              if (request.transition == null || mode === 'healthy') return hub.publish(request)
              if (mode === 'lost') throw new Error('Publish reply lost')
              failures++
              mode = 'healthy'
              await client.request('hub/v1/publish', {
                param: { topicID: request.topicID, payload: 'AA==' },
              })
              throw new Error('The outage did not fail the request')
            },
          }
        },
      },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    await bob.close()
    const parentEpoch = f.creator.crypto.epoch()
    mode = 'lost'
    await expect(
      f.creator.peer.commit({
        build: buildRemoveCommit({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
          prepare: async () => ({
            ledgerEntries: [],
            options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
          }),
        }),
      }),
    ).rejects.toThrow('Publish reply lost')
    expect(await f.creator.journal.get()).not.toBeNull()

    mode = 'outage'
    await f.creator.restart({ resync: false })
    await expect.poll(() => failures, { timeout: 30_000 }).toBe(1)
    await expect.poll(() => f.creator.journal.get(), { timeout: 30_000, interval: 100 }).toBeNull()
    expect(f.creator.crypto.epoch()).toBe(parentEpoch + 1)
    expect(f.creator.notices).toEqual([])
  },
  90_000,
)
