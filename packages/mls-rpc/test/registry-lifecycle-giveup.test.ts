import { encodeEventFrame } from '@kumiai/broadcast'
import { type AppDrainNotice, encodeAppAAD, protocolTopic } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import type * as MuxModule from '../../rpc/lib/hub-mux.js'
import { registryRetainedIngress } from '../src/opened-delivery.js'
import { registryRetirement } from '../src/registry/retirement.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createGatedRegistryFixture, registryFixtureObserveCodec } from './fixtures/registry.js'
import { startLeaseRotationPeer } from './fixtures/registry-lease-rotation.js'

const muxes = vi.hoisted(() => [] as Array<MuxModule.HubMux>)
vi.mock('../../rpc/lib/hub-mux.js', async (original) => {
  const module = await original<typeof MuxModule>()
  return {
    ...module,
    createHubMux: (params: MuxModule.HubMuxParams) => {
      const mux = module.createHubMux(params)
      muxes.push(mux)
      return mux
    },
  }
})

for (const mode of ['real-mls', 'double'] as const) {
  for (const cause of ['replace', 'delete'] as const) {
    describe(`lifecycle give-up (${mode}, ${cause})`, () => {
      async function setup(
        options: { attached?: boolean; unobligated?: boolean; withoutContext?: boolean } = {},
      ) {
        const groupID = crypto.randomUUID()
        let fixture = await createGatedRegistryFixture({
          mode,
          groupID,
          setup: 'empty',
          openedDeliveryContext: options.withoutContext ? null : createAsyncLocalOwnershipContext(),
        })
        const history = await fixture.welcomeHistory('ordinary')
        const key = await fixture.registry.seed(history.exact, {
          packageUse: history.packageUses.exact,
        })
        const access = await fixture.registry.access(groupID)
        const peer =
          options.attached === false
            ? undefined
            : await startLeaseRotationPeer({
                mode,
                fixture,
                key,
                outbox: fixture.device.groups.ports(key).outbox,
                unobligated: options.unobligated,
                withoutPending: options.withoutContext,
              })
        await peer?.owner.ready
        const mutate = () =>
          cause === 'delete'
            ? fixture.registry.delete(key)
            : fixture.registry.seed(history.newer, {
                replace: true,
                packageUse: history.packageUses.newer,
              })
        const notices = () => fixture.device.groups.listAppDrainNotices(groupID)
        async function assertNotice() {
          const lifetime = await fixture.device.groups.load(groupID)
          const rows = await notices()
          expect(rows).toHaveLength(1)
          expect(rows[0]).toEqual({
            id: expect.any(String),
            exemption: {
              id: rows[0]?.id,
              key,
              transition: lifetime?.mutationID,
              scope: { kind: 'source', key },
              cause,
              at: expect.any(Number),
            },
          })
          const stored = await fixture.inspectRows()
          expect(stored['app-drain-exemption']?.size ?? 0).toBe(0)
          expect(
            [...(stored['app-drain-notice']?.keys() ?? [])].map((key) => JSON.parse(key)[1]),
          ).toEqual([null])
          return rows
        }
        return {
          key,
          access,
          peer,
          mutate,
          notices,
          readmit: () =>
            fixture.registry.seed(history.newer, { packageUse: history.packageUses.newer }),
          assertNotice,
          fixture: () => fixture,
          restart: async () => {
            peer?.owner.dispose()
            await peer?.owner.drained()
            fixture = await fixture.reopen()
          },
          close: async () => {
            peer?.owner.dispose()
            await peer?.owner.drained()
            await fixture.close()
          },
        }
      }
      test('with unread retained ciphertext, the lifecycle commits a durable notice carrying a source-scope exemption', async () => {
        const f = await setup()
        try {
          const sender = await f.fixture().restoreHostSender()
          if (f.peer === undefined) throw new Error('Missing peer')
          const secret = await f.peer.crypto.exportSecret({ label: 'kumiai/app-topic/v1' })
          const topicID = protocolTopic({
            secret: secret.secret,
            epoch: secret.epoch,
            protocol: 'chat',
          })
          const bytes = await sender.encrypt({
            plaintext: encodeEventFrame({ prc: 'posted', data: {} }),
            aad: encodeAppAAD({ topicID, intent: 'log' }),
          })
          // Stop live intake; the log and inherited holder represent unread and received-unstaged bytes.
          f.peer?.owner.dispose()
          await f.peer?.owner.drained()
          f.peer?.hub.subscribe({ topicID, subscriberDID: f.fixture().identity.id })
          await f.peer?.hub.publish({
            topicID,
            senderDID: sender.credential.id,
            payload: bytes,
            retain: 'log',
          })
          const page = await f.peer?.hub.fetchTopic({
            topicID,
            subscriberDID: f.fixture().identity.id,
          })
          expect(page?.messages).toHaveLength(1)
          registryRetainedIngress(f.fixture().registry, f.key).add({
            topicID,
            logPosition: '000000000002',
            bytes,
          })
          expect(await f.access.pending.list()).toEqual([])
          await f.mutate()
          const rows = await f.assertNotice()
          await f.restart()
          expect(await f.notices()).toEqual(rows)
        } finally {
          await f.close()
        }
      })
      test('a late arrival for the old incarnation after commit is refused, and the notice stands', async () => {
        const f = await setup()
        try {
          const sender = await f.fixture().restoreHostSender()
          const ciphertext = await sender.encrypt({
            plaintext: encodeEventFrame({ prc: 'posted', data: {} }),
          })
          await f.mutate()
          const rows = await f.assertNotice()
          await expect(
            f.access.openBatch([
              {
                ciphertext,
                frame: {
                  ...f.key,
                  id: 'late',
                  topicID: 'chat',
                  position: '000000000003',
                  protocol: 'chat',
                  segment: 1,
                },
              },
            ]),
          ).rejects.toMatchObject({ name: 'DisplacedGroupHandleError' })
          expect(await f.notices()).toEqual(rows)
        } finally {
          await f.close()
        }
      })
      test('with observation lost (observer latch) before the call, the notice is still written', async () => {
        const f = await setup()
        try {
          if (f.peer === undefined) throw new Error('Missing peer')
          const mux = muxes.at(-1)
          if (mux === undefined) throw new Error('Missing mux')
          const fail = vi.fn(() => {
            throw new Error('observer failed')
          })
          mux.observeIngress(fail)
          const topicID = 'observer-failed-topic'
          mux.retainTopic(topicID)
          f.peer.hub.subscribe({ topicID, subscriberDID: f.fixture().identity.id })
          await f.peer.hub.publish({
            topicID,
            senderDID: 'remote',
            payload: new Uint8Array([1]),
            retain: 'log',
          })
          await mux.fetchTopic({ topicID })
          expect(fail).toHaveBeenCalled()
          expect(mux.observing()).toBe(false)
          expect(mux.retainedIngress().entries()).toHaveLength(1)
          await f.mutate()
          await f.assertNotice()
        } finally {
          vi.restoreAllMocks()
          await f.close()
        }
      })
      test('a failed notice write fails the lifecycle', async () => {
        const f = await setup()
        try {
          const before = await f.fixture().device.groups.load(f.key.groupID)
          const state = await f.fixture().device.groups.loadState(f.key)
          const error = new Error('notice write failed')
          registryFixtureObserveCodec(f.fixture(), (kind, namespace) => {
            if (kind === 'seal' && namespace === 'app-drain-notice') throw error
          })
          await expect(f.mutate()).rejects.toBe(error)
          expect(await f.fixture().device.groups.load(f.key.groupID)).toEqual(before)
          expect(await f.fixture().device.groups.loadState(f.key)).toEqual(state)
          expect(await f.notices()).toEqual([])
        } finally {
          await f.close()
        }
      })
      test('an unobligated source writes no notice', async () => {
        const f = await setup({ unobligated: true })
        try {
          await f.mutate()
          expect(await f.notices()).toEqual([])
        } finally {
          await f.close()
        }
      })
      test('an unobligated attached source without a delivery context writes no notice', async () => {
        const f = await setup({ unobligated: true, withoutContext: true })
        try {
          await f.mutate()
          expect(await f.notices()).toEqual([])
        } finally {
          await f.close()
        }
      })
      test('obligations are captured at retirement admission after startup yields', async () => {
        const f = await setup({ attached: false })
        try {
          const retirement = registryRetirement(f.fixture().registry)
          retirement.capture(f.key, {
            buildToken: {},
            peer: null,
            stopOpening: () => {},
            obligatedProtocols: () => [],
          })
          const running = f.mutate()
          retirement.capture(f.key, {
            buildToken: {},
            peer: null,
            stopOpening: () => {},
            obligatedProtocols: () => ['chat'],
          })
          await running
          await f.assertNotice()
        } finally {
          await f.close()
        }
      })
      test('an unknown obligation (no attached peer) writes the notice', async () => {
        const f = await setup({ attached: false })
        try {
          await f.mutate()
          await f.assertNotice()
        } finally {
          await f.close()
        }
      })
      test('the lifetime notice replays to the next peer for the group', async () => {
        const f = await setup()
        let next: Awaited<ReturnType<typeof startLeaseRotationPeer>> | undefined
        try {
          await f.mutate()
          const notices = await f.assertNotice()
          const notice = notices[0]
          if (notice === undefined) throw new Error('Missing lifecycle notice')
          const transition = (await f.fixture().device.groups.load(f.key.groupID))?.mutationID
          await f.restart()
          const key = cause === 'delete' ? await f.readmit() : { ...f.key, incarnation: 2 }
          const replayed = vi.fn<(notice: AppDrainNotice) => void>()
          next = await startLeaseRotationPeer({
            mode,
            fixture: f.fixture(),
            key,
            outbox: f.fixture().device.groups.ports(key).outbox,
            onAppDrainAbandoned: replayed,
          })
          await next.owner.ready
          await expect
            .poll(() => replayed.mock.calls)
            .toContainEqual([
              {
                id: notice.id,
                exemption: {
                  id: notice.id,
                  key: f.key,
                  transition,
                  cause,
                  scope: { kind: 'source', key: f.key },
                  at: notice.exemption.at,
                },
              },
            ])
          expect(await f.notices()).toEqual(notices)
        } finally {
          next?.owner.dispose()
          await next?.owner.drained()
          await f.close()
        }
      })
      test('the notice survives delete and is acked through the registry', async () => {
        const f = await setup()
        try {
          await f.mutate()
          const rows = await f.assertNotice()
          if (cause === 'replace') await f.fixture().registry.delete({ ...f.key, incarnation: 2 })
          await f.restart()
          expect(await f.notices()).toEqual(expect.arrayContaining(rows))
          for (const row of await f.notices())
            await f.fixture().device.groups.ackAppDrainNotice(f.key.groupID, row.id)
          expect(await f.notices()).toEqual([])
        } finally {
          await f.close()
        }
      })
    })
  }
}
