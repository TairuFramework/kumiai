import { normalizeDID } from '@kokuin/token'
import {
  commitLedgerEntries,
  REMOVAL_ENTRY_TYPE,
  ROLE_ENTRY_TYPE,
  removeMember,
  verifyLedgerEntry,
} from '@kumiai/mls'
import { expect, test } from 'vitest'

import {
  active,
  createTeam,
  groupOf,
  joinTeam,
  nextURL,
  type Team,
  type TeamGroup,
  type TeamMember,
  teamURL,
  together,
  waitFor,
} from './fixtures/team.js'

const denied = { reason: 'COMMIT_DENIED', category: 'denied' }
const unsupported = { reason: 'GROUP_OPERATION_UNSUPPORTED' }

const noteFor = (f: Team, signer: TeamMember, subject: TeamMember) =>
  signer.sign(f.groupID, { type: REMOVAL_ENTRY_TYPE, subject: subject.did, value: 'removed' })
const entry = (f: Team, value: string) =>
  f.creator.sign(f.groupID, { type: 'example', subject: f.groupID, value })
const notesIn = async (group: TeamGroup) =>
  (await group.snapshot()).ledger.filter(
    ({ verified }) => verified.entry.type === REMOVAL_ENTRY_TYPE,
  )
const publishesNothing = async (f: Team, run: () => Promise<unknown>) => {
  const before = f.hub.commits.length
  await run()
  expect(f.hub.commits).toHaveLength(before)
}
const removed = (group: TeamGroup) => waitFor(() => expect(group.status).toBe('removed'))

test('only the creator invites', async () => {
  const f = await createTeam()
  const newcomer = await f.addMember()
  const device = await newcomer.open()
  const { request } = await device.prepareJoin()
  await publishesNothing(f, async () => {
    await expect(f.member.group.invite(request)).rejects.toMatchObject(denied)
    await expect(f.manager.group.invite(request)).rejects.toMatchObject({
      ...denied,
      message: 'Only the creator may invite',
    })
  })
  const group = await device.join(await f.creator.group.invite(request))
  await active(group)
  await together(f.creator.group, f.manager.group, f.member.group, group)
}, 60_000)

test('only the creator changes the hub, and nobody else asks the new hub', async () => {
  const f = await createTeam()
  for (const { did, group } of [f.manager, f.member]) {
    await expect(group.setHub({ hub: nextURL })).rejects.toMatchObject({
      reason: 'HUB_CHANGE_DENIED',
    })
    expect(f.next.count(did)).toBe(0)
  }
  await f.creator.group.setHub({ hub: nextURL })
  await waitFor(() => {
    for (const { group } of [f.creator, f.manager, f.member]) expect(group.hubURL).toBe(nextURL)
  })
  await active(f.creator.group, f.manager.group, f.member.group)
}, 60_000)

test('a removal by a manager is final', async () => {
  const f = await createTeam()
  await f.manager.group.remove(f.member.identity.id, { permanent: true })
  await removed(f.member.group)
  await together(f.creator.group, f.manager.group)
  for (const { group } of [f.creator, f.manager, f.member])
    expect((await group.snapshot()).removedDIDs).toEqual(new Set([f.member.did]))
  const { request } = await f.member.device.prepareJoin()
  await publishesNothing(f, () =>
    expect(f.creator.group.invite(request)).rejects.toMatchObject({
      name: 'RemovedMemberError',
      reason: 'REMOVED_MEMBER',
    }),
  )
  await active(f.creator.group, f.manager.group)
}, 60_000)

test('the creator can bring back a member it removed', async () => {
  const f = await createTeam()
  await f.creator.group.remove(f.member.did)
  await removed(f.member.group)
  expect(await notesIn(f.creator.group)).toEqual([])
  const { request } = await f.member.device.prepareJoin()
  const group = await f.member.device.join(await f.creator.group.invite(request))
  await active(group)
  await together(f.creator.group, f.manager.group, group)
  expect((await group.snapshot()).removedDIDs).toEqual(new Set())
}, 60_000)

test('a removal states whether it is permanent', async () => {
  const f = await createTeam()
  await publishesNothing(f, async () => {
    await expect(f.manager.group.remove(f.member.did)).rejects.toMatchObject({
      reason: 'REMOVAL_PERMANENT',
      category: 'invalid',
      message: expect.stringContaining('permanent: true'),
    })
    await expect(
      f.manager.group.remove(f.member.did, {
        ledgerEntries: [await noteFor(f, f.manager, f.member)],
      }),
    ).rejects.toMatchObject({ reason: 'REMOVAL_PERMANENT' })
    await expect(f.creator.group.remove(f.member.did, { permanent: true })).rejects.toMatchObject(
      unsupported,
    )
  })
}, 60_000)

test('an ordinary group refuses a permanent removal', async () => {
  const f = await createTeam({ creatorManaged: false })
  await publishesNothing(f, () =>
    expect(f.manager.group.remove(f.member.did, { permanent: true })).rejects.toMatchObject(
      unsupported,
    ),
  )
  await f.manager.group.remove(f.creator.did)
  await removed(f.creator.group)
  expect(await notesIn(f.manager.group)).toEqual([])
}, 60_000)

test('nobody removes the creator, and only the creator removes a manager', async () => {
  const f = await createTeam()
  const other = await f.addMember()
  const otherGroup = await joinTeam({
    from: f.creator.group,
    device: await other.open(),
    permission: 'admin',
  })
  await together(f.creator.group, f.manager.group, otherGroup)
  await publishesNothing(f, async () => {
    for (const { group } of [f.manager, f.creator]) {
      await expect(group.remove(f.creator.did)).rejects.toMatchObject({
        ...denied,
        message: 'The creator cannot be removed',
      })
      await expect(group.remove(f.creator.did, { permanent: true })).rejects.toMatchObject(denied)
    }
    await expect(f.manager.group.remove(other.did, { permanent: true })).rejects.toMatchObject({
      ...denied,
      message: 'Only the creator may remove an admin',
    })
    await expect(f.member.group.remove(f.manager.did)).rejects.toMatchObject(denied)
    await expect(f.manager.group.remove('did:key:unknown')).rejects.toMatchObject({
      reason: 'MEMBER_UNKNOWN',
    })
  })
  await f.creator.group.remove(other.did)
  await removed(otherGroup)
}, 60_000)

test('entries that only the creator may write reach the app as an error', async () => {
  const f = await createTeam()
  const role = await f.manager.sign(f.groupID, {
    type: ROLE_ENTRY_TYPE,
    subject: f.member.did,
    value: 'admin',
  })
  const note = await noteFor(f, f.manager, f.member)
  await publishesNothing(f, async () => {
    const refusals = [
      {
        token: role,
        expected: { name: 'Error', message: expect.stringContaining('only the creator') },
      },
      { token: note, expected: { reason: 'COMMIT_REJECTED' } },
    ]
    for (const { token, expected } of refusals) {
      const error = await f.manager.group.commitLedger({ tokens: [token] }).catch((error) => error)
      expect(error).toMatchObject(expected)
      await expect(
        f.manager.group.commit({
          build: async ({ group }) => ({
            kind: 'ledger',
            result: await commitLedgerEntries({
              group,
              identity: f.manager.identity,
              tokens: [token],
            }),
          }),
        }),
      ).rejects.toThrow()
    }
    await expect(
      f.manager.group.commit({
        build: async ({ group }) => ({
          kind: 'remove',
          result: await removeMember({
            group,
            identity: f.manager.identity,
            leafIndex: group.findMemberLeafIndex(f.member.did) ?? -1,
          }),
        }),
      }),
    ).rejects.toThrow()
  })
}, 60_000)

test('a note of the app is used only when it is valid', async () => {
  const f = await createTeam()
  const other = await f.addMember()
  const otherGroup = await joinTeam({ from: f.creator.group, device: await other.open() })
  await together(f.creator.group, f.manager.group, f.member.group, otherGroup)
  const valid = await noteFor(f, f.manager, f.member)
  const remove = (ledgerEntries: Array<string>) =>
    f.manager.group.remove(f.member.did, { permanent: true, ledgerEntries })
  await publishesNothing(f, async () => {
    await expect(remove([await noteFor(f, f.manager, other)])).rejects.toThrow()
    await expect(remove([await noteFor(f, f.creator, f.member)])).rejects.toThrow()
    await expect(remove([valid, valid])).rejects.toThrow()
  })
  await remove([valid])
  await removed(f.member.group)
  await together(f.creator.group, f.manager.group, otherGroup)
  expect((await notesIn(f.creator.group)).map(({ token }) => token)).toEqual([valid])
}, 60_000)

test('a removal that loses the race is built again with one note', async () => {
  const f = await createTeam()
  let races = 0
  f.hub.beforeCommit = async ({ senderDID }) => {
    if (normalizeDID(senderDID) !== f.manager.did || races++ > 0) return
    await f.creator.group.commitLedger({ tokens: [await entry(f, 'first')] })
  }
  await f.manager.group.remove(f.member.did, { permanent: true })
  expect(races).toBe(2)
  await removed(f.member.group)
  await together(f.creator.group, f.manager.group)
  const notes = await notesIn(f.creator.group)
  expect(notes).toHaveLength(1)
  const verified = await verifyLedgerEntry({ token: notes[0]?.token ?? '' })
  expect(normalizeDID(verified?.issuer ?? '')).toBe(f.manager.did)
  expect(f.manager.lost).toEqual([])
}, 60_000)

test('a removal that cannot be built again is reported by its rejection only', async () => {
  const f = await createTeam()
  let races = 0
  f.hub.beforeCommit = async ({ senderDID }) => {
    if (normalizeDID(senderDID) !== f.manager.did || races++ > 0) return
    await f.creator.group.remove(f.member.did)
  }
  await expect(f.manager.group.remove(f.member.did, { permanent: true })).rejects.toMatchObject({
    name: 'CommitLostError',
  })
  expect(races).toBe(1)
  await active(f.manager.group)
  await f.manager.device.dispose()
  const group = groupOf(await f.manager.open(), f.groupID)
  await active(group)
  expect(f.manager.lost).toEqual([])
  expect((await f.manager.read(f.groupID)).receipts).toEqual([])
  expect(teamURL).toBe(group.hubURL)
}, 60_000)
