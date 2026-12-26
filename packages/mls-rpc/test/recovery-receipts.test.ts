import {
  commitLedgerEntries,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  ledgerEntryDigest,
  readGroupStateSummary,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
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
  const candidate = async (source?: GroupHandle, creator = false) => {
    const joining = creator ? s.group.real.committer : member
    const helper =
      source ?? (await s.aliceRegistry.readHandle({ groupID: s.groupID, fn: (handle) => handle }))
    const joined = await joinGroupExternal({
      identity: joining.identity,
      credential: joining.handle.credential,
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

test('a failed seed leaves the caller unchanged before a new membership is seeded', async () => {
  const s = await setup()
  const installed = await s.candidate()
  await s.install(installed)
  const replacement = await restoreGroupState({
    serialized: serializeGroupState(await s.candidate(installed)),
    resolveControllerChain: fixtureResolveControllerChain,
  })
  replacement.retainRecoveryReceipts([])
  const before = serializeGroupState(replacement)
  const stop = s.bobMember.store.intercept('save', () => async () => {
    throw rollback
  })
  await expect(
    s.bobRegistry.seed({
      groupID: s.groupID,
      handle: replacement,
      scope: s.scopes.base,
      replace: true,
    }),
  ).rejects.toBe(rollback)
  stop()
  expect(serializeGroupState(replacement)).toEqual(before)
  await s.bobRegistry.deleteHandle({ groupID: s.groupID, scope: s.scopes.base })
  await s.bobRegistry.seed({ groupID: s.groupID, handle: replacement, scope: s.scopes.base })
  expect((await s.stored()).recoveryReceipts).toEqual([])
})

test.each([false, true])(
  'adoptHandle identifies recovery at an equal epoch: previously recovered %s',
  async (recovered) => {
    const s = await setup()
    const source = await s.aliceRegistry.readHandle({ groupID: s.groupID, fn: (held) => held })
    if (recovered)
      await s.aliceRegistry.replaceHandle({
        groupID: s.groupID,
        handle: await s.candidate(source, true),
        scope: s.aliceMember.world.scopes.base,
      })
    const next = await s.candidate(source, true)
    const seen: Array<boolean> = []
    const access = createRegistryHandleAccess({
      registry: s.aliceRegistry,
      groupID: s.groupID,
      scope: s.aliceMember.world.scopes.base,
      initialEpoch: 1,
      adoptHandle: async ({ handle, guard, precondition }) => {
        seen.push(handle.joinReceipt != null)
        await s.aliceRegistry.replaceHandle({
          groupID: s.groupID,
          handle,
          scope: s.aliceMember.world.scopes.base,
          guard,
          precondition,
        })
      },
    })
    if (recovered) expect(next.epoch).toBe(await access.read((held) => held.epoch))
    await access.replace({ next, guard: async () => {} })
    const held = await access.read((handle) => handle)
    const member = s.group.real.committer
    if (member == null) throw new Error('Missing member')
    const token = await signLedgerEntry({
      identity: member.identity,
      entry: { type: 'app.receipt', groupID: s.groupID, subject: member.identity.id, value: true },
    })
    s.group.real.bodies.set(ledgerEntryDigest(token), token)
    const built = await commitLedgerEntries({
      group: held,
      identity: member.identity,
      tokens: [token],
    })
    expect(built.newGroup.joinReceipt).toBeNull()
    expect(built.newGroup.recoveryReceipts).toEqual(held.recoveryReceipts)
    await access.replace({ next: built.newGroup, guard: async () => {} })
    expect(seen).toEqual([true, false])
  },
)

test.each(['applied', 'rolled back'] as const)(
  'a seed with an unacknowledged %s save leaves its caller unchanged',
  async (outcome) => {
    const s = await setup()
    const installed = await s.candidate()
    await s.install(installed)
    const next = await restoreGroupState({
      serialized: serializeGroupState(await s.candidate(installed)),
      resolveControllerChain: fixtureResolveControllerChain,
    })
    next.retainRecoveryReceipts([])
    const before = serializeGroupState(next)
    const unconfirmed = createUnconfirmedScopes(s.scopes)
    const registry = new GroupHandleRegistry({
      scopes: unconfirmed.scopes,
      runtime: createRuntime(),
    })
    registries.push(registry)
    unconfirmed.failCommit(outcome, rollback)
    await expect(
      registry.seed({ groupID: s.groupID, handle: next, scope: s.scopes.base, replace: true }),
    ).rejects.toBe(rollback)
    expect(unconfirmed.faultReached()).toBe(true)
    expect(serializeGroupState(next)).toEqual(before)
    expect((await s.stored()).recoveryReceipts).toEqual([installed.joinReceipt])
  },
)

test.each([false, true])(
  'a new membership keeps only its own join receipt: recovery %s',
  async (recovery) => {
    const s = await setup()
    const installed = await s.candidate()
    await s.install(installed)
    const next = await s.candidate(installed)
    next.retainRecoveryReceipts(installed.recoveryReceipts)
    const fresh = recovery
      ? next
      : await restoreGroupState({
          serialized: serializeGroupState(next),
          resolveControllerChain: fixtureResolveControllerChain,
        })
    await s.bobRegistry.deleteHandle({ groupID: s.groupID, scope: s.scopes.base })
    await s.bobRegistry.seed({ groupID: s.groupID, handle: fresh, scope: s.scopes.base })
    expect((await s.stored()).recoveryReceipts).toEqual(recovery ? [next.joinReceipt] : [])
  },
)

test.each([false, true])(
  'seed receipts survive later changes and rollback: clone %s',
  async (clone) => {
    for (const outcome of ['committed', 'rollback', 'applied', 'rolled back'] as const) {
      const s = await setup()
      const installed = await s.candidate()
      await s.install(installed)
      const next = await restoreGroupState({
        serialized: serializeGroupState(await s.candidate(installed)),
        resolveControllerChain: fixtureResolveControllerChain,
      })
      next.retainRecoveryReceipts([])
      const before = serializeGroupState(next)
      const unconfirmed = createUnconfirmedScopes(s.scopes)
      const registry = new GroupHandleRegistry({
        scopes: unconfirmed.scopes,
        runtime: createRuntime(),
      })
      registries.push(registry)
      if (outcome === 'applied' || outcome === 'rolled back')
        unconfirmed.failCommit(outcome, rollback)
      const transaction = unconfirmed.scopes.withTransaction(s.scopes.base, async (scope) => {
        await registry.seed({ groupID: s.groupID, handle: next, scope, replace: true })
        for (let index = 0; index < 2; index++) {
          await registry.withHandleReplacing({
            groupID: s.groupID,
            scope,
            fn: async (handle) => {
              expect(handle.recoveryReceipts).toEqual([installed.joinReceipt])
              return { updated: clone ? handle.clone() : handle, result: undefined }
            },
          })
        }
        const row = await (await s.scopes.store(scope)).get(s.groupID)
        if (row == null || row.deleted) throw new Error('Missing row')
        expect(readGroupStateSummary(row.serialized).recoveryReceipts).toEqual([
          installed.joinReceipt,
        ])
        if (outcome === 'rollback') throw rollback
      })
      if (outcome === 'committed') {
        await transaction
        expect(next.recoveryReceipts).toEqual([installed.joinReceipt])
      } else {
        await expect(transaction).rejects.toBe(rollback)
        expect(serializeGroupState(next)).toEqual(before)
      }
      if (outcome === 'applied' || outcome === 'rolled back')
        expect(unconfirmed.faultReached()).toBe(true)
      const stored = await s.stored()
      expect(stored.recoveryReceipts).toEqual([installed.joinReceipt])
      expect(stored.epoch).toBe(
        outcome === 'committed' || outcome === 'applied' ? next.epoch : installed.epoch,
      )
    }
  },
)
