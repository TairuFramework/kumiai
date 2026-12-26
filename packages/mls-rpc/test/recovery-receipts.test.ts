import {
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  readGroupStateSummary,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { createRegistryHandleAccess, GroupHandleRegistry } from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test } from 'vitest'

import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createRegistryCryptoGroup, type RegistryCryptoGroup } from './fixtures/registry-world.js'
import { createUnconfirmedScopes } from './fixtures/unconfirmed-scopes.js'

const worlds: Array<RegistryCryptoGroup> = []
const registries: Array<GroupHandleRegistry<MemoryScope>> = []
const rollback = new Error('rollback')

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const s of worlds.splice(0)) {
    await s.aliceRegistry.dispose()
    await s.bobRegistry.dispose()
    for (const registry of s.restarts) await registry.dispose()
  }
})

async function setup() {
  const s = await createRegistryCryptoGroup('stored-recovery-receipts')
  worlds.push(s)
  const member = s.group.real.members[0]
  if (member == null) throw new Error('missing member')
  const scopes = s.bobMember.world.scopes
  const access = (registry = s.bobRegistry, scope = scopes.base) =>
    createRegistryHandleAccess({
      registry,
      groupID: s.groupID,
      scope,
      initialEpoch: 1,
    })
  const commits = new Map<GroupHandle, Uint8Array>()
  const candidate = async (source?: GroupHandle) => {
    const helper =
      source ?? (await s.aliceRegistry.readHandle({ groupID: s.groupID, fn: (handle) => handle }))
    const joined = await joinGroupExternal({
      identity: member.identity,
      credential: member.handle.credential,
      groupInfo: (await exportGroupInfo({ group: helper })).groupInfo,
      now: Date.now,
      resync: true,
      ledgerEntries: helper.ledgerTokens,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        resolveLedgerEntries: s.group.real.resolveLedgerEntries,
      },
    })
    commits.set(joined.group, joined.commitMessage)
    return joined.group
  }
  const stored = async () => {
    const row = await (await scopes.store(scopes.base)).get(s.groupID)
    if (row == null || row.deleted) throw new Error('missing row')
    return readGroupStateSummary(row.serialized)
  }
  const install = (next: GroupHandle, registry = s.bobRegistry, scope = scopes.base) =>
    registry.replaceHandle({ groupID: s.groupID, handle: next, scope })
  return { ...s, scopes, access, candidate, stored, install, commits }
}

test('the receipt is stored in the row of the installed state', async () => {
  const s = await setup()
  const next = await s.candidate()
  const saves = s.bobMember.store.count('save')
  await s.install(next)
  expect(s.bobMember.store.count('save') - saves).toBe(1)
  expect((await s.stored()).recoveryReceipts).toEqual([next.joinReceipt])
  expect(
    await s.restart().readHandle({ groupID: s.groupID, fn: (handle) => handle.recoveryReceipts }),
  ).toEqual([next.joinReceipt])
  const commit = s.commits.get(next)
  if (commit == null) throw new Error('missing recovery commit')
  await s.aliceRegistry.withHandle({
    groupID: s.groupID,
    scope: s.aliceMember.world.scopes.base,
    fn: (handle) => handle.processMessage({ message: commit }),
  })
  await s.process(s.bobRegistry, (await s.invite()).commitMessage)
  expect((await s.stored()).recoveryReceipts).toEqual([next.joinReceipt])
})

test("a read in another registry's transaction is no evidence", async () => {
  const s = await setup()
  const reader = s.restart()
  const next = await s.candidate()
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (tx) => {
      await s.install(next, s.bobRegistry, tx)
      expect(
        await reader.readHandle({
          groupID: s.groupID,
          scope: tx,
          fn: (handle) => handle.recoveryReceipts,
        }),
      ).toEqual([next.joinReceipt])
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(
    await reader.readHandle({ groupID: s.groupID, fn: (handle) => handle.recoveryReceipts }),
  ).toEqual([next.joinReceipt])
  const access = s.access(reader)
  expect(
    await access.readCommitted?.((handle) => ({
      epoch: handle.epoch,
      receipts: handle.recoveryReceipts,
    })),
  ).toEqual({ epoch: 1n, receipts: [] })
  expect(
    await access.read((handle) => ({ epoch: handle.epoch, receipts: handle.recoveryReceipts })),
  ).toEqual({ epoch: 1n, receipts: [] })
})

test.each(['rolled back receipt', 'committed receipt'] as const)(
  'a %s is inherited only from the row',
  async (kind) => {
    const s = await setup()
    const reader = s.restart()
    const a = await s.candidate()
    await expect(
      s.scopes.withTransaction(s.scopes.base, async (tx) => {
        const speculative =
          kind === 'rolled back receipt'
            ? a.clone()
            : await restoreGroupState({
                serialized: serializeGroupState(a),
                resolveControllerChain: fixtureResolveControllerChain,
              })
        if (kind === 'committed receipt') speculative.retainRecoveryReceipts([])
        await s.install(speculative, s.bobRegistry, tx)
        await reader.readHandle({ groupID: s.groupID, scope: tx, fn: (handle) => handle.epoch })
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(
      await reader.readHandle({ groupID: s.groupID, fn: (handle) => handle.recoveryReceipts }),
    ).toEqual(kind === 'rolled back receipt' ? [a.joinReceipt] : [])
    const c = await s.candidate()
    await s.install(c)
    const b = await s.candidate(c)
    await s.install(b, reader)
    expect((await s.stored()).recoveryReceipts).toEqual([b.joinReceipt, ...c.recoveryReceipts])
    expect((await s.stored()).recoveryReceipts).not.toContainEqual(a.joinReceipt)
  },
)

test('a committed read uses one row', async () => {
  const s = await setup()
  const first = await s.candidate()
  await s.install(first)
  const reader = s.restart()
  const got = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const stop = s.bobMember.store.intercept('get', (next, scope) => async (groupID) => {
    const row = await next(groupID)
    if (scope === s.scopes.base) {
      stop()
      got.resolve()
      await release.promise
    }
    return row
  })
  const read = s.access(reader).readCommitted?.(async (handle) => ({
    epoch: handle.epoch,
    receipts: handle.recoveryReceipts,
    secret: await handle.exportSecret({ label: 'receipt-test', context: new Uint8Array() }),
  }))
  await got.promise
  await s.install(await s.candidate(first))
  release.resolve()
  expect(await read).toEqual({
    epoch: first.epoch,
    receipts: first.recoveryReceipts,
    secret: await first.exportSecret({ label: 'receipt-test', context: new Uint8Array() }),
  })
})

test('a committed handle cannot send', async () => {
  const s = await setup()
  const saves = s.bobMember.store.count('save')
  await expect(
    s.access().readCommitted?.((handle) => handle.encrypt({ plaintext: new Uint8Array([1]) })),
  ).rejects.toThrow()
  expect(s.bobMember.store.count('save')).toBe(saves)
})

test("another registry's install is seen", async () => {
  const s = await setup()
  const reader = s.restart()
  await reader.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })
  const next = await s.candidate()
  await s.install(next)
  const access = s.access(reader)
  expect(await access.readCommitted?.((handle) => handle.recoveryReceipts)).toEqual([
    next.joinReceipt,
  ])
  expect(await access.read((handle) => handle.epoch)).toBe(next.epoch)
})

test.each(['same access', 'second access', 'second registry'] as const)(
  'a second recovery keeps the first receipt: %s',
  async (kind) => {
    for (const sameEpoch of [false, true]) {
      const s = await setup()
      const first = await s.candidate()
      await s.install(first)
      const second = await s.candidate(sameEpoch ? undefined : first)
      const access = s.access(kind === 'second registry' ? s.restart() : s.bobRegistry)
      await access.replace({ next: second, guard: async () => {} })
      expect((await s.stored()).recoveryReceipts).toEqual([second.joinReceipt, first.joinReceipt])
    }
  },
)

test('a rolled back install leaves no receipt, also in a later install', async () => {
  const s = await setup()
  const a = await s.candidate()
  const b = await s.candidate(a)
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (tx) => {
      await s.install(a, s.bobRegistry, tx)
      await s.install(b, s.bobRegistry, tx)
      throw rollback
    }),
  ).rejects.toBe(rollback)
  await s.install(b)
  expect((await s.stored()).recoveryReceipts).toEqual([b.joinReceipt])
})

test('a join by Welcome keeps the receipts', async () => {
  const s = await setup()
  const next = await s.candidate()
  await s.install(next)
  const replacement = await s.candidate(next)
  const welcome = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized: serializeGroupState(replacement),
  })
  welcome.retainRecoveryReceipts([])
  expect(welcome.joinReceipt).toBeNull()
  await s.bobRegistry.seed({
    groupID: s.groupID,
    handle: welcome,
    scope: s.scopes.base,
    replace: true,
  })
  expect((await s.stored()).recoveryReceipts).toEqual([next.joinReceipt])
})

test('a deleted group has none', async () => {
  const s = await setup()
  const next = await s.candidate()
  await s.install(next)
  await s.bobRegistry.deleteHandle({ groupID: s.groupID, scope: s.scopes.base })
  await expect(
    s.access().readCommitted?.((handle) => handle.recoveryReceipts),
  ).rejects.toMatchObject({ reason: 'GROUP_MLS_STATE_MISSING' })
  const fresh = await restoreGroupState({
    serialized: serializeGroupState(await s.candidate(next)),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  fresh.retainRecoveryReceipts([])
  await s.bobRegistry.seed({ groupID: s.groupID, scope: s.scopes.base, handle: fresh })
  expect((await s.stored()).recoveryReceipts).toEqual([])
})

test('an access over an open transaction does not report a committed state', async () => {
  const s = await setup()
  await s.scopes.withTransaction(s.scopes.base, async (tx) => {
    await expect(
      s.access(s.bobRegistry, tx).readCommitted?.((handle) => handle.epoch),
    ).rejects.toMatchObject({ reason: 'GROUP_STATE_UNCERTAIN' })
  })
})

test.each(['applied', 'rolled back'] as const)(
  'an unacknowledged %s install leaves its committed receipts',
  async (fault) => {
    const s = await setup()
    const unconfirmed = createUnconfirmedScopes(s.scopes)
    const registry = new GroupHandleRegistry({
      scopes: unconfirmed.scopes,
      runtime: createRuntime(),
    })
    registries.push(registry)
    const next = await s.candidate()
    const access = createRegistryHandleAccess({
      registry,
      groupID: s.groupID,
      scope: s.scopes.base,
      initialEpoch: 1,
      precondition: () => async () => true,
    })
    unconfirmed.failCommit(fault, rollback)
    await expect(access.replace({ next, guard: async () => {} })).rejects.toBe(rollback)
    expect(unconfirmed.faultReached()).toBe(true)
    expect(
      await s.restart().readHandle({ groupID: s.groupID, fn: (handle) => handle.recoveryReceipts }),
    ).toEqual(fault === 'applied' ? [next.joinReceipt] : [])
  },
)

test('a direct save that was applied and rejected leaves a receipt', async () => {
  const s = await setup()
  const next = await s.candidate()
  const stop = s.bobMember.store.intercept('save', (save) => async (params) => {
    stop()
    await save(params)
    throw rollback
  })
  await expect(s.install(next)).rejects.toBe(rollback)
  expect(
    await s.restart().readHandle({ groupID: s.groupID, fn: (handle) => handle.recoveryReceipts }),
  ).toEqual([next.joinReceipt])
})
