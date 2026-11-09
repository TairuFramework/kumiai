import { Buffer } from 'node:buffer'
import { MissingLedgerEntriesError, readCommitEntryIDs } from '@kumiai/mls'
import { encodeLedgerEntries } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { createGroupCrypto } from '../src/crypto.js'
import { guardedReplace } from '../src/index.js'
import { createGroupMLS } from '../src/mls.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import {
  buildRealCommit,
  createRealGroup,
  testGroupMLSDependencies,
  testHandleAccess,
} from './fixtures/real-group.js'

async function fixture(name: string, size = 1, entryLabel?: string) {
  const group = await createRealGroup(size, name)
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing member')
  const access = testHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
  })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access),
    identity: member.identity,
    entrySlot: member.slot,
    entryLabel,
  })
  return { group, member, access, mls }
}

test('standalone simple access preserves the paired crypto custom entry label', async () => {
  const { group, access, member, mls } = await fixture('standalone-custom-label', 1, 'host-entries')
  const commit = await buildRealCommit(group)
  const crypto = createGroupCrypto({ access, entryLabel: 'host-entries' })
  const entries = encodeLedgerEntries([...group.bodies.values()])
  const { sealed } = await crypto.sealEntries(entries)
  await expect(
    crypto.openEntries(sealed),
    'calibrate the paired custom-label crypto',
  ).resolves.toEqual(entries)
  await expect(
    mls.processCommit({ commit, context: { sealedEntries: sealed } }),
    'commit application uses the same custom label',
  ).resolves.toMatchObject({ applied: true, advanced: true })
  expect(member.handle.ledgerTokens).toEqual(expect.arrayContaining([...group.bodies.values()]))
})

test.each(['commit', 'sealedEntries'] as const)(
  'standalone admission detaches Buffer %s before its first await',
  async (field) => {
    const { group, member, mls } = await fixture(`standalone-buffer-${field}`)
    const commit = Buffer.from(await buildRealCommit(group))
    const sealedEntries = Buffer.from(
      await sealDeliveredEntries(member.handle, [...group.bodies.values()]),
    )
    const work = mls.processCommit({ commit, context: { sealedEntries } })
    const admitted = { commit, sealedEntries }
    admitted[field].fill(0)
    await expect(work, 'admitted Buffer bytes survive caller mutation').resolves.toMatchObject({
      applied: true,
      advanced: true,
    })
  },
)

test('a commit opens delivered bodies inside its mutation without another access read', async () => {
  const { group, member, access, mls } = await fixture('owned-real-commit')
  const commit = await buildRealCommit(group)
  expect(readCommitEntryIDs(commit).length).toBeGreaterThan(0)
  const sealedEntries = await sealDeliveredEntries(member.handle, [...group.bodies.values()])
  const read = vi.spyOn(access, 'read')
  const mutate = vi.spyOn(access, 'mutate')
  await expect(mls.processCommit({ commit, context: { sealedEntries } })).resolves.toMatchObject({
    advanced: true,
  })
  expect(read).not.toHaveBeenCalled()
  expect(mutate).toHaveBeenCalledOnce()
})

test('an empty entry list skips derivation', async () => {
  const { group, member, mls } = await fixture('owned-empty', 2)
  const commit = await buildRealCommit(group, { removes: 1 })
  expect(readCommitEntryIDs(commit)).toEqual([])
  const derive = vi.spyOn(member.handle, 'exportSecret')
  await mls.processCommit({ commit, context: { sealedEntries: new Uint8Array([255]) } })
  expect(derive).not.toHaveBeenCalled()
})

test('a changed source epoch refuses the admitted commit without opening its blob', async () => {
  const { group, member, access, mls } = await fixture('owned-epoch-move')
  const commit = await buildRealCommit(group)
  await guardedReplace({ access, next: group.committer.handle })
  const derive = vi.spyOn(member.handle, 'exportSecret')
  const moved = Number(member.handle.epoch)
  await expect(
    mls.processCommit({ commit, context: { sealedEntries: new Uint8Array([255]) } }),
  ).resolves.toEqual({
    applied: false,
    advanced: false,
    epochBefore: moved,
    epochAfter: moved,
  })
  expect(derive).not.toHaveBeenCalled()
})

test('wrong-epoch and non-Commit frames never open entry bodies', async () => {
  const { group, member, access, mls } = await fixture('owned-wrong-epoch')
  const commit = await buildRealCommit(group)
  await guardedReplace({ access, next: group.committer.handle })
  const derive = vi.spyOn(member.handle, 'exportSecret')
  await expect(
    mls.processCommit({ commit, context: { sealedEntries: new Uint8Array([255]) } }),
  ).resolves.toMatchObject({ advanced: false })
  await expect(
    mls.processCommit({
      commit: new Uint8Array([0]),
      context: { sealedEntries: new Uint8Array([255]) },
    }),
  ).resolves.toMatchObject({ advanced: false })
  expect(readCommitEntryIDs(new Uint8Array([0]))).toEqual([])
  expect(derive).not.toHaveBeenCalled()
})

test('private provider faults and missing bodies retain their error boundary', async () => {
  const { group, member, mls } = await fixture('owned-errors')
  const commit = await buildRealCommit(group)
  const sealedEntries = await sealDeliveredEntries(member.handle, [...group.bodies.values()])
  const fault = new Error('blob derivation failed')
  const derive = vi.spyOn(member.handle, 'exportSecret').mockRejectedValueOnce(fault)
  await expect(mls.processCommit({ commit, context: { sealedEntries } })).rejects.toBe(fault)
  derive.mockRestore()
  await expect(mls.processCommit({ commit, context: {} })).rejects.toBeInstanceOf(
    MissingLedgerEntriesError,
  )
  await expect(
    mls.processCommit({
      commit,
      context: {
        sealedEntries: await sealDeliveredEntries(member.handle, ['not-a-token']),
      },
    }),
  ).rejects.toBeInstanceOf(MissingLedgerEntriesError)
  expect(member.handle.epoch).toBe(group.committer.handle.epoch - 1n)
})
