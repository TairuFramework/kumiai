import { ROLE_ENTRY_TYPE } from '@kumiai/mls'
import { defer } from '@sozai/async'
import { defineErrors } from '@sozai/error'
import { HLC } from '@sozai/hlc'
import { expect, test } from 'vitest'

import {
  active,
  createTeam,
  type Team,
  type TeamMember,
  together,
  waitFor,
} from './fixtures/team.js'

const LinkErrors = defineErrors('LK', { LINK_DOWN: 'unavailable' })
const ordAt = (wallTime: number) => HLC.serialize({ wallTime, counter: 0, nodeID: 'node' })
type RoleParams = {
  f: Team
  by: Pick<TeamMember, 'sign'>
  value: 'admin' | 'member'
  ord?: string
}
const role = ({ f, by, value, ord }: RoleParams) =>
  by.sign(f.groupID, {
    type: ROLE_ENTRY_TYPE,
    subject: f.member.did,
    value,
    ...(ord == null ? {} : { ord }),
  })
const example = (f: Team, by: Pick<TeamMember, 'sign' | 'did'>) =>
  by.sign(f.groupID, { type: 'example', subject: by.did, value: 'other' })
const roleOf = async (f: Team) =>
  (await f.creator.group.snapshot()).roster.roles.get(f.member.did) ?? 'member'
const tokensOf = async (f: Team) =>
  (await f.creator.group.snapshot()).ledger.map(({ token }) => token)
const isSettled = (f: Team) =>
  waitFor(async () => {
    expect(await (await f.manager.ports(f.groupID)).commitJournal.get()).toBeNull()
    expect((await f.manager.read(f.groupID)).receipts).toEqual([])
  })

const orders = [
  { name: 'without ord', kept: false },
  { name: 'with the older ord', lost: ordAt(1000), won: ordAt(2000), kept: false },
  { name: 'with the same ord', lost: ordAt(1000), won: ordAt(1000), kept: false },
  { name: 'with an unreadable ord', lost: 'z', won: ordAt(1000), kept: false },
  { name: 'against an unreadable ord', lost: ordAt(1000), won: '0', kept: false },
  { name: 'with the newer ord', lost: ordAt(2000), won: ordAt(1000), kept: true },
]

type LoseRoleParams = { f: Team; tokens: Array<string>; winner: string }
async function loseRole({ f, tokens, winner }: LoseRoleParams) {
  f.hub.beforeCommit = async ({ senderDID }) => {
    if (senderDID === f.manager.did) throw LinkErrors.create('LINK_DOWN')
  }
  await expect(f.manager.group.commitLedger({ tokens })).rejects.toMatchObject({
    category: 'outcomeUnknown',
  })
  await f.creator.group.commitLedger({ tokens: [winner] })
  f.hub.beforeCommit = async () => {}
  await isSettled(f)
  await active(f.manager.group)
  await together(f.creator.group, f.manager.group)
}

test.each(orders)(
  'a role change of a lost commit $name is resent only when it is newer',
  async ({ lost, won, kept }) => {
    const f = await createTeam({ creatorManaged: false })
    const demotion = await role({ f, by: f.manager, value: 'member', ord: lost })
    const other = await example(f, f.manager)
    const winner = await role({ f, by: f.creator, value: 'admin', ord: won })
    await loseRole({ f, tokens: [demotion, other], winner })
    expect(await roleOf(f)).toBe(kept ? 'member' : 'admin')
    expect(await tokensOf(f)).toContain(other)
    expect(f.manager.lost.map(({ droppedTokens }) => droppedTokens)).toEqual(
      kept ? [] : [[demotion]],
    )
  },
  60_000,
)

test('a lost commit with only a replaced role change commits nothing', async () => {
  const f = await createTeam({ creatorManaged: false })
  const demotion = await role({ f, by: f.manager, value: 'member' })
  const winner = await role({ f, by: f.creator, value: 'admin' })
  const before = f.hub.commits.length
  await loseRole({ f, tokens: [demotion], winner })
  expect(f.hub.commits).toHaveLength(before + 1)
  expect(await roleOf(f)).toBe('admin')
  expect(f.manager.lost.map(({ droppedTokens }) => droppedTokens)).toEqual([[demotion]])
}, 60_000)

test('role changes that the author had seen do not replace a lost one', async () => {
  const f = await createTeam({ creatorManaged: false })
  await f.creator.group.commitLedger({
    tokens: [await role({ f, by: f.creator, value: 'admin' })],
  })
  await together(f.creator.group, f.manager.group)
  const demotion = await role({ f, by: f.manager, value: 'member' })
  await loseRole({ f, tokens: [demotion], winner: await example(f, f.creator) })
  expect(await roleOf(f)).toBe('member')
  expect(f.manager.lost).toEqual([])
}, 60_000)

type OvertakeParams = { f: Team; run: () => Promise<unknown>; winner: string }
async function overtake({ f, run, winner }: OvertakeParams): Promise<unknown> {
  const reached = defer<void>()
  const go = defer<void>()
  f.hub.beforeCommit = async ({ senderDID }) => {
    if (senderDID !== f.manager.did) return
    reached.resolve()
    await go.promise
  }
  const outcome = run().then(
    () => undefined,
    (error: unknown) => error,
  )
  await Promise.race([reached.promise, outcome.then((error) => Promise.reject(error))])
  await f.creator.group.commitLedger({ tokens: [winner] })
  go.resolve()
  return await outcome
}

test.each(orders)(
  'a rebuilt command with a role change $name keeps it only when it is newer',
  async ({ lost, won, kept }) => {
    const f = await createTeam({ creatorManaged: false })
    const demotion = await role({ f, by: f.manager, value: 'member', ord: lost })
    const other = await example(f, f.manager)
    const winner = await role({ f, by: f.creator, value: 'admin', ord: won })
    const tokens = [demotion, other]
    const error = await overtake({ f, winner, run: () => f.manager.group.commitLedger({ tokens }) })
    if (kept) expect(error).toBeUndefined()
    else expect(error).toMatchObject({ reason: 'COMMIT_LOST', droppedTokens: [demotion] })
    await together(f.creator.group, f.manager.group)
    expect(await roleOf(f)).toBe(kept ? 'member' : 'admin')
    expect(await tokensOf(f)).toContain(other)
    expect(f.manager.lost).toEqual([])
  },
  60_000,
)

test('a rebuilt command with only a replaced role change commits nothing', async () => {
  const f = await createTeam({ creatorManaged: false })
  const tokens = [await role({ f, by: f.manager, value: 'member' })]
  const winner = await role({ f, by: f.creator, value: 'admin' })
  const before = f.hub.commits.length
  const error = await overtake({ f, winner, run: () => f.manager.group.commitLedger({ tokens }) })
  expect(error).toMatchObject({ reason: 'COMMIT_LOST', droppedTokens: tokens })
  expect(f.hub.commits).toHaveLength(before + 1)
  expect(await roleOf(f)).toBe('admin')
}, 60_000)

test.each(['invite', 'remove'] as const)(
  'a rebuilt %s with a replaced role change is lost as a whole',
  async (operation) => {
    const f = await createTeam({ creatorManaged: false })
    const newcomer = await (await f.addMember()).open()
    const { request } = await newcomer.prepareJoin()
    const leaving = await (await f.addMember()).open()
    await leaving.join(await f.creator.group.invite((await leaving.prepareJoin()).request))
    await together(f.creator.group, f.manager.group)
    const ledgerEntries = [await role({ f, by: f.manager, value: 'member' })]
    if (operation === 'invite')
      ledgerEntries.push(
        await f.manager.sign(f.groupID, {
          type: ROLE_ENTRY_TYPE,
          subject: newcomer.did,
          value: 'member',
          ord: ordAt(1000),
        }),
      )
    const winner = await role({ f, by: f.creator, value: 'admin' })
    const before = f.hub.commits.length
    const run = () =>
      operation === 'invite'
        ? f.manager.group.invite(request, { ledgerEntries })
        : f.manager.group.remove(leaving.did, { ledgerEntries })
    expect(await overtake({ f, winner, run })).toMatchObject({
      reason: 'COMMIT_LOST',
      droppedTokens: expect.arrayContaining(ledgerEntries),
    })
    expect(f.hub.commits).toHaveLength(before + 1)
    expect(await roleOf(f)).toBe('admin')
  },
  60_000,
)

test('a rebuilt removal still demotes an admin whose role changed meanwhile', async () => {
  const f = await createTeam({ creatorManaged: false })
  await f.creator.group.commitLedger({ tokens: [await role({ f, by: f.creator, value: 'admin' })] })
  await together(f.creator.group, f.manager.group)
  const winner = await role({ f, by: f.creator, value: 'admin', ord: ordAt(1000) })
  const run = () => f.manager.group.remove(f.member.did)
  expect(await overtake({ f, winner, run })).toBeUndefined()
  await waitFor(() => expect(f.member.group.status).toBe('removed'))
}, 60_000)

type RebuildParams = { f: Team; tokens: Array<string>; winner: string; accepted: boolean }
async function rebuildWithoutAnswer({ f, tokens, winner, accepted }: RebuildParams) {
  const reached = defer<void>()
  const go = defer<void>()
  let attempts = 0
  f.hub.beforeCommit = async ({ senderDID }) => {
    if (senderDID !== f.manager.did) return
    attempts++
    if (attempts === 1) {
      reached.resolve()
      await go.promise
    } else if (!accepted) throw LinkErrors.create('LINK_DOWN')
  }
  f.hub.afterCommit = async (did) => {
    if (did === f.manager.did) throw LinkErrors.create('LINK_DOWN')
  }
  const outcome = expect(f.manager.group.commitLedger({ tokens })).rejects.toMatchObject({
    category: 'outcomeUnknown',
  })
  await reached.promise
  await f.creator.group.commitLedger({ tokens: [winner] })
  go.resolve()
  await outcome
}

test.each([
  { name: 'committed by another member', accepted: false, restarted: false, held: false },
  { name: 'committed by another member', accepted: false, restarted: true, held: false },
  { name: 'accepted without an answer', accepted: true, restarted: false, held: false },
  { name: 'accepted without an answer', accepted: true, restarted: true, held: false },
  { name: 'committed with the dropped one', accepted: false, restarted: false, held: true },
  { name: 'accepted before the dropped one', accepted: true, restarted: true, held: true },
])(
  'a dropped role change is lost once unless it is held when the others are $name (restarted: $restarted)',
  async ({ accepted, restarted, held }) => {
    const f = await createTeam({ creatorManaged: false })
    const demotion = await role({ f, by: f.manager, value: 'member' })
    const other = await example(f, f.manager)
    const winner = await role({ f, by: f.creator, value: 'admin' })
    await rebuildWithoutAnswer({ f, tokens: [demotion, other], winner, accepted })
    const { commitJournal } = await f.manager.ports(f.groupID)
    const entry = await commitJournal.get()
    if (!accepted || restarted) expect(entry?.bodies).toEqual([other])
    if (restarted) await f.manager.device.dispose()
    const tokens = [...(held ? [demotion] : []), ...(accepted ? [] : [other])]
    if (tokens.length > 0) await f.creator.group.commitLedger({ tokens })
    f.hub.beforeCommit = async () => {}
    f.hub.afterCommit = async () => {}
    if (restarted) await f.manager.open()
    await isSettled(f)
    expect(await tokensOf(f)).toContain(other)
    expect((await tokensOf(f)).includes(demotion)).toBe(held)
    expect(f.manager.lost.map(({ droppedTokens }) => droppedTokens)).toEqual(
      held ? [] : [[demotion]],
    )
  },
  60_000,
)

test('a waiting command reports the dropped role change itself when others commit the rest', async () => {
  const f = await createTeam({ creatorManaged: false })
  const demotion = await role({ f, by: f.manager, value: 'member' })
  const other = await example(f, f.manager)
  const attempts = [defer<void>(), defer<void>()]
  const go = [defer<void>(), defer<void>()]
  let count = 0
  f.hub.beforeCommit = async ({ senderDID }) => {
    if (senderDID !== f.manager.did) return
    const attempt = count++
    attempts[attempt]?.resolve()
    await go[attempt]?.promise
  }
  const outcome = expect(
    f.manager.group.commitLedger({ tokens: [demotion, other] }),
  ).rejects.toMatchObject({ reason: 'COMMIT_LOST', droppedTokens: [demotion] })
  await attempts[0]?.promise
  await f.creator.group.commitLedger({
    tokens: [await role({ f, by: f.creator, value: 'admin' })],
  })
  go[0]?.resolve()
  await attempts[1]?.promise
  await f.creator.group.commitLedger({ tokens: [other] })
  go[1]?.resolve()
  await outcome
  await isSettled(f)
  expect(f.manager.lost).toEqual([])
}, 60_000)
