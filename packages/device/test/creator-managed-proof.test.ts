import { defer } from '@sozai/async'
import { expect, test } from 'vitest'

import { encodeCommitRecord } from '../src/commit-record.js'
import type { CommitReceipt } from '../src/records.js'
import {
  active,
  createTeam,
  groupOf,
  joinTeam,
  nextURL,
  type Team,
  type TeamGroup,
  type TeamMember,
  together,
  waitFor,
} from './fixtures/team.js'
import { pass, useFakeClock } from './fixtures/turns.js'

const unproven = { reason: 'GROUP_STATE_UNPROVEN', category: 'unavailable' }

async function skipRemoval(f: Team, reader: Pick<TeamMember, 'did'>) {
  f.hub.blind.add(reader.did)
  await f.manager.group.remove(f.member.did, { permanent: true })
  f.hub.blind.clear()
}
const requestFrom = async (f: Team) => {
  const newcomer = await f.addMember()
  const device = await newcomer.open()
  return { ...newcomer, device, request: (await device.prepareJoin()).request }
}
const entry = (f: Team, value: string) =>
  f.creator.sign(f.groupID, { type: 'example', subject: f.groupID, value })
type ReceiptParams = Pick<CommitReceipt, 'publishID' | 'kind'> & {
  bodies?: Array<string>
  added?: Array<string>
  removed?: Array<string>
}
async function addReceipts(
  { f, member }: { f: Team; member: TeamMember },
  receipts: Array<ReceiptParams>,
) {
  const row = await member.stored(f.groupID)
  await member.write(f.groupID, {
    receipts: receipts.map(({ publishID, kind, bodies = [], added = [], removed = [] }) => ({
      publishID,
      kind,
      bodies,
      outcome: 'lost' as const,
      journal: encodeCommitRecord({ kind, candidate: row.serialized, added, removed }),
    })),
  })
}
const receiptsOf = async (f: Team, member: TeamMember) =>
  (await member.read(f.groupID)).receipts.map(({ publishID }) => publishID)
const cutOff = (f: Team, member: TeamMember, fetch: number, run: () => Promise<unknown>) => {
  let fetches = 0
  f.hub.beforeFetch = async (did, topicID) => {
    if (did !== member.did || topicID !== f.hub.commits[0]?.topicID) return
    if (++fetches === fetch) await run()
  }
  return () => fetches
}
async function passUntil(check: () => Promise<boolean>) {
  for (let step = 0; step < 6000; step++) {
    if (await check()) return
    await pass(100)
  }
  throw new Error('The expected state was not reached within ten minutes')
}
const isRemoved = (group: TeamGroup) => waitFor(() => expect(group.status).toBe('removed'))

test('a creator that skipped a removal invites only after a manager helped it', async () => {
  const f = await createTeam()
  const newcomer = await requestFrom(f)
  const mayReply = defer<void>()
  f.hub.beforeReply = () => mayReply.promise
  await skipRemoval(f, f.creator)
  await isRemoved(f.member.group)
  const before = f.hub.commits.length
  await expect(f.creator.group.invite(newcomer.request)).rejects.toMatchObject(unproven)
  await waitFor(() => expect(f.creator.group.health().recovery).toBe('running'))
  await expect(f.creator.group.invite(newcomer.request)).rejects.toMatchObject(unproven)
  await expect(f.creator.group.remove(f.manager.did)).rejects.toMatchObject(unproven)
  await expect(f.creator.group.setHub({ hub: nextURL })).rejects.toMatchObject(unproven)
  expect(f.next.count(f.creator.did)).toBe(0)
  expect(f.hub.commits).toHaveLength(before)
  mayReply.resolve()
  await active(f.creator.group, f.manager.group)
  await together(f.creator.group, f.manager.group)
  expect(new Set(f.hub.recoveryReplies)).toEqual(new Set([f.manager.did]))
  expect((await f.creator.group.snapshot()).removedDIDs).toEqual(new Set([f.member.did]))
  expect(await f.creator.cursor(f.groupID)).not.toHaveProperty('unproven')
  const group = await newcomer.device.join(await f.creator.group.invite(newcomer.request))
  await active(group)
}, 60_000)

test('a restart keeps the group unproven, and its receipts wait for a recovery', async () => {
  const f = await createTeam()
  const { request } = await requestFrom(f)
  const mayReply = defer<void>()
  f.hub.beforeReply = () => mayReply.promise
  await skipRemoval(f, f.creator)
  await waitFor(async () =>
    expect(await f.creator.cursor(f.groupID)).toMatchObject({ unproven: true }),
  )
  await f.creator.device.dispose()
  await addReceipts({ f, member: f.creator }, [
    { publishID: 'done', kind: 'remove', removed: [f.member.did] },
    { publishID: 'undone', kind: 'invite', added: ['did:key:nobody'] },
  ])
  const group = groupOf(await f.creator.open(), f.groupID)
  await waitFor(() => expect(group.health().recovery).toBe('running'))
  await expect(group.invite(request)).rejects.toMatchObject(unproven)
  expect(await receiptsOf(f, f.creator)).toEqual(['done', 'undone'])
  expect(f.creator.lost).toEqual([])
  mayReply.resolve()
  await active(group)
  await waitFor(async () => expect(await receiptsOf(f, f.creator)).toEqual([]))
  expect(f.creator.lost.map(({ publishID }) => publishID)).toEqual(['undone'])
  await together(group, f.manager.group)
  await group.invite(request)
}, 60_000)

test('a move of the hub keeps the group unproven until a recovery', async () => {
  const f = await createTeam()
  const mayReply = defer<void>()
  f.hub.beforeReply = () => mayReply.promise
  f.next.beforeReply = () => mayReply.promise
  await f.manager.device.dispose()
  const { appOutbox } = await f.manager.ports(f.groupID)
  const cursor = await appOutbox.getCommitCursor()
  if (cursor == null) throw new Error('Missing cursor')
  await appOutbox.putCommitCursor({ ...cursor, unproven: true })
  const group = groupOf(await f.manager.open(), f.groupID)
  await waitFor(() => expect(group.health().recovery).toBe('running'))
  await f.creator.group.setHub({ hub: nextURL })
  await waitFor(() => expect(group.hubURL).toBe(nextURL))
  expect(await f.manager.cursor(f.groupID)).toEqual({
    source: `hub:${f.next.storeID}`,
    position: null,
    epoch: (await group.snapshot()).epoch,
    unproven: true,
  })
  await expect(group.remove(f.member.did, { permanent: true })).rejects.toMatchObject(unproven)
  mayReply.resolve()
  await active(group)
  expect(f.next.recoveryReplies.length).toBeGreaterThan(0)
  await together(group, f.creator.group, f.member.group)
  await group.remove(f.member.did, { permanent: true })
  await isRemoved(f.member.group)
}, 60_000)

test('a move of the hub leaves a sound group without a mark', async () => {
  const f = await createTeam()
  await f.creator.group.setHub({ hub: nextURL })
  await waitFor(() => {
    for (const { group } of [f.creator, f.manager, f.member]) expect(group.hubURL).toBe(nextURL)
  })
  await active(f.creator.group, f.manager.group, f.member.group)
  for (const member of [f.creator, f.manager, f.member])
    expect((await member.cursor(f.groupID))?.unproven).toBeUndefined()
  expect(f.next.recoveryRequests).toEqual([])
}, 60_000)

test('a commit skipped between the check and the build refuses the command', async () => {
  const f = await createTeam()
  const { request } = await requestFrom(f)
  const mayReply = defer<void>()
  f.hub.beforeReply = () => mayReply.promise
  const fetches = cutOff(f, f.creator, 2, () => skipRemoval(f, f.creator))
  const before = f.hub.commits.length
  await expect(f.creator.group.invite(request)).rejects.toMatchObject(unproven)
  expect(fetches()).toBeGreaterThanOrEqual(2)
  expect(f.hub.commits).toHaveLength(before + 1)
  await waitFor(() => expect(f.creator.group.health().recovery).toBe('running'))
  mayReply.resolve()
  await active(f.creator.group)
  await f.creator.group.invite(request)
}, 60_000)

test('an entry to write again waits when a commit is skipped before its build', async () => {
  const f = await createTeam()
  const token = await entry(f, 'again')
  await addReceipts({ f, member: f.creator }, [
    { publishID: 'again', kind: 'ledger', bodies: [token] },
  ])
  const mayReply = defer<void>()
  f.hub.beforeReply = () => mayReply.promise
  cutOff(f, f.creator, 2, () => skipRemoval(f, f.creator))
  await expect(
    f.creator.group.commitLedger({ tokens: [await entry(f, 'new')] }),
  ).rejects.toMatchObject(unproven)
  expect(await receiptsOf(f, f.creator)).toEqual(['again'])
  mayReply.resolve()
  await active(f.creator.group)
  await waitFor(async () => expect(await receiptsOf(f, f.creator)).toEqual([]))
  await together(f.creator.group, f.manager.group)
  expect((await f.manager.group.snapshot()).ledger.map((item) => item.token)).toContain(token)
  expect(f.creator.lost).toEqual([])
}, 60_000)

test('a command that finds the removal of its own device reports the removal', async () => {
  const f = await createTeam()
  await addReceipts({ f, member: f.manager }, [
    { publishID: 'undone', kind: 'invite', added: ['did:key:nobody'] },
  ])
  f.hub.muted.add(f.manager.did)
  await f.creator.group.remove(f.manager.did)
  await expect(f.manager.group.remove(f.member.did, { permanent: true })).rejects.toMatchObject({
    reason: 'GROUP_REMOVED',
  })
  await isRemoved(f.manager.group)
  await waitFor(async () => expect(await receiptsOf(f, f.manager)).toEqual([]))
  expect(f.manager.lost.map(({ publishID }) => publishID)).toEqual(['undone'])
  expect(f.hub.recoveryRequests).toEqual([])
}, 60_000)

test('a command that finds a move of the hub reports the move', async () => {
  const f = await createTeam()
  f.hub.muted.add(f.manager.did)
  await f.creator.group.setHub({ hub: nextURL })
  await expect(f.manager.group.remove(f.member.did, { permanent: true })).rejects.toMatchObject({
    reason: 'HUB_CHANGING',
  })
  await waitFor(() => expect(f.manager.group.hubURL).toBe(nextURL))
  await active(f.manager.group)
  expect(f.next.recoveryRequests).toEqual([])
  await f.manager.group.remove(f.member.did, { permanent: true })
}, 60_000)

test('a device disposed while it catches up keeps its receipts', async () => {
  const f = await createTeam()
  await addReceipts({ f, member: f.manager }, [
    { publishID: 'undone', kind: 'invite', added: ['did:key:nobody'] },
  ])
  const reached = defer<void>()
  const release = defer<void>()
  cutOff(f, f.manager, 1, async () => {
    reached.resolve()
    await release.promise
  })
  const removing = f.manager.group.remove(f.member.did, { permanent: true })
  const refused = expect(removing).rejects.toMatchObject({ reason: 'DEVICE_DISPOSED' })
  await reached.promise
  const disposing = f.manager.device.dispose()
  release.resolve()
  await disposing
  await refused
  expect(await receiptsOf(f, f.manager)).toEqual(['undone'])
  expect(f.manager.lost).toEqual([])
}, 60_000)

test('a group without a trusted member online stays stranded and retries less often', async () => {
  useFakeClock()
  const f = await createTeam()
  const other = await f.addMember()
  await joinTeam({ from: f.creator.group, device: await other.open() })
  const { request } = await requestFrom(f)
  const starts: Array<number> = []
  let recovery = 'idle'
  f.creator.device.events.on('healthChanged', ({ health }) => {
    if (health.recovery === 'running' && recovery !== 'running') starts.push(Date.now())
    recovery = health.recovery
  })
  await skipRemoval(f, f.creator)
  f.hub.down.add(f.manager.did)
  await addReceipts({ f, member: f.creator }, [
    { publishID: 'undone', kind: 'invite', added: ['did:key:nobody'] },
  ])
  await expect(f.creator.group.invite(request)).rejects.toMatchObject(unproven)
  for (let minute = 0; minute < 30; minute++) {
    await pass(60_000)
    const now = Date.now()
    await expect(f.creator.group.invite(request)).rejects.toMatchObject(unproven)
    expect(Date.now()).toBe(now)
    expect(['running', 'stranded']).toContain(f.creator.group.health().recovery)
  }
  expect(await receiptsOf(f, f.creator)).toEqual(['undone'])
  expect(f.creator.lost).toEqual([])
  const gaps = starts.slice(1).map((start, index) => start - (starts[index] ?? 0))
  expect(gaps[0]).toBeLessThan(60_000)
  expect(gaps.length).toBeGreaterThan(10)
  for (const gap of gaps.slice(8)) {
    expect(gap).toBeGreaterThanOrEqual(60_000)
    expect(gap).toBeLessThanOrEqual(600_000)
  }
  await f.creator.group.protocol('app').dispatch('note', { data: undefined })
  const { appOutbox } = await f.creator.ports(f.groupID)
  await passUntil(async () => (await appOutbox.list()).length === 0)
  expect(new Set(f.hub.recoveryReplies)).toEqual(new Set([other.did]))
  expect(f.creator.group.health().recovery).not.toBe('idle')
  f.hub.down.clear()
  await passUntil(async () => f.creator.group.health().recovery === 'idle')
  await active(f.creator.group)
  expect(await receiptsOf(f, f.creator)).toEqual([])
  expect(f.creator.lost.map(({ publishID }) => publishID)).toEqual(['undone'])
}, 120_000)

test('a removed device that still believes to be a member does not help', async () => {
  const f = await createTeam()
  const other = await f.addMember()
  const group = await joinTeam({ from: f.creator.group, device: await other.open() })
  await together(f.member.group, f.manager.group, group)
  f.hub.blind.add(f.member.did)
  await skipRemoval(f, other)
  expect(await group.recover()).toEqual({ advanced: true })
  await active(group)
  await together(group, f.creator.group, f.manager.group)
  expect(f.member.group.status).toBe('active')
  expect((await group.snapshot()).removedDIDs).toEqual(new Set([f.member.did]))
  expect(f.hub.recoveryReplies).not.toContain(f.member.did)
}, 60_000)

test('a move of an ordinary group drops the cursor of the old hub', async () => {
  const f = await createTeam({ creatorManaged: false })
  await f.manager.device.dispose()
  const { appOutbox } = await f.manager.ports(f.groupID)
  const cursor = await appOutbox.getCommitCursor()
  if (cursor == null) throw new Error('Missing cursor')
  await f.creator.group.setHub({ hub: nextURL })
  await appOutbox.putCommitCursor({ ...cursor, unproven: true })
  f.hub.beforeReply = f.next.beforeReply = () => new Promise(() => {})
  const group = groupOf(await f.manager.open(), f.groupID)
  await waitFor(() => expect(group.hubURL).toBe(nextURL))
  expect((await f.manager.cursor(f.groupID))?.unproven).toBeUndefined()
}, 60_000)

test.each(['the creator', 'a member'] as const)(
  'a commit that %s skips while it is idle starts a recovery',
  async (role) => {
    const f = await createTeam()
    const other = await f.addMember()
    const device = await other.open()
    const group = await joinTeam({ from: f.creator.group, device })
    await together(f.creator.group, f.manager.group, f.member.group, group)
    const reader = role === 'the creator' ? f.creator : { did: other.did, device, group }
    const mayReply = defer<void>()
    f.hub.beforeReply = () => mayReply.promise
    const states: Array<string> = []
    reader.device.events.on('healthChanged', ({ health }) => {
      states.push(health.recovery)
    })
    await skipRemoval(f, reader)
    await waitFor(() => expect(f.hub.recoveryRequests).toContain(reader.did))
    expect(states[0]).toBe('stranded')
    expect(reader.group.health().recovery).toBe('running')
    mayReply.resolve()
    await active(reader.group)
    await together(f.manager.group, reader.group)
    expect((await reader.group.snapshot()).removedDIDs).toEqual(new Set([f.member.did]))
  },
  60_000,
)

test('an ordinary group does not recover because of an unproven cursor', async () => {
  const f = await createTeam({ creatorManaged: false })
  const states = new Set<string>()
  f.creator.device.events.on('healthChanged', ({ health }) => {
    states.add(health.recovery)
  })
  f.hub.blind.add(f.creator.did)
  await f.manager.group.commitLedger({
    tokens: [
      await f.manager.sign(f.groupID, {
        type: 'example',
        subject: f.manager.did,
        value: 'skipped',
      }),
    ],
  })
  f.hub.blind.clear()
  await waitFor(async () => expect((await f.creator.cursor(f.groupID))?.unproven).toBe(true))
  await f.creator.group.snapshot()
  expect(f.creator.group.health().recovery).toBe('idle')
  expect([...states].filter((state) => state !== 'idle')).toEqual([])
  expect(f.hub.recoveryRequests).toEqual([])
}, 60_000)

test('every member helps while the creator is the only admin', async () => {
  const f = await createTeam()
  await f.creator.group.remove(f.manager.did)
  await isRemoved(f.manager.group)
  await together(f.creator.group, f.member.group)
  await f.creator.device.dispose()
  const { appOutbox } = await f.creator.ports(f.groupID)
  const cursor = await appOutbox.getCommitCursor()
  if (cursor == null) throw new Error('Missing cursor')
  await appOutbox.putCommitCursor({ ...cursor, unproven: true })
  const group = groupOf(await f.creator.open(), f.groupID)
  await waitFor(() => expect(f.hub.recoveryRequests).toContain(f.creator.did))
  await active(group)
  expect(new Set(f.hub.recoveryReplies)).toEqual(new Set([f.member.did]))
  await together(group, f.member.group)
}, 60_000)
