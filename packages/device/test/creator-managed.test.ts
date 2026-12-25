import { blake3B64U } from '@kokuin/crypto'
import { randomIdentity } from '@kokuin/token'
import { createCrashingStorage } from '@kumiai/device-testing'
import {
  buildCurrentGroupAnchorExtension,
  commitInvite,
  createGroup,
  createInvite,
  decodeGroupAnchor,
} from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { expect, expectTypeOf, test } from 'vitest'

import type { CreateDeviceGroupParams } from '../src/device-types.js'
import { decodeRequest, signInvite } from '../src/envelope.js'
import { active, createTeam, groupOf, joinTeam, teamURL } from './fixtures/team.js'

test('a creator-managed group is anchored with its own salt', async () => {
  const f = await createTeam()
  const other = await f.creator.device.createGroup({
    hub: teamURL,
    anchored: false,
    creatorManaged: true,
  })
  const plain = await f.creator.device.createGroup({ hub: teamURL, anchored: false })
  const anchorOf = async (groupID: string) =>
    decodeGroupAnchor((await f.creator.read(groupID)).anchor)
  const first = await anchorOf(f.groupID)
  const second = await anchorOf(other.id)
  expect(first).toMatchObject({ creatorDID: f.creator.identity.id, creatorManaged: true })
  expect(first?.salt).toMatch(/^[\w-]{43}$/)
  expect(second?.salt).toMatch(/^[\w-]{43}$/)
  expect(second?.salt).not.toBe(first?.salt)
  expect((await anchorOf(plain.id))?.creatorManaged).toBeUndefined()
  for (const { group } of [f.creator, f.manager, f.member]) expect(group.creatorManaged).toBe(true)
  expect(plain.creatorManaged).toBe(false)
  expect((await f.member.group.snapshot()).removedDIDs).toEqual(new Set())
}, 60_000)

test('the types allow creatorManaged only without a hub anchor', () => {
  type Allowed<TParams> = TParams extends CreateDeviceGroupParams ? true : false
  expectTypeOf<
    Allowed<{ hub: string; anchored: false; creatorManaged: true }>
  >().toEqualTypeOf<true>()
  expectTypeOf<Allowed<{ creatorManaged: true }>>().toEqualTypeOf<true>()
  expectTypeOf<Allowed<{ hub: string; anchored?: boolean }>>().toEqualTypeOf<true>()
  expectTypeOf<Allowed<{ hub: string; creatorManaged: true }>>().toEqualTypeOf<false>()
  expectTypeOf<
    Allowed<{ hub: string; anchored: true; creatorManaged: true }>
  >().toEqualTypeOf<false>()
})

test('an anchored creator-managed group is refused before any side effect', async () => {
  const f = await createTeam()
  const requests = f.hub.count(f.creator.did)
  const params = { hub: teamURL, groupID: 'refused', creatorManaged: true }
  await expect(
    f.creator.device.createGroup(params as unknown as CreateDeviceGroupParams),
  ).rejects.toMatchObject({ reason: 'CREATOR_MANAGED_ANCHORED', category: 'unsupported' })
  expect(f.hub.count(f.creator.did)).toBe(requests)
  const { groups } = await f.creator.base.device(f.creator.base.base)
  expect(await groups.get('refused')).toBeNull()
}, 60_000)

test('joining an anchored creator-managed group is refused and keeps the request', async () => {
  const f = await createTeam()
  const newcomer = await f.addMember()
  const device = await newcomer.open()
  const { request } = await device.prepareJoin()
  const inviter = await randomDeviceIdentity()
  const { group } = await createGroup({
    identity: inviter,
    groupID: 'anchored',
    now: Date.now,
    extensions: [
      buildCurrentGroupAnchorExtension({
        creatorDID: inviter.id,
        creatorManaged: true,
        hub: { genesisKey: randomIdentity().publicKey, initialControllerKey: null },
      }),
    ],
  })
  const { invite } = await createInvite({
    group,
    identity: inviter,
    recipientDID: newcomer.identity.id,
    permission: 'member',
  })
  const added = await commitInvite({
    group,
    identity: inviter,
    invite,
    keyPackage: decodeRequest(request),
    now: Date.now,
  })
  const anchored = await signInvite({
    identity: inviter,
    recipient: newcomer.identity.id,
    requestDigest: await blake3B64U({ input: request }),
    body: {
      groupID: group.groupID,
      anchored: true,
      hubURL: teamURL,
      hubServerDID: f.hub.serverDID,
      hubStoreID: f.hub.storeID,
      inviter: inviter.id,
      invite: added.invite,
      welcome: added.welcomeMessage,
    },
  })
  await expect(device.join(anchored)).rejects.toMatchObject({
    reason: 'CREATOR_MANAGED_ANCHORED',
  })
  expect(device.groups()).toEqual([])
  const joined = await device.join(await f.creator.group.invite(request))
  await active(joined)
  expect(joined.creatorManaged).toBe(true)
}, 60_000)

test('a group without a hub accepts commits and moves to its first hub', async () => {
  const f = await createTeam()
  const local = await f.creator.device.createGroup({ creatorManaged: true })
  const entry = (value: string) =>
    f.creator.sign(local.id, { type: 'example', subject: local.id, value })
  await local.commitLedger({ tokens: [await entry('local')] })
  await local.setHub({ hub: teamURL })
  await active(local)
  await local.commitLedger({ tokens: [await entry('hub')] })
  expect(local.creatorManaged).toBe(true)
  expect((await f.creator.cursor(local.id))?.unproven).toBeUndefined()
}, 60_000)

test('a group without a hub moves to its first hub after a crash at any write of a commit', async () => {
  const f = await createTeam()
  let gaps = 0
  for (let write = 1; ; write++) {
    const creator = await f.addMember()
    const crash = createCrashingStorage(creator.base)
    const crashing = await creator.open({ storage: crash.storage })
    const { id } = await crashing.createGroup({ creatorManaged: true })
    await active(groupOf(crashing, id))
    const entry = (value: string) => creator.sign(id, { type: 'example', subject: id, value })
    await groupOf(crashing, id).commitLedger({ tokens: [await entry('first')] })
    const token = await entry('second')
    crash.crashAfter(write)
    const isCrashed = await groupOf(crashing, id)
      .commitLedger({ tokens: [token] })
      .then(
        () => false,
        () => true,
      )
    await crashing.dispose().catch(() => {})
    const cursor = await creator.cursor(id)
    const { epoch } = await creator.handle(id)
    if (cursor != null && cursor.epoch < Number(epoch)) gaps++
    const group = groupOf(await creator.open(), id)
    await group.setHub({ hub: teamURL })
    await active(group)
    const newcomer = await f.addMember()
    await joinTeam({ from: group, device: await newcomer.open() })
    if (!isCrashed) break
  }
  expect(gaps).toBeGreaterThan(0)
}, 120_000)
