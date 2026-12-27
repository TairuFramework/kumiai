import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { buildRealCommit, createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { expect, test, vi } from 'vitest'

import { guardedReplace, type HandleAccess, simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS } from '../src/mls.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

test('admission stays synchronous at the old epoch through awaited adoption', async () => {
  const group = await createRealGroup(1, 'admission-adoption')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const epochBefore = Number(member.handle.epoch)
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: async (next) => {
      member.handle = next
      const admissionInsideCallback = await mls.sendAdmission()
      expect(admissionInsideCallback).toEqual({ epoch: epochBefore, admissible: true })
      expect(access.epoch()).toBe(epochBefore)
      expect(confirm).not.toHaveBeenCalled()
    },
  })
  expect(access.settlesReplace).toBeUndefined()
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  expect(access.admission()).toEqual({ epoch: epochBefore, admissible: true })
  await buildRealCommit(group)
  const next = group.committer.handle
  const confirm = vi.spyOn(next, 'confirmAdopted')
  await access.replace({ next, guard: async () => {} })
  expect(confirm).toHaveBeenCalledOnce()
  expect(mls.sendAdmission()).toEqual({ epoch: Number(next.epoch), admissible: true })
  expect(access.epoch()).toBe(mls.sendAdmission().epoch)
})

test('failed adoption neither confirms the candidate nor publishes its snapshots', async () => {
  const group = await createRealGroup(1, 'failed-admission-adoption')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: async () => {
      throw new Error('adoption failed')
    },
  })
  const before = access.admission()
  await buildRealCommit(group)
  const next = group.committer.handle
  const confirm = vi.spyOn(next, 'confirmAdopted')
  await expect(access.replace({ next, guard: async () => {} })).rejects.toThrow('adoption failed')
  expect(access.admission()).toEqual(before)
  expect(access.epoch()).toBe(before.epoch)
  expect(confirm).not.toHaveBeenCalled()
})

test.each(['mutate', 'open'] as const)(
  '%s publishes admission with epoch only at successful completion',
  async (operation) => {
    const group = await createRealGroup(1, `admission-${operation}`)
    const member = group.members[0]
    if (member == null) throw new Error('missing member')
    const access = simpleHandleAccess({ handle: () => member.handle, adopt: () => {} })
    const before = access.admission()
    const commit = await buildRealCommit(group)
    const run = async () => {
      await member.handle.processMessage({ message: commit })
      expect(member.handle.sendAdmission().epoch).toBe(before.epoch + 1)
      expect(access.admission()).toEqual(before)
      expect(access.epoch()).toBe(before.epoch)
    }
    if (operation === 'mutate') await access.mutate(run)
    else await access.open({ fn: run, persistOpened: async () => {} })
    expect(access.admission()).toEqual({ epoch: before.epoch + 1, admissible: true })
    expect(access.epoch()).toBe(access.admission().epoch)
  },
)

test('sendAdmission reads only the published access snapshot', async () => {
  const group = await createRealGroup(1, 'admission-direct-access')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({ handle: () => member.handle, adopt: () => {} })
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  const spies = [
    vi.spyOn(access, 'read'),
    vi.spyOn(access, 'mutate'),
    vi.spyOn(access, 'replace'),
    vi.spyOn(access, 'open'),
  ]
  expect(mls.sendAdmission()).toEqual(member.handle.sendAdmission())
  for (const spy of spies) expect(spy).not.toHaveBeenCalled()
})

test('one access instance serves both ports and publishes replacement after save', async () => {
  const group = await createRealGroup(1, 'shared-handle-access')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const saved = vi.fn()
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
    persist: saved,
  })
  const crypto = createGroupCrypto({ access })
  const mls = createGroupMLS({ access, identity: member.identity, entrySlot: member.slot })
  expect(crypto.epoch()).toBe(Number(member.handle.epoch))
  expect(await mls.rosterEntries()).toContainEqual(
    expect.objectContaining({ did: member.identity.id }),
  )
  await buildRealCommit(group)
  const next = group.committer.handle
  await access.replace({ next, guard: async () => {} })
  expect(saved).toHaveBeenCalledWith(next)
  expect(member.handle).toBe(next)
  expect(crypto.epoch()).toBe(Number(next.epoch))
})

test('read holds access until its callback settles', async () => {
  const group = await createRealGroup(1, 'access-read-lifetime')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const access = simpleHandleAccess({ handle: () => member.handle, adopt: () => {} })
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const reading = access.read(async (handle) => {
    await held
    return handle.epoch
  })
  const entered = vi.fn()
  const second = access.read((handle) => {
    entered()
    return handle.epoch
  })
  await Promise.resolve()
  expect(entered).not.toHaveBeenCalled()
  release()
  await reading
  await second
  expect(entered).toHaveBeenCalledOnce()
})

test('mutate saves once at the library boundary and publishes only a successful save', async () => {
  const group = await createRealGroup(1, 'access-mutate-save')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const saved = vi.fn()
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: () => {},
    persist: saved,
  })
  await access.mutate(async (handle, persist) => {
    await persist(handle)
  })
  expect(saved).toHaveBeenCalledOnce()
  await access.mutate(async () => {})
  expect(saved).toHaveBeenCalledTimes(2)
  saved.mockRejectedValueOnce(new Error('disk failed'))
  await expect(access.mutate(async () => {})).rejects.toThrow('disk failed')
  expect(access.epoch()).toBe(Number(member.handle.epoch))
})

test('replace saves before adoption and open passes through the staged writer', async () => {
  const group = await createRealGroup(1, 'access-replace-order')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const old = member.handle
  await buildRealCommit(group)
  const next = group.committer.handle
  let finish!: () => void
  const waiting = new Promise<void>((resolve) => {
    finish = resolve
  })
  const persist = vi.fn(async () => {
    await waiting
  })
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (handle) => {
      member.handle = handle
    },
    persist,
  })
  const replacement = access.replace({ next, guard: async () => {} })
  await Promise.resolve()
  expect(member.handle).toBe(old)
  expect(access.epoch()).toBe(Number(old.epoch))
  finish()
  await replacement
  expect(member.handle).toBe(next)
  expect(access.epoch()).toBe(Number(next.epoch))
  const record = {
    frame: { id: 'one', topicID: 'topic', protocol: 'chat', segment: 1, position: '1' },
    payload: new Uint8Array(),
    senderDID: member.identity.id,
  }
  const writer = vi.fn()
  await access.open({
    fn: async (handle, persistOpened) => {
      expect(handle).toBe(next)
      await persistOpened(new Uint8Array([1]), record)
    },
    persistOpened: writer,
  })
  expect(writer).toHaveBeenCalledWith(new Uint8Array([1]), record)
  expect(persist).toHaveBeenCalledOnce()
})

test('a throwing guard aborts replacement before persistence', async () => {
  const group = await createRealGroup(1, 'guard-aborts')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const before = member.handle
  const persist = vi.fn()
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
    persist,
  })
  await buildRealCommit(group)
  await expect(
    access.replace({
      next: group.committer.handle,
      guard: () => {
        throw new Error('stale')
      },
    }),
  ).rejects.toThrow('stale')
  expect(persist).not.toHaveBeenCalled()
  expect(member.handle).toBe(before)
})

test('guardedReplace refuses an access implementation that skips the guard', async () => {
  const group = await createRealGroup(1, 'guard-skipped')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const inner = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
  })
  const skipping: HandleAccess = {
    ...inner,
    replace: ({ next }) => inner.replace({ next, guard: async () => {} }),
  }
  await buildRealCommit(group)
  await expect(guardedReplace({ access: skipping, next: group.committer.handle })).rejects.toThrow(
    'HandleAccess.replace did not run its guard',
  )
})

test('the simple access keeps earlier receipts without a committed reader', async () => {
  const group = await createRealGroup(1, 'simple-receipts')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const receipts = [new Uint8Array(32).fill(7)]
  member.handle.retainRecoveryReceipts(receipts)
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
    persist: (handle) => {
      expect(handle.recoveryReceipts).toEqual(receipts)
    },
  })
  expect(access.readCommitted).toBeUndefined()
  const replacement = group.committer.handle.clone()
  await access.replace({ next: replacement, guard: async () => {} })
  expect(member.handle.recoveryReceipts).toEqual(receipts)
  await access.mutate(async (held, persist) => {
    const next = held.clone()
    next.retainRecoveryReceipts([])
    await persist(next)
  })
})
