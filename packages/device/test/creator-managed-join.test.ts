import { expect, test } from 'vitest'

import { signInvite, verifyInvite } from '../src/envelope.js'
import {
  active,
  createTeam,
  type Team,
  type TeamDevice,
  type TeamMember,
  together,
  waitFor,
} from './fixtures/team.js'

const note = (f: Team, value: string) =>
  f.creator.sign(f.groupID, { type: 'example', subject: f.groupID, value })
const commitNotes = async (f: Team, values: Array<string>) => {
  for (const value of values) await f.creator.group.commitLedger({ tokens: [await note(f, value)] })
}
const positionOf = async (member: TeamMember, invite: Uint8Array) =>
  (await verifyInvite({ bytes: invite, recipient: member.identity.id })).body.logPosition

type Joiner = { member: TeamMember; device: TeamDevice }
const joiners = [
  [
    'a first join',
    async (f: Team): Promise<Joiner> => {
      const member = await f.addMember()
      return { member, device: await member.open() }
    },
  ],
  [
    'a rejoin',
    async (f: Team): Promise<Joiner> => {
      await f.creator.group.remove(f.member.did)
      await waitFor(() => expect(f.member.group.status).toBe('removed'))
      return { member: f.member, device: f.member.device }
    },
  ],
] as const

test.each(joiners)(
  '%s to a log trimmed before the invite needs no recovery',
  async (_name, by) => {
    const f = await createTeam()
    const { member, device } = await by(f)
    const invite = await f.creator.group.invite((await device.prepareJoin()).request)
    const [before, added] = f.hub.commits.slice(-2)
    if (before == null || added == null) throw new Error('Missing commits')
    expect(await positionOf(member, invite)).toBe(before.sequenceID)
    await f.hub.trim(added.sequenceID)
    const group = await device.join(invite)
    await active(group)
    await together(f.creator.group, f.manager.group, group)
    expect(await member.cursor(f.groupID)).toEqual({
      source: `hub:${f.hub.storeID}`,
      position: added.sequenceID,
      epoch: (await group.snapshot()).epoch,
    })
    expect(f.hub.recoveryRequests).toEqual([])
  },
  60_000,
)

test.each(joiners)(
  '%s to a log trimmed after the invite recovers',
  async (_name, by) => {
    const f = await createTeam()
    const { member, device } = await by(f)
    const invite = await f.creator.group.invite((await device.prepareJoin()).request)
    await commitNotes(f, ['one', 'two'])
    await f.hub.trim(f.hub.commits.at(-1)?.sequenceID ?? '')
    const group = await device.join(invite)
    await waitFor(() => expect(f.hub.recoveryRequests).toContain(member.did))
    await active(group)
    await together(f.creator.group, f.manager.group, group)
  },
  60_000,
)

test('an invite states a position only when the cursor of the inviter proves it', async () => {
  const f = await createTeam()
  const member = await f.addMember()
  const device = await member.open()
  const { appOutbox } = await f.creator.ports(f.groupID)
  await appOutbox.putCommitCursor(null)
  const invite = await f.creator.group.invite((await device.prepareJoin()).request)
  expect(await positionOf(member, invite)).toBeUndefined()
  await active(await device.join(invite))
}, 60_000)

test('an ordinary group states no position and saves no cursor for a new member', async () => {
  const f = await createTeam({ creatorManaged: false })
  const member = await f.addMember()
  const device = await member.open()
  const invite = await f.creator.group.invite((await device.prepareJoin()).request)
  expect(await positionOf(member, invite)).toBeUndefined()
  const { body, requestDigest } = await verifyInvite({
    bytes: invite,
    recipient: member.identity.id,
  })
  const stated = await signInvite({
    identity: f.creator.identity,
    recipient: member.identity.id,
    requestDigest,
    body: { ...body, logPosition: f.hub.commits.at(-1)?.sequenceID },
  })
  expect(await positionOf(member, stated)).toBeDefined()
  f.hub.down.add(member.did)
  const group = await device.join(stated)
  expect(await member.cursor(f.groupID)).toBeNull()
  f.hub.down.clear()
  await active(group)
}, 60_000)
