import { createReset } from '@kokuin/controller'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type ResolveControllerChain,
  renewLeaf,
  resolveControllerHead,
  serializeGroupState,
} from '@kumiai/mls'
import { createMemoryGroupStateWorld, type MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test } from 'vitest'

import { GroupHandleRegistry } from '../src/group-handle-registry.js'
import type { GroupStateScopes } from '../src/group-state-scopes.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { agent, bindingFor } from './fixtures/controller.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'

const registries: Array<GroupHandleRegistry<MemoryScope>> = []
afterEach(async () => {
  await Promise.all(registries.splice(0).map((registry) => registry.dispose()))
})

async function setup(plainOnly = false, seed = true) {
  const world = createMemoryGroupStateWorld()
  const open = new Set<MemoryScope>()
  const settled = new Set<MemoryScope>()
  const calls: Array<MemoryScope | 'plain'> = []
  let fullLog = false
  const alice = await agent(41)
  const bob = await agent(51)
  const binding = await bindingFor({ identity: bob })
  const oldChain = fixtureChain(binding.head)
  const reset = await createReset({ seed: new Uint8Array(32).fill(31), profile: 0, gen: 1 })
  const resolver =
    (scope: MemoryScope): ResolveControllerChain =>
    async (params) => {
      if (scope === world.scopes.base && open.size > 0)
        throw new Error('Base resolver used during transaction')
      if (settled.has(scope)) throw new Error('Settled transaction resolver used')
      calls.push(scope)
      return fullLog ? [...oldChain, reset] : fixtureResolveControllerChain(params)
    }
  const plain: ResolveControllerChain = async (params) => {
    calls.push('plain')
    return plainOnly ? fixtureResolveControllerChain(params) : resolver(world.scopes.base)(params)
  }
  const scopes = {
    ...world.scopes,
    async withTransaction<T>(scope: MemoryScope, fn: (tx: MemoryScope) => Promise<T>): Promise<T> {
      return world.scopes.withTransaction(scope, async (tx) => {
        open.add(tx)
        world.scopes.onCommit(tx, () => {
          settled.add(tx)
        })
        world.scopes.onRollback(tx, () => {
          settled.add(tx)
        })
        try {
          return await fn(tx)
        } finally {
          open.delete(tx)
        }
      })
    },
    ...(!plainOnly && { resolveControllerChain: resolver }),
  }
  const scoped: GroupStateScopes<MemoryScope> = scopes
  const registry = new GroupHandleRegistry({
    scopes: scoped,
    runtime: createRuntime(),
    resolveControllerChain: plain,
  })
  registries.push(registry)
  const { group } = await createGroup(
    fixtureOptions({
      identity: alice,
      now: Date.now,
      groupID: 'scope-head',
      controller: await bindingFor({ identity: alice }),
      controllerLog: { chain: oldChain, events: [] },
      resolveControllerChain: plain,
    }),
  )
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ identity: bob, now: Date.now, controller: binding }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    controllerLog: { chain: oldChain, events: [] },
  })
  const added = await commitInvite({
    identity: alice,
    group,
    invite,
    keyPackage: bundle.publicPackage,
    now: Date.now,
  })
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: alice,
      group: added.newGroup,
      now: Date.now,
      binding: await bindingFor({ identity: alice, prefix: [...oldChain, reset] }),
    }),
  )
  const handle = renewed.newGroup
  const groupID = handle.groupID
  if (seed) await registry.seed({ groupID, handle, scope: scopes.base })
  calls.length = 0
  const probe = async (held: Pick<GroupHandle, 'resolveControllerChain'>) => {
    expect(
      await resolveControllerHead({
        controllerID: binding.id,
        head: binding.head,
        resolveControllerChain: held.resolveControllerChain,
      }),
    ).toEqual(oldChain)
  }
  return {
    registry,
    scopes,
    groupID,
    handle,
    resolver,
    calls,
    probe,
    binding,
    resetLog: () => {
      fullLog = true
    },
  }
}

test('deleting a group inside a transaction resolves heads through that transaction', async () => {
  const f = await setup()
  f.registry.invalidate(f.groupID)
  await f.scopes.withTransaction(f.scopes.base, async (scope) => {
    await f.registry.deleteHandle({ groupID: f.groupID, scope })
    expect(f.calls).toContain(scope)
  })
  expect(await (await f.scopes.store(f.scopes.base)).get(f.groupID)).toBeUndefined()
})

test('a transactional mutation that refreshes a newer row resolves heads through that transaction', async () => {
  const f = await setup()
  await f.scopes.withTransaction(f.scopes.base, async (scope) => {
    const store = await f.scopes.store(scope)
    const row = await store.get(f.groupID)
    if (row == null || row.deleted) throw new Error('Missing group')
    expect(
      await store.save({
        groupID: f.groupID,
        serialized: row.serialized,
        stateVersion: row.stateVersion + 1,
        expected: { epoch: row.serialized.epoch, stateVersion: row.stateVersion },
      }),
    ).toBe(true)
    await f.registry.withHandle({ groupID: f.groupID, scope, fn: f.probe })
    expect(f.calls).toContain(scope)
  })
})

test('a transactional mutation on a cached handle resolves heads through that transaction', async () => {
  const f = await setup()
  await f.scopes.withTransaction(f.scopes.base, async (scope) => {
    await f.registry.withHandle({ groupID: f.groupID, scope, fn: f.probe })
    expect(f.calls).toContain(scope)
  })
})

test('a handle published by a committed transaction resolves through the base scope afterwards', async () => {
  const f = await setup()
  await f.scopes.withTransaction(f.scopes.base, async (scope) => {
    await f.registry.withHandleReplacing({
      groupID: f.groupID,
      scope,
      fn: async (handle) => ({
        result: undefined,
        updated: handle.clone({ resolveControllerChain: f.resolver(scope) }),
      }),
    })
  })
  f.calls.length = 0
  await f.registry.withReceiveHandle(f.groupID, async (handle) => {
    await f.probe(handle)
    return { result: undefined, accepted: 0 }
  })
  expect(f.calls).toEqual([f.scopes.base])
})

test('a rolled back transaction leaves the shared handle on the base resolver', async () => {
  const f = await setup()
  const before = serializeGroupState(f.handle)
  await expect(
    f.scopes.withTransaction(f.scopes.base, async (scope) => {
      await f.registry.withHandle({ groupID: f.groupID, scope, fn: f.probe })
      throw new Error('Rollback')
    }),
  ).rejects.toThrow('Rollback')
  f.calls.length = 0
  await f.registry.withReceiveHandle(f.groupID, async (handle) => {
    await f.probe(handle)
    return { result: undefined, accepted: 0 }
  })
  expect(f.calls).toEqual([f.scopes.base])
  expect(await f.registry.readHandle({ groupID: f.groupID, fn: serializeGroupState })).toEqual(
    before,
  )
})

test('a host with only the plain resolver keeps using it in every scope', async () => {
  const f = await setup(true)
  f.registry.invalidate(f.groupID)
  await f.scopes.withTransaction(f.scopes.base, async (scope) => {
    await f.registry.readHandle({ groupID: f.groupID, scope, fn: f.probe })
    await f.registry.withHandle({ groupID: f.groupID, scope, fn: f.probe })
  })
  await f.registry.withReceiveHandle(f.groupID, async (handle) => {
    await f.probe(handle)
    return { result: undefined, accepted: 0 }
  })
  expect(f.calls.length).toBeGreaterThan(2)
  expect(f.calls.every((scope) => scope === 'plain')).toBe(true)
})

test('restoring a group whose other member reset their controller resolves the old head from the full log', async () => {
  const f = await setup()
  f.resetLog()
  f.registry.invalidate(f.groupID)
  await f.scopes.withTransaction(f.scopes.base, async (scope) => {
    await f.registry.readHandle({
      groupID: f.groupID,
      scope,
      fn: async (handle) => {
        expect(handle.bindingOfDID((await agent(51)).id)?.head).toEqual(f.binding.head)
        await f.probe(handle)
      },
    })
  })
  await f.registry.withReceiveHandle(f.groupID, async (handle) => {
    await f.probe(handle)
    return { result: undefined, accepted: 0 }
  })
})

test.each(['cold', 'cached', 'intent'] as const)(
  'a %s read keeps its transaction resolver while the shared handle stays on base',
  async (source) => {
    const f = await setup()
    if (source === 'cold') f.registry.invalidate(f.groupID)
    await f.scopes.withTransaction(f.scopes.base, async (scope) => {
      if (source === 'intent')
        await f.registry.withHandle({ groupID: f.groupID, scope, fn: f.probe })
      const handle = await f.registry.readHandle({
        groupID: f.groupID,
        scope,
        fn: (handle) => handle,
      })
      await f.probe(handle)
      const working = await f.registry.withHandle({
        groupID: f.groupID,
        scope,
        fn: (handle) => Promise.resolve(handle),
      })
      await f.probe(working)
    })
    f.calls.length = 0
    await f.registry.withReceiveHandle(f.groupID, async (handle) => {
      await f.probe(handle)
      return { result: undefined, accepted: 0 }
    })
    expect(f.calls).toEqual([f.scopes.base])
  },
)

test('seeding a transaction-bound handle publishes it with the base resolver', async () => {
  const f = await setup(false, false)
  await f.scopes.withTransaction(f.scopes.base, async (scope) => {
    const handle = f.handle.clone({ resolveControllerChain: f.resolver(scope) })
    await f.registry.seed({ groupID: f.groupID, handle, scope })
    await f.registry.readHandle({ groupID: f.groupID, scope, fn: f.probe })
  })
  f.calls.length = 0
  await f.registry.withReceiveHandle(f.groupID, async (handle) => {
    await f.probe(handle)
    return { result: undefined, accepted: 0 }
  })
  expect(f.calls).toEqual([f.scopes.base])
})
