import { expect, onTestFinished, test, vi } from 'vitest'

import type { AnchorSlot } from '../src/anchor.js'
import type { CommitCursor } from '../src/app-outbox.js'
import { RecoveryRequiredError } from '../src/commit.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import {
  buildLedgerCommit,
  type MakeMLSPeerOptions,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'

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

type CrashingPeerParams = { restartOf?: TestPeer; options?: MakeMLSPeerOptions }

function createCrashingPeers() {
  const hub = new DurableFakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x73)
  const stored = createMemoryAppOutbox()
  let blocked = false
  const appOutbox = {
    ...stored,
    putCommitCursor: async (cursor: Parameters<typeof stored.putCommitCursor>[0]) => {
      if (blocked) throw new Error('cursor unavailable')
      await stored.putCommitCursor(cursor)
    },
  }
  const start = ({ restartOf, options }: CrashingPeerParams = {}): TestPeer => {
    const member = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { appOutbox, members: ['alice', 'bob'], ...options, restartOf },
    })
    onTestFinished(async () => {
      await member.peer.dispose()
      await member.peer.drained()
    })
    return member
  }
  const crash = async (member: TestPeer): Promise<void> => {
    await member.peer.dispose()
    await member.peer.drained()
  }
  return {
    hub,
    stored,
    start,
    crash,
    publish: (epoch: number) => publishCommit({ hub, senderDID: 'bob', recoverySecret, epoch }),
    setBlocked: (value: boolean) => {
      blocked = value
    },
  }
}

test('a crash between installing an own commit and saving the cursor does not strand the peer', async () => {
  const { stored, start, crash, setBlocked } = createCrashingPeers()
  const first = start()
  await first.peer.commit({ build: buildLedgerCommit({ member: first, tokens: ['one'] }) })
  expect(await stored.getCommitCursor()).toMatchObject({ epoch: 2 })
  setBlocked(true)
  await expect(
    first.peer.commit({ build: buildLedgerCommit({ member: first, tokens: ['two'] }) }),
  ).rejects.toThrow('cursor unavailable')
  expect(first.mls.epoch()).toBe(3)
  const accepted = await first.journal.get()
  await crash(first)
  const second = start({ restartOf: first })
  await expect(second.peer.catchUpCommits()).rejects.toThrow('cursor unavailable')
  await crash(second)
  setBlocked(false)
  const third = start({ restartOf: second })
  expect(await third.peer.catchUpCommits()).toBe('current')
  expect(await third.journal.get()).toBeNull()
  expect(await stored.getCommitCursor()).toEqual({
    source: 'loopback:test',
    position: accepted?.acceptedAs,
    epoch: 3,
  })
})

test.each(['clean', 'unproven', 'stranded'] as const)(
  'a crash between installing the commit of another member and saving a %s cursor keeps its marks',
  async (mark) => {
    const { stored, start, crash, publish } = createCrashingPeers()
    const first = start()
    await publish(1)
    expect(await first.peer.catchUpCommits()).toBe('current')
    const before = await stored.getCommitCursor()
    if (before == null) throw new Error('Missing cursor')
    const marks = mark === 'clean' ? {} : { [mark]: true as const }
    const held: Array<AnchorSlot> = []
    const save = first.anchorStore.save.bind(first.anchorStore)
    first.anchorStore.save = async (slot) => {
      if (slot.pending != null) held.push(structuredClone(slot))
      await save(slot)
    }
    const { sequenceID } = await publish(2)
    expect(await first.peer.catchUpCommits()).toBe('current')
    expect(first.mls.epoch()).toBe(3)
    await crash(first)
    first.anchorStore.save = save
    const pending = held.at(-1)
    if (pending == null) throw new Error('Missing pending record')
    await save(pending)
    await stored.putCommitCursor({ ...before, ...marks })

    const second = start({ restartOf: first })
    expect(await second.peer.catchUpCommits()).toBe(mark === 'clean' ? 'current' : 'stranded')
    expect(await stored.getCommitCursor()).toEqual(
      mark === 'stranded'
        ? { ...before, stranded: true }
        : { ...before, position: sequenceID, epoch: 3, ...marks },
    )
  },
)

type CreateInterruptedParams = { from?: string | null; cursor?: Partial<CommitCursor> }

async function createInterrupted({ from, cursor }: CreateInterruptedParams = {}) {
  const world = createCrashingPeers()
  const member = world.start()
  await world.publish(1)
  await member.peer.catchUpCommits()
  const before = await world.stored.getCommitCursor()
  if (before == null) throw new Error('Missing cursor')
  const { sequenceID } = await world.publish(2)
  await member.peer.catchUpCommits()
  await world.crash(member)
  const slot = await member.anchorStore.load()
  if (slot == null) throw new Error('Missing anchor slot')
  await member.anchorStore.save({
    ...slot,
    pending: {
      epochBefore: 2,
      epochAfter: 3,
      rosterBefore: ['alice', 'bob'],
      forced: false,
      advance: 'digest',
      cursor: { from: from === undefined ? before.position : from, to: sequenceID },
    },
  })
  const saved: CommitCursor = { ...before, ...cursor }
  await world.stored.putCommitCursor(saved)
  return { ...world, member, saved, sequenceID }
}

test('an interrupted repair is finished by the next start', async () => {
  const { stored, start, crash, setBlocked, member, sequenceID } = await createInterrupted()
  setBlocked(true)
  const second = start({ restartOf: member })
  await expect(second.peer.catchUpCommits()).rejects.toThrow('cursor unavailable')
  expect(await second.anchorStore.load()).toHaveProperty('pending')
  await crash(second)
  setBlocked(false)
  const third = start({ restartOf: second })
  expect(await third.peer.catchUpCommits()).toBe('current')
  expect(await stored.getCommitCursor()).toMatchObject({ position: sequenceID, epoch: 3 })
})

test('a cursor that is not the one before the installed commit stays where it is', async () => {
  const { stored, start, member, saved } = await createInterrupted({ from: '000000000000' })
  const second = start({ restartOf: member })
  expect(await second.peer.catchUpCommits()).toBe('stranded')
  expect(await stored.getCommitCursor()).toEqual({ ...saved, stranded: true })
})

test.each(['read', 'write'] as const)(
  'the same peer finishes the cursor after one failed %s at its start',
  async (failure) => {
    const { stored, start, member, sequenceID } = await createInterrupted()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => {
      vi.useRealTimers()
    })
    let failures = 0
    const fail = () => {
      if (failures++ === 0) throw new Error('storage failed once')
    }
    const appOutbox = {
      ...stored,
      getCommitCursor: async () => {
        if (failure === 'read') fail()
        return await stored.getCommitCursor()
      },
      putCommitCursor: async (cursor: CommitCursor) => {
        if (failure === 'write') fail()
        await stored.putCommitCursor(cursor)
      },
    }
    const second = start({ restartOf: member, options: { appOutbox } })
    await expect(second.peer.catchUpCommits()).rejects.toThrow('storage failed once')
    await vi.advanceTimersByTimeAsync(1000)
    expect(await second.peer.catchUpCommits()).toBe('current')
    expect(await stored.getCommitCursor()).toMatchObject({ position: sequenceID, epoch: 3 })
  },
)

test('a stranded peer still asks for a recovery after its start failed once', async () => {
  const { hub, stored, start, member } = await createInterrupted({
    cursor: { source: 'loopback:other' },
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  let failures = 0
  const appOutbox = {
    ...stored,
    putCommitCursor: async (cursor: CommitCursor) => {
      if (failures++ === 0) throw new Error('storage failed once')
      await stored.putCommitCursor(cursor)
    },
  }
  const requests = () =>
    hub.published.filter(({ payload }) => {
      try {
        return decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.recoveryRequest
      } catch {
        return false
      }
    })
  start({
    restartOf: member,
    options: { appOutbox, recovery: { timeoutMs: 20, deadlineMs: 60, getDelayMs: () => 0 } },
  })
  await vi.advanceTimersByTimeAsync(1000)
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(100)
    expect(requests().length).toBeGreaterThan(0)
  })
})
