import { MissingLedgerEntriesError, readCommitEntryIDs } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { buildRealCommit, createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { guardedReplace } from '../src/index.js'
import { createGroupMLS } from '../src/mls.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

test('a commit resolves entries through access.read without re-entering mutate', async () => {
  const group = await createRealGroup(1, 'pre-resolve-real-commit')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
  })
  const crypto = createGroupCrypto({ access })
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  const commit = await buildRealCommit(group)
  expect(readCommitEntryIDs(commit).length).toBeGreaterThan(0)
  const resolver = vi.fn(async (ids: Array<string>) => {
    await access.read((handle) => handle.epoch)
    const { sealed } = await crypto.sealEntries(new TextEncoder().encode(JSON.stringify(ids)))
    await crypto.openEntries(sealed)
    return await group.resolveLedgerEntries(ids)
  })
  await expect(
    mls.processCommit({
      commit,
      context: {
        senderDID: group.committer.identity.id,
        resolveLedgerEntries: resolver,
      },
    }),
  ).resolves.toMatchObject({ advanced: true })
  expect(resolver).toHaveBeenCalledOnce()
}, 3000)

test('an empty entry list skips the resolver', async () => {
  const group = await createRealGroup(2, 'pre-resolve-empty')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({ handle: () => member.handle, adopt: () => {} })
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  const commit = await buildRealCommit(group, { removes: 1 })
  expect(readCommitEntryIDs(commit)).toEqual([])
  const resolver = vi.fn(group.resolveLedgerEntries)
  await mls.processCommit({
    commit,
    context: {
      senderDID: group.committer.identity.id,
      resolveLedgerEntries: resolver,
    },
  })
  expect(resolver).not.toHaveBeenCalled()
})

test('an epoch move during pre-resolution reports the new epoch without applying the old commit', async () => {
  const group = await createRealGroup(1, 'pre-resolve-epoch-move')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
  })
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  const commit = await buildRealCommit(group)
  const resolver = async (ids: Array<string>) => {
    await guardedReplace({ access, next: group.committer.handle })
    return await group.resolveLedgerEntries(ids)
  }
  const moved = Number(group.committer.handle.epoch)
  await expect(
    mls.processCommit({
      commit,
      context: {
        senderDID: group.committer.identity.id,
        resolveLedgerEntries: resolver,
      },
    }),
  ).resolves.toEqual({ advanced: false, epochBefore: moved, epochAfter: moved })
  expect(member.handle).toBe(group.committer.handle)
})

test('wrong-epoch and non-Commit frames never open entry bodies', async () => {
  const group = await createRealGroup(1, 'pre-resolve-wrong-epoch')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
  })
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  const commit = await buildRealCommit(group)
  const opened = vi.fn(group.resolveLedgerEntries)
  await guardedReplace({ access, next: group.committer.handle })
  await expect(
    mls.processCommit({
      commit,
      context: {
        senderDID: group.committer.identity.id,
        resolveLedgerEntries: opened,
      },
    }),
  ).resolves.toMatchObject({ advanced: false })
  await expect(
    mls.processCommit({
      commit: new Uint8Array([0]),
      context: {
        senderDID: group.committer.identity.id,
        resolveLedgerEntries: opened,
      },
    }),
  ).resolves.toMatchObject({ advanced: false })
  expect(readCommitEntryIDs(new Uint8Array([0]))).toEqual([])
  expect(opened).not.toHaveBeenCalled()
})

test('resolver faults and missing bodies retain their error boundary', async () => {
  const group = await createRealGroup(1, 'pre-resolve-errors')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({ handle: () => member.handle, adopt: () => {} })
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  const commit = await buildRealCommit(group)
  const fault = new Error('blob open failed')
  await expect(
    mls.processCommit({
      commit,
      context: {
        senderDID: group.committer.identity.id,
        resolveLedgerEntries: async () => {
          throw fault
        },
      },
    }),
  ).rejects.toBe(fault)
  await expect(
    mls.processCommit({
      commit,
      context: {
        senderDID: group.committer.identity.id,
        resolveLedgerEntries: async () => [],
      },
    }),
  ).rejects.toBeInstanceOf(MissingLedgerEntriesError)
  // A body whose digest matches no requested ID is absent, not trusted.
  await expect(
    mls.processCommit({
      commit,
      context: {
        senderDID: group.committer.identity.id,
        resolveLedgerEntries: async () => ['not-a-token'],
      },
    }),
  ).rejects.toBeInstanceOf(MissingLedgerEntriesError)
  expect(member.handle.epoch).toBe(group.committer.handle.epoch - 1n)
})
