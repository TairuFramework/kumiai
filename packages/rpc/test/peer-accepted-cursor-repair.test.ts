import { expect, onTestFinished, test, vi } from 'vitest'

import { RecoveryRequiredError } from '../src/commit.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

test('accepted replay finishes after repeated interrupted cursor saves and durable reopen', async () => {
  const hub = new DurableFakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x71)
  const stored = createMemoryAppOutbox()
  let blocked = false
  const appOutbox = {
    ...stored,
    putCommitCursor: async (cursor: Parameters<typeof stored.putCommitCursor>[0]) => {
      if (blocked) throw new Error('cursor unavailable')
      await stored.putCommitCursor(cursor)
    },
  }
  let current = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret,
    options: { appOutbox },
  })
  try {
    await current.peer.replay()
    blocked = true
    await expect(
      current.peer.commit({ build: buildLedgerCommit({ member: current, tokens: ['entry'] }) }),
    ).rejects.toThrow('cursor unavailable')
    const accepted = await current.journal.get()
    expect(accepted?.acceptedAs).toBeDefined()
    expect(await stored.getCommitCursor()).toBeNull()
    await current.peer.dispose()
    await current.peer.drained()
    current = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { restartOf: current, appOutbox },
    })
    await expect(current.peer.replay()).rejects.toThrow('cursor unavailable')
    expect(await current.journal.get()).toEqual(accepted)
    expect((await current.anchorStore.load())?.pending).toBeUndefined()
    await current.peer.dispose()
    await current.peer.drained()
    blocked = false
    current = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { restartOf: current, appOutbox },
    })
    await current.peer.replay()
    expect(await current.journal.get()).toBeNull()
    expect(await stored.getCommitCursor()).toMatchObject({
      position: accepted?.acceptedAs,
      epoch: 2,
    })
  } finally {
    await current.peer.dispose()
    await current.peer.drained()
  }
})

test('an ambiguous same-epoch pending advance without an accepted journal still requires recovery', async () => {
  const hub = new DurableFakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x72)
  let current = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
  try {
    await current.peer.replay()
    await current.peer.dispose()
    await current.peer.drained()
    const slot = await current.anchorStore.load()
    if (slot == null) throw new Error('Missing anchor slot')
    const pending = {
      epochBefore: 1,
      epochAfter: 1,
      rosterBefore: ['alice'],
      forced: false,
      advance: 'unrelated-advance',
    }
    await current.anchorStore.save({ ...slot, pending })
    current = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { restartOf: current },
    })
    await current.peer.replay()
    expect(await current.journal.get()).toBeNull()
    await expect(
      current.peer.commit({ build: buildLedgerCommit({ member: current, tokens: ['entry'] }) }),
    ).rejects.toBeInstanceOf(RecoveryRequiredError)
    expect((await current.anchorStore.load())?.pending).toEqual(pending)
    expect(current.mls.epoch()).toBe(1)
  } finally {
    await current.peer.dispose()
    await current.peer.drained()
  }
})

test('an app entry queued after an accepted replay that only saves the cursor is delivered', async () => {
  const hub = new DurableFakeHub()
  const stored = createMemoryAppOutbox()
  let blocked = false
  const appOutbox = {
    ...stored,
    putCommitCursor: async (cursor: Parameters<typeof stored.putCommitCursor>[0]) => {
      if (blocked) throw new Error('cursor unavailable')
      await stored.putCommitCursor(cursor)
    },
  }
  const member = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(0x72),
    options: { appOutbox },
  })
  onTestFinished(async () => {
    await member.peer.dispose()
    await member.peer.drained()
  })
  await member.peer.replay()
  blocked = true
  await expect(
    member.peer.commit({ build: buildLedgerCommit({ member, tokens: ['entry'] }) }),
  ).rejects.toThrow('cursor unavailable')
  expect(member.mls.epoch()).toBe(2)
  blocked = false
  await member.peer.replay()
  expect(await member.journal.get()).toBeNull()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  await member.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after' } })
  for (let pass = 0; pass < 50 && (await stored.list()).length > 0; pass++)
    await vi.advanceTimersByTimeAsync(1000)
  expect(await stored.list()).toHaveLength(0)
})
