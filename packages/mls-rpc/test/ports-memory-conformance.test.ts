import { encodeClientState } from '@kumiai/mls'
import { decode, encode, mlsMessageDecoder, mlsMessageEncoder, wireformats } from 'ts-mls'
import { expect, test } from 'vitest'

import { createGroupMLS } from '../src/mls.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import {
  buildPortCommit,
  buildPortRotation,
  createPortGroup,
  portAccess,
} from './fixtures/port-group.js'
import { persistedTestAccess, testGroupMLSDependencies } from './fixtures/real-group.js'
import { memoryModel } from './fixtures/sealed-memory-mls.js'
import {
  createTransactionalAccess,
  createTransactionalStore,
} from './fixtures/transactional-access.js'

async function fixture(transactional: boolean) {
  const group = await createPortGroup('double', 1, crypto.randomUUID())
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing memory member')
  const store = createTransactionalStore(member.handle)
  const access = transactional
    ? (await createTransactionalAccess(member, store, {}, 'double')).access
    : portAccess(
        persistedTestAccess(
          {
            handle: () => member.handle,
            adopt: (next) => {
              member.handle = next
            },
          },
          store,
        ),
        'double',
      )
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, store.control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  return { group, member, store, access, mls }
}

for (const transactional of [false, true]) {
  test.each(['group', 'aad', 'sender-data'] as const)(
    `memory commit envelope refuses changed %s before adoption, transactional=${transactional}`,
    async (field) => {
      const f = await fixture(transactional)
      const commit = await buildPortRotation('double', f.group.committer.handle)
      const decoded = decode(mlsMessageDecoder, commit)
      if (decoded?.wireformat !== wireformats.mls_private_message)
        throw new Error('Missing private commit')
      const frame = decoded.privateMessage
      if (field === 'group') frame.groupId = new TextEncoder().encode('another-group')
      if (field === 'aad') frame.authenticatedData = new Uint8Array([1])
      if (field === 'sender-data') frame.encryptedSenderData = new Uint8Array([1])
      const changed = encode(mlsMessageEncoder, decoded)
      const before = f.store.snapshot()
      const source = await f.mls.readRecoverySource()
      let adoptions = 0
      expect(
        await f.mls.processCommit({
          commit: changed,
          context: {
            adoption: () => {
              adoptions++
              return { mutationID: crypto.randomUUID(), changes: {} }
            },
          },
        }),
      ).toMatchObject({ applied: false, advanced: false })
      expect(adoptions).toBe(0)
      expect(f.store.snapshot()).toEqual(before)
      expect(await f.mls.readRecoverySource()).toEqual(source)
      expect(await f.access.read((handle) => memoryModel(handle).epoch())).toBe(
        source.identity?.epoch,
      )
      expect(await f.mls.processCommit({ commit, context: {} })).toMatchObject({
        applied: true,
        advanced: true,
      })
    },
  )
}

test('transactional memory receive rollback preserves stored and live source state', async () => {
  const f = await fixture(true)
  const before = f.store.snapshot()
  const live = await f.access.read((handle) => encodeClientState(handle.state))
  const source = await f.mls.readRecoverySource()
  if (source.identity === null) throw new Error('Missing committed source identity')
  const admission = f.mls.sendAdmission()
  const author = f.group.committer.handle
  const built = await buildPortCommit('double', f.group)
  const context = {
    sealedEntries: await sealDeliveredEntries(author, [...f.group.bodies.values()]),
  }
  const failure = new Error('transaction rolled back')
  f.store.beforeWrite = () => {
    throw failure
  }
  await expect(f.mls.processCommit({ commit: built, context })).rejects.toBe(failure)
  expect(f.store.snapshot()).toEqual(before)
  expect(await f.access.read((handle) => encodeClientState(handle.state))).toEqual(live)
  expect(await f.mls.readRecoverySource()).toEqual(source)
  expect(f.mls.sendAdmission()).toEqual(admission)
  f.store.beforeWrite = undefined
  expect(await f.mls.processCommit({ commit: built, context })).toMatchObject({
    applied: true,
    advanced: true,
  })
  expect(await f.mls.readEpoch()).toBe(source.identity.epoch + 1)
})
