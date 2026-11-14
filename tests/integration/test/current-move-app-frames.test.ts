import { encodeEventFrame } from '@kumiai/broadcast'
import {
  APP_TOPIC_LABEL,
  appBatch,
  bindDurableClock,
  durableClockOf,
  encodeAppAAD,
  type LogHub,
  protocolTopic,
} from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import * as api from '../../../packages/mls-rpc/src/index.js'
import { registryFixtureSafetyParams } from '../../../packages/mls-rpc/test/fixtures/registry.js'
import { createRegistryCryptoGroup } from '../../../packages/mls-rpc/test/fixtures/registry-crypto.js'
import { fixtureTopic } from './fixture-topic.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'
import { createWireHub } from './log-hub-over-wire.js'

test('current move over real hub-server wire delivers real MLS app frames', async () => {
  const group = await createRegistryCryptoGroup('real-mls', 'current-move-wire-app', 2)
  const fixture = group.fixture()
  const key = group.key
  const sourceHub = createWireHub()
  const destinationHub = createWireHub()
  const source = sourceHub.connect(fixture.identity)
  const sourceSender = sourceHub.connect(group.sender.identity)
  const destination = destinationHub.connect(fixture.identity)
  const destinationSender = destinationHub.connect(group.sender.identity)
  const binding = {
    targetID: 'destination-hub',
    commitTopicID: fixtureTopic('current-move-destination'),
  }
  const topicID = protocolTopic({
    secret: await group.sender.handle.exportSecret({
      label: APP_TOPIC_LABEL,
      context: new Uint8Array(),
      length: 32,
    }),
    epoch: group.access().epoch(),
    protocol: 'chat',
  })
  const chat = {
    'chat/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
  } as const
  const seen: Array<unknown> = []
  const cryptos: Array<ReturnType<typeof group.receiver>> = []
  const created: Array<api.RegistryPeerOptions> = []
  let openBatchInputs = 0
  let destinationCursor: string | null | undefined
  const observedBatches = new WeakSet<object>()
  const fetches = vi.spyOn(destination, 'fetchTopic')
  let sourceSubscribed = false
  const subscribe = source.subscribe.bind(source)
  vi.spyOn(source, 'subscribe').mockImplementation(async (params) => {
    await subscribe(params)
    if (params.topicID === topicID) sourceSubscribed = true
  })
  let owner: api.RegistryPeer | undefined
  try {
    owner = await api.createRegistryPeer({
      registry: fixture.registry,
      key,
      recovery: fixture.environment,
      target: { targetID: 'source-hub', topicID: fixtureTopic('current-move-source-commits') },
      continuation: api.createRecoveryContinuationPort({
        registry: fixture.registry,
        persistence: fixture.device.groups,
      }),
      createMLS: (current, _handoff, options) =>
        api.createRegistryGroupMLS({
          registry: fixture.registry,
          key: current,
          recovery: fixture.environment,
          identity: fixture.identity,
          entrySlot: api.createLedgerEntrySlot(),
          ...options,
        }),
      createPeer: async (current, options) => {
        created.push(options)
        const ports = fixture.device.groups.ports(current)
        if (options.hub === destination) {
          destinationCursor = await ports.cursor.load(topicID)
        }
        const access = await fixture.registry.access(current.groupID)
        const crypto = api.createGroupCrypto({ access })
        const batch = appBatch(crypto)
        if (batch === undefined) throw new Error('Missing registry app batch')
        if (!observedBatches.has(batch)) {
          observedBatches.add(batch)
          const openReady = batch.openReady
          vi.spyOn(batch, 'openReady').mockImplementation(async (frames, budget) => {
            const result = await openReady(frames, budget)
            // Streaming budgets may leave an unconsumed suffix for the next turn.
            openBatchInputs += result.consumed
            return result
          })
        }
        cryptos.push(crypto)
        return createGroupPeer({
          openedDeliveryContext,
          ...options,
          hub: options.hub ?? source,
          crypto,
          control: ports.control,
          anchorStore: ports.anchor,
          appCursorStore: ports.cursor,
          appOutbox: ports.outbox,
          appPublication: api.createRegistryAppPublication(access),
          appOutboxLimit: 16,
          localDID: fixture.identity.id,
          protocols: { chat },
          handlers: {
            chat: {
              'chat/posted': ({ data, message, frame }) => {
                expect(message.payload).toMatchObject({ iss: group.sender.identity.id })
                expect(frame?.topicID).toBe(topicID)
                seen.push(data)
              },
            },
          },
          validation: {
            restoreValidation: async () => {
              throw new Error('Unexpected control validation')
            },
          },
          readEvidence: () => fixture.device.groups.readEvidence(current),
          prepareBuild: bindDurableClock(Reflect.get(ports.control, durableClockOf), async () => {
            throw new Error('Unexpected control build')
          }),
          adopt: bindDurableClock(Reflect.get(ports.control, durableClockOf), async () => {
            throw new Error('Unexpected adoption')
          }),
          deliverWelcome: async () => {},
        })
      },
    })
    await owner.ready
    await vi.waitFor(() => expect(sourceSubscribed, 'source app subscribed over wire').toBe(true))
    const publish = async (hub: LogHub, text: string) =>
      hub.publish({
        topicID,
        senderDID: group.sender.identity.id,
        payload: await group.sender.handle.encrypt({
          plaintext: encodeEventFrame({ prc: 'chat/posted', data: { text } }),
          aad: encodeAppAAD({ topicID, intent: 'log' }),
        }),
        retain: 'log',
      })
    const first = await publish(sourceSender, 'before move')
    await vi.waitFor(
      async () => {
        expect(seen, 'source frame delivered once').toEqual([{ text: 'before move' }])
        expect(await fixture.device.groups.ports(key).cursor.load(topicID)).toBe(first.sequenceID)
        expect(await cryptos[0]?.pending.list()).toEqual([])
        expect(openBatchInputs).toBe(1)
      },
      { timeout: 10_000 },
    )
    // Both frames are retained before the moved device subscribes on the fresh server.
    const colliding = await publish(destinationSender, 'destination oldest')
    const newest = await publish(destinationSender, 'destination newest')
    expect(colliding.sequenceID, 'independent hub positions collide').toBe(first.sequenceID)
    const epoch = group.access().epoch()
    const safety = api.createGroupSafety(await registryFixtureSafetyParams(fixture))
    expect(
      await safety.recover(key, {
        mode: 'resync',
        target: { ...binding, hub: destination },
      }),
    ).toEqual(key)
    expect(
      destinationCursor,
      'move clears the source hub app cursor before peer construction',
    ).toBeNull()
    expect(created).toHaveLength(2)
    expect(created[1]?.hub).toBe(destination)
    expect(group.access().epoch()).toBe(epoch)
    await owner.peer()?.replay()
    await vi.waitFor(
      async () => {
        expect(seen, 'oldest and colliding destination frames delivered exactly once').toEqual([
          { text: 'before move' },
          { text: 'destination oldest' },
          { text: 'destination newest' },
        ])
        expect(await fixture.device.groups.ports(key).cursor.load(topicID)).toBe(newest.sequenceID)
        expect(await cryptos[1]?.pending.list()).toEqual([])
        expect(openBatchInputs, 'openBatch input count equals delivered frames').toBe(seen.length)
      },
      { timeout: 10_000 },
    )
    const appFetches = fetches.mock.calls.filter(([params]) => params.topicID === topicID)
    expect(appFetches.length, 'destination app backlog was fetched over the wire').toBeGreaterThan(
      0,
    )
    expect(
      appFetches[0]?.[0].after ?? null,
      'destination starts at the oldest retained position',
    ).toBeNull()
    await owner.peer()?.replay()
    owner.dispose()
    await owner.drained()
    expect(seen, 'no duplicate deliveries after replay and drain').toHaveLength(3)
    expect(openBatchInputs, 'no duplicate openBatch inputs after replay and drain').toBe(3)
  } finally {
    owner?.dispose()
    await owner?.drained()
    vi.restoreAllMocks()
    await group.close()
    await sourceHub.dispose()
    await destinationHub.dispose()
  }
})
