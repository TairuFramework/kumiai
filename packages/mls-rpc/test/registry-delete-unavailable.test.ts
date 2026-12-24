import { createInception, createReset } from '@kokuin/controller'
import {
  ControllerHeadUnavailableError,
  createGroup,
  type GroupHandle,
  renewLeaf,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { GroupHandleConflictError, GroupHandleRegistry } from '@kumiai/mls-rpc'
import { createMemoryGroupStateWorld, type MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { fixtureOptions } from './fixtures/capability-tokens.js'
import { agent, bindingFor, buildEpoch } from './fixtures/controller.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'

async function setup(wrongChain = false) {
  const epoch = await buildEpoch({ revokes: 1 })
  const alice = await agent(41)
  const { group } = await createGroup(
    fixtureOptions({
      identity: alice,
      now: Date.now,
      groupID: 'delete-unavailable',
      controller: await bindingFor({ identity: alice }),
      controllerLog: epoch.log,
      resolveControllerChain: fixtureResolveControllerChain,
    }),
  )
  const reset = await createReset({ seed: epoch.seed, profile: 0, gen: 1 })
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: alice,
      group,
      now: Date.now,
      binding: await bindingFor({ identity: alice, prefix: [...epoch.log.chain, reset] }),
    }),
  )
  const handle = renewed.newGroup
  const serialized = serializeGroupState(handle)
  const { scopes } = createMemoryGroupStateWorld()
  const foreign = await createInception({ seed: new Uint8Array(32).fill(99), profile: 0 })
  const seen: Array<GroupHandle> = []
  const hookScopes: Array<MemoryScope> = []
  const registry = new GroupHandleRegistry({
    scopes,
    runtime: createRuntime(),
    resolveControllerChain: async () => (wrongChain ? [foreign] : null),
    hooks: {
      beforeDelete: async (scope, info) => {
        hookScopes.push(scope)
        seen.push(info.handle)
        expect(info.handle.anchor).toEqual(handle.anchor)
        expect(info.handle.ledgerTokens).toEqual(handle.ledgerTokens)
        expect(info.handle.registry).toEqual(handle.registry)
        expect(info.handle.currentDenySet()).toContain('did:key:denied-0')
        expect(info.handle.revokedDevices()).toContainEqual({
          device: 'did:key:denied-0',
          controller: epoch.did,
        })
        await expect(async () =>
          info.handle.encrypt({ plaintext: new Uint8Array([1]) }),
        ).rejects.toBeInstanceOf(ControllerHeadUnavailableError)
        expect(() => info.handle.sendAdmission()).toThrow(ControllerHeadUnavailableError)
        expect(() => info.handle.clone()).toThrow(ControllerHeadUnavailableError)
        expect(() => serializeGroupState(info.handle)).toThrow('Unknown group handle')
        await expect(async () =>
          info.handle.bootstrapLedger({ tokens: [] }),
        ).rejects.toBeInstanceOf(ControllerHeadUnavailableError)
        await expect(async () =>
          info.handle.processMessage({ message: new Uint8Array([1]) }),
        ).rejects.toBeInstanceOf(ControllerHeadUnavailableError)
        expect(registry.groupEpoch(handle.groupID)).toBeNull()
      },
    },
  })
  const store = await scopes.store(scopes.base)
  await store.save({ groupID: handle.groupID, serialized, stateVersion: 0, expected: null })
  return { scopes, store, registry, handle, serialized, seen, hookScopes, groupID: handle.groupID }
}

for (const transaction of [false, true]) {
  test(`cold deletion with an unavailable head succeeds ${transaction ? 'in a host transaction' : 'at base scope'}`, async () => {
    const f = await setup()
    try {
      await expect(
        restoreGroupState({ serialized: f.serialized, resolveControllerChain: async () => null }),
      ).rejects.toBeInstanceOf(ControllerHeadUnavailableError)
      const remove = async (scope: MemoryScope) => {
        await f.registry.deleteHandle({
          groupID: f.groupID,
          scope,
          expected: { epoch: Number(f.handle.epoch), stateVersion: 0 },
        })
      }
      if (transaction) await f.scopes.withTransaction(f.scopes.base, remove)
      else await remove(f.scopes.base)
      expect(f.seen).toHaveLength(1)
      expect(f.scopes.isTransactionBound(f.hookScopes[0] as MemoryScope)).toBe(true)
      expect(await f.store.get(f.groupID, { includeDeleted: true })).toMatchObject({
        deleted: true,
        stateVersion: 1,
      })
      expect(f.registry.groupEpoch(f.groupID)).toBeNull()
    } finally {
      await f.registry.dispose()
    }
  })
}

test('rolling back an unavailable cold deletion keeps the row and strict restore', async () => {
  const f = await setup()
  const abort = new Error('rollback deletion')
  try {
    await expect(
      f.scopes.withTransaction(f.scopes.base, async (scope) => {
        await f.registry.deleteHandle({ groupID: f.groupID, scope })
        throw abort
      }),
    ).rejects.toBe(abort)
    expect(await f.store.get(f.groupID)).toMatchObject({
      serialized: f.serialized,
      stateVersion: 0,
    })
    expect(f.registry.groupEpoch(f.groupID)).toBeNull()
    await expect(
      f.registry.readHandle({ groupID: f.groupID, fn: (handle) => handle }),
    ).rejects.toBeInstanceOf(ControllerHeadUnavailableError)
    expect(f.seen).toHaveLength(1)
  } finally {
    await f.registry.dispose()
  }
})

test('a wrong-chain resolver answer cannot prevent cold deletion', async () => {
  const f = await setup(true)
  try {
    await expect(
      f.registry.readHandle({ groupID: f.groupID, fn: (handle) => handle }),
    ).rejects.toMatchObject({ detail: 'controller-mismatch' })
    await f.registry.deleteHandle({ groupID: f.groupID, scope: f.scopes.base })
    expect(f.seen).toHaveLength(1)
    expect(await f.store.get(f.groupID)).toBeUndefined()
  } finally {
    await f.registry.dispose()
  }
})

test('unavailable cold deletion checks the expected version before invoking the hook', async () => {
  const f = await setup()
  try {
    await expect(
      f.registry.deleteHandle({
        groupID: f.groupID,
        scope: f.scopes.base,
        expected: { epoch: Number(f.handle.epoch), stateVersion: 1 },
      }),
    ).rejects.toBeInstanceOf(GroupHandleConflictError)
    expect(f.seen).toHaveLength(0)
    expect(await f.store.get(f.groupID)).toMatchObject({ deleted: false, stateVersion: 0 })
  } finally {
    await f.registry.dispose()
  }
})

test('an authoritative deletion handle stays read-only when the stored head is unavailable', async () => {
  const f = await setup()
  try {
    await f.registry.deleteHandle({
      groupID: f.groupID,
      scope: f.scopes.base,
      authoritativeHandle: f.handle,
    })
    expect(f.seen).toHaveLength(1)
    expect(f.seen[0]).not.toBe(f.handle)
    expect(f.handle.sendAdmission().admissible).toBe(true)
    expect(await f.store.get(f.groupID)).toBeUndefined()
  } finally {
    await f.registry.dispose()
  }
})
