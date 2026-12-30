import { createCrashingStorage } from '@kumiai/device-testing'
import { ledgerEntryDigest, REMOVAL_ENTRY_TYPE } from '@kumiai/mls'
import { decodeOwedIntent, encodeOwedIntent, type GroupPeerCommitParams } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { encodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { createRemovalNotes } from '../src/removal-notes.js'
import { buildRequiredCommit } from './fixtures/commit.js'
import { active, createTeam, groupOf, nextURL, type Team, waitFor } from './fixtures/team.js'

const noteOf = (f: Team) =>
  f.manager.sign(f.groupID, {
    type: REMOVAL_ENTRY_TYPE,
    subject: f.member.did,
    value: 'removed',
  })
const entryOf = (f: Team, value: string) =>
  f.manager.sign(f.groupID, { type: 'example', subject: f.manager.identity.id, value })

async function loseRemoval(f: Team, name: string) {
  const note = await noteOf(f)
  const entry = await entryOf(f, name)
  const { serialized } = await f.manager.stored(f.groupID)
  const { recoveryJournal } = await f.manager.ports(f.groupID)
  await recoveryJournal.putIntent(
    encodeOwedIntent({ owed: [note, entry], awaitingBootstrap: null }),
  )
  await f.manager.write(f.groupID, {
    receipts: [
      {
        publishID: name,
        outcome: 'lost',
        kind: 'remove',
        bodies: [note],
        journal: encodeCommitRecord({
          kind: 'remove',
          candidate: serialized,
          added: [],
          removed: [f.member.did],
        }),
      },
    ],
  })
  const owed = async () => {
    const bytes = await recoveryJournal.getIntent()
    return bytes == null ? [] : (decodeOwedIntent(bytes).owed ?? [])
  }
  return { note, entry, owed }
}
const receiptsOf = async (f: Team) => (await f.manager.read(f.groupID)).receipts
const isSettled = (f: Team, owed: () => Promise<Array<string>>) =>
  waitFor(async () => {
    expect(await receiptsOf(f)).toEqual([])
    expect(await owed()).toEqual([])
  })
const digestsOf = async (f: Team) =>
  (await f.creator.group.snapshot()).ledger.map(({ token }) => ledgerEntryDigest(token))

test('a lost removal is reported once and its note is never written alone', async () => {
  const f = await createTeam()
  await f.manager.device.dispose()
  const { note, entry, owed } = await loseRemoval(f, 'lost')
  const device = await f.manager.open()
  await active(groupOf(device, f.groupID))
  await isSettled(f, owed)
  await device.dispose()
  const again = groupOf(await f.manager.open(), f.groupID)
  await active(again)
  expect(f.manager.lost).toMatchObject([
    { publishID: 'lost', kind: 'remove', removed: [f.member.did] },
  ])
  await waitFor(async () => expect(await digestsOf(f)).toContain(ledgerEntryDigest(entry)))
  expect(await digestsOf(f)).not.toContain(ledgerEntryDigest(note))
  expect(f.member.group.status).toBe('active')
}, 60_000)

test('a crash at every write of a lost removal reports it once', async () => {
  const f = await createTeam()
  await f.manager.device.dispose()
  let releases = 0
  for (let write = 1; ; write++) {
    const name = `lost-${write}`
    const { note, entry, owed } = await loseRemoval(f, name)
    const crash = createCrashingStorage(f.manager.base)
    crash.crashAfter(write)
    const crashed = () =>
      crash.storage.device(crash.storage.base).then(
        () => false,
        () => true,
      )
    const opened = await f.manager.open({ storage: crash.storage }).catch(() => null)
    await waitFor(async () => {
      if (await crashed()) return
      expect(await receiptsOf(f)).toEqual([])
      expect(await owed()).toEqual([])
      expect(opened?.group(f.groupID)?.health().activation).toBe('active')
    })
    const isCrashed = await crashed()
    await opened?.dispose().catch(() => {})
    const left = (await receiptsOf(f)).map(({ publishID }) => publishID)
    if ((await owed()).includes(note)) {
      releases++
      expect(left).toContain(name)
      expect(f.manager.lost.map(({ publishID }) => publishID)).not.toContain(name)
    }
    const device = await f.manager.open()
    await active(groupOf(device, f.groupID))
    await isSettled(f, owed)
    await device.dispose()
    expect(f.manager.lost.filter(({ kind }) => kind === 'remove').at(-1)?.publishID).toBe(name)
    expect(f.manager.lost).toHaveLength(write)
    await waitFor(async () => expect(await digestsOf(f)).toContain(ledgerEntryDigest(entry)))
    expect(await digestsOf(f)).not.toContain(ledgerEntryDigest(note))
    if (!isCrashed) {
      expect(releases).toBeGreaterThan(0)
      expect(write).toBeGreaterThan(5)
      return
    }
  }
}, 240_000)

test('a note is kept until its release is saved', async () => {
  const f = await createTeam()
  const note = await noteOf(f)
  const entry = await entryOf(f, 'other')
  const notes = createRemovalNotes({
    creatorManaged: true,
    controlled: false,
    ownDID: f.manager.identity.id,
  })
  expect(await notes.withhold([note, entry])).toEqual({ resent: [entry], hubs: [], leaves: [] })
  const releaseReenact = vi.fn(async (_tokens: Array<string>) => {})
  releaseReenact.mockRejectedValueOnce(new Error('disk full'))
  await expect(notes.release({ releaseReenact })).rejects.toThrow('disk full')
  await notes.release({ releaseReenact })
  await notes.release({ releaseReenact })
  expect(releaseReenact.mock.calls).toEqual([[[note]], [[note]]])
  const ordinary = createRemovalNotes({
    creatorManaged: false,
    controlled: false,
    ownDID: f.manager.identity.id,
  })
  expect(await ordinary.withhold([note, entry])).toEqual({
    resent: [note, entry],
    hubs: [],
    leaves: [],
  })
}, 60_000)

async function openCommits(f: Team, creatorManaged: boolean) {
  const storage = f.manager.base
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  await registry.snapshot(f.groupID)
  const events: Array<string> = []
  let published = 0
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.manager.identity,
      runtime,
      storage,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (_tx, { publishID }) => {
          events.push(publishID)
        },
      },
    },
    registry,
    groupID: f.groupID,
    creatorManaged,
  })
  commits.events.on('proofChecked', ({ state }) => {
    events.push(state)
  })
  const publish = async (build: GroupPeerCommitParams['build']): Promise<Array<string>> => {
    const { commit, bodies, tokens, kind, journal, onAccepted } = await buildRequiredCommit(build)
    const publishID = `commit-${++published}`
    const entry = { commit, bodies, tokens, kind, journal }
    const epoch = registry.registry.groupEpoch(f.groupID) ?? 0
    await commits.journal.put({ ...entry, publishID, expectedHead: null, epoch })
    await commits.journal.markAccepted({ publishID, sequenceID: '000000000009' })
    await onAccepted()
    await commits.journal.clear({ publishID, outcome: 'installed' })
    return bodies
  }
  return { commits, registry, events, publish }
}

test.each([
  ['replay', false],
  ['recover', false],
  ['leave', false],
  ['commit', false],
  ['commit', true],
] as const)(
  'a note that %s returns is released and never written again (alone: %s)',
  async (path, isAlone) => {
    const f = await createTeam()
    await f.manager.device.dispose()
    const { note, entry } = await loseRemoval(f, 'lost')
    const { commits, registry, events, publish } = await openCommits(f, true)
    const result = { advanced: true, reenact: isAlone ? [note] : [note, entry] }
    const written: Array<Array<string>> = []
    const peer = {
      catchUpCommits: async () => 'current' as const,
      replay: async () => result,
      recover: async () => result,
      leaveLog: async () => result,
      releaseReenact: async (tokens: Array<string>) => {
        if (tokens.includes(note)) events.push('note')
      },
      commit: async ({ build }: GroupPeerCommitParams) => {
        written.push(await publish(build))
        return path === 'commit' && written.length === 1 ? { reenact: result.reenact } : {}
      },
    }
    if (path === 'replay') await commits.replay(peer)
    if (path === 'recover') await commits.recover(peer, () => true)
    if (path === 'leave') {
      await commits.leaveLog({ peer, read: false })
      await commits.settle()
    }
    if (path === 'commit') await commits.commitLedger(peer, { tokens: [await entryOf(f, 'mine')] })
    const settled = events.filter((event) => event !== 'current')
    expect(settled.slice(0, 2)).toEqual(path === 'commit' ? ['lost', 'note'] : ['note', 'lost'])
    expect(settled).toHaveLength(path === 'leave' ? 3 : 2)
    const proofs = path === 'replay' || path === 'recover' ? ['current'] : []
    expect(events.filter((event) => event === 'current')).toEqual(proofs)
    if (proofs.length > 0) expect(events.at(-1)).toBe('current')
    expect(written.flat()).not.toContain(note)
    if (path !== 'leave' && !isAlone) expect(written.flat()).toContain(entry)
    await registry.registry.dispose()
  },
  60_000,
)

test('a note owed when the group moves to another hub is dropped', async () => {
  const f = await createTeam()
  await f.manager.device.dispose()
  const { note, entry, owed } = await loseRemoval(f, 'lost')
  await f.creator.group.setHub({ hub: nextURL })
  const group = groupOf(await f.manager.open(), f.groupID)
  await waitFor(() => expect(group.hubURL).toBe(nextURL))
  await active(group)
  await isSettled(f, owed)
  expect(f.manager.lost.map(({ publishID }) => publishID)).toEqual(['lost'])
  await waitFor(async () => expect(await digestsOf(f)).toContain(ledgerEntryDigest(entry)))
  expect(await digestsOf(f)).not.toContain(ledgerEntryDigest(note))
}, 60_000)

test('an ordinary group commits with an unproven cursor and reports no proof', async () => {
  const f = await createTeam({ creatorManaged: false })
  await f.manager.device.dispose()
  const { appOutbox } = await f.manager.ports(f.groupID)
  const cursor = await appOutbox.getCommitCursor()
  if (cursor == null) throw new Error('Missing cursor')
  await appOutbox.putCommitCursor({ ...cursor, unproven: true })
  const { commits, registry, events, publish } = await openCommits(f, false)
  const written: Array<Array<string>> = []
  const result = { advanced: true, reenact: [] }
  const peer = {
    catchUpCommits: async () => {
      throw new Error('Unexpected catch-up of an ordinary group')
    },
    replay: async () => result,
    recover: async () => result,
    releaseReenact: async () => {},
    commit: async ({ build }: GroupPeerCommitParams) => {
      written.push(await publish(build))
      return {}
    },
  }
  const entry = await entryOf(f, 'mine')
  await commits.replay(peer)
  await commits.recover(peer, () => true)
  await commits.commitLedger(peer, { tokens: [entry] })
  expect(written).toEqual([[entry]])
  expect(events).toEqual([])
  await registry.registry.dispose()
}, 60_000)

test.each(['replay', 'recover'] as const)(
  'a commit skipped after the check of %s keeps the report',
  async (path) => {
    const f = await createTeam()
    await f.manager.device.dispose()
    const { appOutbox } = await f.manager.ports(f.groupID)
    const cursor = await appOutbox.getCommitCursor()
    if (cursor == null) throw new Error('Missing cursor')
    const { commits, registry, events } = await openCommits(f, true)
    const result = { advanced: true, reenact: [] }
    let isSkipped = true
    const peer = {
      catchUpCommits: async () => {
        if (isSkipped) await appOutbox.putCommitCursor({ ...cursor, unproven: true })
        return 'current' as const
      },
      replay: async () => result,
      recover: async () => result,
      releaseReenact: async () => {},
      commit: async () => ({}),
    }
    const run = () => (path === 'replay' ? commits.replay(peer) : commits.recover(peer, () => true))
    await run()
    expect(events).toEqual([])
    isSkipped = false
    await appOutbox.putCommitCursor(cursor)
    await run()
    expect(events).toEqual(['current'])
    await registry.registry.dispose()
  },
  60_000,
)
