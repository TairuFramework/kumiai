import {
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  readGroupStateSummary,
} from '@kumiai/mls'
import {
  createGroupMLS,
  createRegistryHandleAccess,
  type GroupHandleRegistry,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { toB64U } from '@sozai/codec'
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

test('a rolled back state does not turn down a usable reply', async () => {
  const s = await setup()
  const reader = s.restart()
  const original = await s.aliceRegistry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const a = await s.candidate(original)
  const b = await s.candidate(a)
  await expect(
    s.scopes.withTransaction(s.scopes.base, async (tx) => {
      await s.install(a, s.bobRegistry, tx)
      await s.install(b, s.bobRegistry, tx)
      expect(
        await reader.readHandle({ groupID: s.groupID, scope: tx, fn: (handle) => handle.epoch }),
      ).toBe(3n)
      throw rollback
    }),
  ).rejects.toBe(rollback)
  expect(await reader.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })).toBe(3n)
  const requester = s.port(reader)
  const responder = createGroupMLS({
    access: simpleHandleAccess({ handle: () => original, adopt: () => {} }),
    identity: s.alice,
    entrySlot: s.group.real.committer.slot,
  })
  expect(await requester.prepareRecovery()).toBe('ready')
  const request = await requester.createRecoveryRequest({
    purpose: 'rejoin',
    requestID: 'usable-after-rollback',
  })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID: 'usable-after-rollback',
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('No usable candidate')
  expect(pending.epoch).toBe(2)
  await pending.onAccepted()
  expect((await s.stored()).epoch).toBe(2n)
})

test('a reply below the lowest epoch gives no candidate', async () => {
  const s = await setup()
  const next = await s.candidate()
  await s.install(await s.candidate(next))
  const requester = s.port()
  const responder = createGroupMLS({
    access: createRegistryHandleAccess({
      registry: s.aliceRegistry,
      groupID: s.groupID,
      scope: s.aliceMember.world.scopes.base,
      initialEpoch: 1,
    }),
    identity: s.alice,
    entrySlot: s.group.real.committer.slot,
  })
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID: 'behind' })
  expect(
    await requester.applyRecovery({
      sealed: await responder.sealGroupInfo(request),
      requestID: 'behind',
    }),
  ).toBeNull()
})

test('a reply for the lowest epoch gives a candidate', async () => {
  const s = await setup()
  await s.install(await s.candidate())
  const requester = s.port()
  const responder = createGroupMLS({
    access: createRegistryHandleAccess({
      registry: s.aliceRegistry,
      groupID: s.groupID,
      scope: s.aliceMember.world.scopes.base,
      initialEpoch: 1,
    }),
    identity: s.alice,
    entrySlot: s.group.real.committer.slot,
  })
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID: 'equal' })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID: 'equal',
  })
  expect(pending).toMatchObject({ epoch: 2 })
  if (pending != null && !('renewalRequired' in pending)) pending.onDiscarded()
})
