import { DeliveryAttemptStopped, type PendingAppFrame } from '@kumiai/rpc'
import {
  type DeliveryAdapterFixture,
  testDeliveryAdapterConformance,
  testDeliveryExecutorConformance,
  testDeliveryOwnerConformance,
} from '@kumiai/rpc-conformance'

import {
  createRegistryOpenedBinding,
  registryDeliveryAdapter,
  registryDeliveryForEntry,
} from '../src/record-delivery-adapter.js'
import { completionFixture } from './fixtures/handler-completion.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'

async function create(mode: 'real-mls' | 'double'): Promise<DeliveryAdapterFixture> {
  const f = await completionFixture(mode, true)
  const delivery = registryDeliveryForEntry(f)
  const binding = createRegistryOpenedBinding({ ...f, delivery })
  let handler = async (_record: PendingAppFrame) => {}
  const started = new Set<Promise<void>>()
  let eligible = (_id: string) => true
  const detach = binding.attach(createAsyncLocalOwnershipContext(), {
    prepare: async () => ({ remaining: (await f.pending()).length }),
    handoff: async () => {},
    completed: async () => {},
    async deliver(record) {
      const call = handler(record)
      started.add(call)
      try {
        await call
      } finally {
        started.delete(call)
      }
    },
    joinStarted: async () => {
      await Promise.allSettled([...started])
    },
    owns: () => true,
    eligible: (record) => eligible(record.frame.id),
  })
  delivery.activate()
  return {
    key: f.key,
    owner: delivery.owner,
    executor: delivery.executor,
    adapter: registryDeliveryAdapter(delivery),
    plant: f.plant,
    complete: binding.complete,
    remove: async (id) => {
      await f.capability.run(
        { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
        async (stores) => {
          await stores.incarnation(1).pending.complete([id])
        },
      )
    },
    cover: async (record) => {
      await f.capability.run(
        { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
        async (stores) => {
          await stores.incarnation(1).cursor.save(record.frame.topicID, record.frame.position)
        },
      )
    },
    setHandler: (next) => {
      handler = next
    },
    request(next = () => true) {
      eligible = next
      delivery.executor.request('chat', () => [])
    },
    changed: delivery.finishChanges.changed,
    stopped: (ids, generation = delivery.generation) =>
      new DeliveryAttemptStopped({ key: f.key, ids, generation }),
    binding: {
      generation: binding.generation,
      claim: binding.claim,
      detach: async () => {
        await detach()
      },
    },
    close: async () => {
      delivery.executor.stopAdmission()
      delivery.owner.fail(new Error('Fixture closed'))
      await detach()
      await f.fixture.close()
    },
  }
}
for (const mode of ['real-mls', 'double'] as const) {
  const params = { label: `registry ${mode}`, create: () => create(mode) }
  testDeliveryOwnerConformance(params)
  testDeliveryExecutorConformance(params)
  testDeliveryAdapterConformance(params)
}
