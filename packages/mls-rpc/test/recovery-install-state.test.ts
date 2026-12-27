import {
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  readGroupStateSummary,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  type GroupHandleRegistry,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test } from 'vitest'

import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createRegistryCryptoGroup, type RegistryCryptoGroup } from './fixtures/registry-world.js'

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
  const port = (registry = s.bobRegistry) =>
    createGroupMLS({
      access: access(registry),
      identity: member.identity,
      entrySlot: member.slot,
    })
  const query = (handle: GroupHandle) => {
    const receipt = handle.joinReceipt
    if (receipt == null) throw new Error('missing receipt')
    return { commitDigest: toB64U(receipt), epoch: Number(handle.epoch), label: 'receipt-test' }
  }
  return { ...s, scopes, access, candidate, stored, install, commits, port, query }
}

test('a rolled back state in the cache is absent', async () => {
  const s = await setup()
  const reader = s.restart()
  const next = await s.candidate()
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (tx) => {
      await s.install(next, s.bobRegistry, tx)
      await reader.readHandle({ groupID: s.groupID, scope: tx, fn: (handle) => handle.epoch })
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await reader.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })).toBe(
    next.epoch,
  )
  expect(await s.port(reader).recoveryInstallState(s.query(next))).toEqual({
    kind: 'absent',
    isCertain: true,
  })
})

test('another recovery at the same epoch overtakes', async () => {
  const s = await setup()
  const a = await s.candidate()
  await s.install(a)
  await s.install(await s.candidate())
  expect(await s.port().recoveryInstallState(s.query(a))).toEqual({ kind: 'overtaken' })
})

test('an unreadable or missing state rejects', async () => {
  const s = await setup()
  const next = await s.candidate()
  const stop = s.bobMember.store.intercept('get', () => async () => {
    throw rollback
  })
  await expect(s.port().recoveryInstallState(s.query(next))).rejects.toBe(rollback)
  stop()
  await s.bobRegistry.deleteHandle({ groupID: s.groupID, scope: s.scopes.base })
  await expect(s.port().recoveryInstallState(s.query(next))).rejects.toMatchObject({
    reason: 'GROUP_MLS_STATE_MISSING',
  })
})

test('the exported secret is that of the crypto port', async () => {
  const s = await setup()
  const next = await s.candidate()
  await s.install(next)
  const query = s.query(next)
  const answer = await s.port().recoveryInstallState(query)
  expect(answer.kind).toBe('current')
  if (answer.kind !== 'current') throw new Error('missing install')
  expect(answer.exported).toEqual(
    await createGroupCrypto({ access: s.access() }).exportSecret({ label: query.label }),
  )
  expect(answer.exported).toEqual(
    await createRegistryGroupCrypto({
      registry: s.bobRegistry,
      groupID: s.groupID,
      initialEpoch: 1,
      runtime: createRuntime(),
    }).exportSecret({ label: query.label }),
  )
  for (const label of ['kumiai/ledger-entries/v1', 'kumiai/hub-epoch-key/v1', 'kumiai/tunnel/test'])
    await expect(s.port().recoveryInstallState({ ...query, label })).rejects.toThrow('reserved')
})

test.each(['ordinary commit', 'same epoch recovery'] as const)(
  'the answer and its secret come from one state: %s',
  async (kind) => {
    const s = await setup()
    const first = await s.candidate()
    await s.install(first)
    const query = s.query(first)
    const expected = await first.exportSecret({ label: query.label, context: new Uint8Array() })
    const read = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const stop = s.bobMember.store.intercept('get', (next, scope) => async (groupID) => {
      const row = await next(groupID)
      if (scope === s.scopes.base) {
        stop()
        read.resolve()
        await release.promise
      }
      return row
    })
    const answer = s.port().recoveryInstallState(query)
    await read.promise
    if (kind === 'same epoch recovery') await s.install(await s.candidate(), s.restart())
    else {
      const commit = s.commits.get(first)
      if (commit == null) throw new Error('missing recovery commit')
      await s.aliceRegistry.withHandle({
        groupID: s.groupID,
        scope: s.aliceMember.world.scopes.base,
        fn: (handle) => handle.processMessage({ message: commit }),
      })
      await s.process(s.restart(), (await s.invite()).commitMessage)
    }
    await s.bobRegistry.reload(s.groupID).dropped
    await s.bobRegistry.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })
    release.resolve()
    expect(await answer).toEqual({
      kind: 'current',
      exported: { secret: expected, epoch: query.epoch },
    })
    expect(await s.port().recoveryInstallState(query)).toEqual({ kind: 'overtaken' })
    expect(
      await s
        .access()
        .readCommitted?.((handle) =>
          handle.exportSecret({ label: query.label, context: new Uint8Array() }),
        ),
    ).not.toEqual(expected)
  },
)

test.each([15, 16])(
  'a removed receipt is not certainly absent: %s further installs',
  async (count) => {
    const s = await setup()
    const first = await s.candidate()
    await s.install(first)
    for (let index = 0; index < count; index++) await s.install(await s.candidate())
    expect(await s.port().recoveryInstallState(s.query(first))).toEqual(
      count === 16 ? { kind: 'absent', isCertain: false } : { kind: 'overtaken' },
    )
  },
)

test('a committed read keeps the access method receiver', async () => {
  const s = await setup()
  const next = await s.candidate()
  await s.install(next)
  const original = s.access()
  const read = original.readCommitted
  if (read == null) throw new Error('Missing committed reader')
  const access = {
    ...original,
    readCommitted<TValue>(fn: (handle: GroupHandle) => TValue | Promise<TValue>): Promise<TValue> {
      expect(this).toBe(access)
      return read(fn)
    },
  }
  const member = s.group.real.members[0]
  if (member == null) throw new Error('Missing member')
  const port = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  const result = await port.recoveryInstallState(s.query(next))
  expect(result.kind).toBe('current')
  if (result.kind === 'current') result.exported.secret.fill(0)
})
