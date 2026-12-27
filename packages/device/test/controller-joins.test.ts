import { blake3B64U } from '@kokuin/crypto'
import { MLSErrors } from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createDeviceCommitJournal } from '../src/commit-journal.js'
import { encodeCommitRecord } from '../src/commit-record.js'
import { signInvite, verifyInvite } from '../src/envelope.js'
import { DeviceErrors } from '../src/error-registry.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { createDeviceJoins } from '../src/joins.js'
import {
  type BindingKind,
  controllerFixture,
  createControllerTeam,
} from './fixtures/controller-team.js'
import { active, createTeam, teamURL, together, waitFor } from './fixtures/team.js'

const kinds: Array<BindingKind> = ['controller', 'management', 'membership']

test.each(kinds.flatMap((inviter) => kinds.map((recipient) => ({ inviter, recipient }))))(
  'every kind of binding invites every kind: $inviter to $recipient',
  async ({ inviter, recipient }) => {
    const f = await controllerFixture()
    const alice = await f.addMember()
    const bob = await f.addMember()
    const aliceBinding = await f.bindingFor({ member: alice, kind: inviter })
    const bobBinding = await f.bindingFor({ member: bob, kind: recipient })
    const a = await alice.open()
    const b = await bob.open()
    const group = await a.createGroup({
      hub: teamURL,
      anchored: false,
      controller: { ...aliceBinding, log: f.log },
    })
    await active(group)
    const { request } = await b.prepareJoin({ controller: { ...bobBinding, controllerLog: f.log } })
    const bytes = await group.invite(request)
    expect((await b.readInvite(bytes)).controller).toBe(f.controllerID)
    const joined = await b.join(bytes)
    await active(joined)
    await together(group, joined)
    expect((await joined.snapshot()).bindings).toEqual((await group.snapshot()).bindings)
    expect((await joined.snapshot()).bindings.get(bob.did)).toMatchObject({
      controller: f.controllerID,
    })
  },
)

test('a member without a role may invite in a controller group', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const inviter = f.groups[1]
  const member = f.members[1]
  if (inviter == null || member == null) throw new Error('Missing inviter')
  expect((await inviter.snapshot()).roster.roles.get(member.did)).toBeUndefined()
  const newcomer = await f.addMember()
  const b = await newcomer.open()
  const controller = await f.bindingFor({ member: newcomer, kind: 'controller' })
  const { request } = await b.prepareJoin({ controller })
  const group = await b.join(await inviter.invite(request))
  await together(...f.groups, group)
})

test('the inviter of another group still needs the role admin', async () => {
  const f = await createTeam({ creatorManaged: false })
  const newcomer = await f.addMember()
  const device = await newcomer.open()
  const { request } = await device.prepareJoin()
  const before = f.hub.commits.length
  await expect(f.member.group.invite(request)).rejects.toThrow('admin')
  expect(f.hub.commits).toHaveLength(before)
  expect(await (await f.member.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test('an invite publishes a newer log in the same commit', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const inviter = f.groups[0]
  const creator = f.members[0]
  if (inviter == null || creator == null) throw new Error('Missing inviter')
  const { manager, log } = await f.extendLog()
  const newcomer = await f.addMember()
  const device = await newcomer.open()
  const controller = await f.bindingFor({ member: newcomer, kind: 'management', manager })
  const { request } = await device.prepareJoin({
    controller: { ...controller, controllerLog: log },
  })
  const before = f.hub.commits.length
  await expect(inviter.invite(request)).rejects.toThrow()
  expect(f.hub.commits).toHaveLength(before)
  expect(await (await creator.ports(f.groupID)).commitJournal.get()).toBeNull()
  const app = await creator.sign(f.groupID, { type: 'app', subject: creator.did, value: 'invite' })
  const joined = await device.join(
    await inviter.invite(request, { controllerLog: log, ledgerEntries: [app] }),
  )
  await together(...f.groups, joined)
  for (const group of [...f.groups, joined]) {
    const snapshot = await group.snapshot()
    expect(snapshot.registry.controllers.get(f.controllerID)?.recordedLog?.events).toEqual(
      log.events,
    )
    expect(snapshot.ledger.map(({ token }) => token)).toContain(app)
  }
})

test('a key package for a management device that only the given log contains', async () => {
  const f = await controllerFixture()
  const { manager, log } = await f.extendLog()
  const member = await f.addMember()
  const device = await member.open()
  const controller = await f.bindingFor({ member, kind: 'management', manager })
  const storageCalls = vi.spyOn(member.base, 'device')
  const failure = await device.prepareJoin({ controller }).then(
    () => null,
    (error: unknown) => error,
  )
  expect(DeviceErrors.isDirect(failure, 'CONTROLLER_LOG_MISSING')).toBe(true)
  expect(storageCalls).not.toHaveBeenCalled()
  const pending = await device.prepareJoin({ controller: { ...controller, controllerLog: log } })
  const digest = await blake3B64U({ input: pending.request })
  expect((await (await member.base.device(member.base.base)).joins.find(digest))?.status).toBe(
    'pending',
  )
})

test('a controller key package needs a resolver before any request is stored', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const controller = await f.bindingFor({ member, kind: 'controller' })
  const storage = { ...member.base, resolveControllerChain: undefined }
  const device = await member.open({ storage })
  const writes = vi.spyOn(storage, 'device')
  const failure = await device.prepareJoin({ controller }).then(
    () => null,
    (error: unknown) => error,
  )
  expect(DeviceErrors.isDirect(failure, 'CONTROLLER_CHAINS_MISSING')).toBe(true)
  expect(writes).not.toHaveBeenCalled()
})

test.each([true, false])(
  'a delegated key package is judged by the inviter (direct: %s)',
  async (directGrantsOnly) => {
    const f = await controllerFixture()
    const creator = await f.addMember()
    const member = await f.addMember()
    const controller = await f.bindingFor({ member: creator, kind: 'controller' })
    const delegated = await f.bindingFor({ member, kind: 'delegated' })
    const a = await creator.open()
    const b = await member.open()
    const group = await a.createGroup({
      hub: teamURL,
      anchored: false,
      controller: { ...controller, log: f.log, directGrantsOnly },
    })
    await active(group)
    const { request } = await b.prepareJoin({ controller: delegated })
    if (directGrantsOnly) {
      await expect(group.invite(request)).rejects.toThrow('chain-depth')
      expect(await (await creator.ports(group.id)).commitJournal.get()).toBeNull()
    } else {
      const joined = await b.join(await group.invite(request))
      await together(group, joined)
    }
  },
)

test('permission is refused in a controller group before the journal', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const group = f.groups[0]
  const creator = f.members[0]
  if (group == null || creator == null) throw new Error('Missing creator')
  const member = await f.addMember()
  const device = await member.open()
  const controller = await f.bindingFor({ member, kind: 'controller' })
  const { request } = await device.prepareJoin({ controller })
  const before = f.hub.commits.length
  const failure = await group.invite(request, { permission: 'member' }).then(
    () => null,
    (error: unknown) => error,
  )
  expect(DeviceErrors.isDirect(failure, 'GROUP_OPERATION_UNSUPPORTED')).toBe(true)
  expect(f.hub.commits).toHaveLength(before)
  expect(await (await creator.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test('a controller log is refused in other groups before the journal', async () => {
  const f = await controllerFixture()
  const creator = await f.addMember()
  const member = await f.addMember()
  const a = await creator.open()
  const b = await member.open()
  const group = await a.createGroup({ hub: teamURL, anchored: false })
  await active(group)
  const { request } = await b.prepareJoin()
  const failure = await group.invite(request, { controllerLog: f.log }).then(
    () => null,
    (error: unknown) => error,
  )
  expect(DeviceErrors.isDirect(failure, 'GROUP_OPERATION_UNSUPPORTED')).toBe(true)
  expect(await (await creator.ports(group.id)).commitJournal.get()).toBeNull()
})

test.each([false, true])(
  'an invite naming another controller is refused and its request stays usable (controlled: %s)',
  async (controlled) => {
    const f = await controllerFixture()
    const creator = await f.addMember()
    const member = await f.addMember()
    const controller = await f.bindingFor({ member: creator, kind: 'controller' })
    const recipient = await f.bindingFor({ member, kind: 'controller' })
    const a = await creator.open()
    const b = await member.open()
    const group = await a.createGroup({
      hub: teamURL,
      anchored: false,
      ...(controlled ? { controller: { ...controller, log: f.log } } : {}),
    })
    await active(group)
    const { request } = await b.prepareJoin(controlled ? { controller: recipient } : undefined)
    const original = await group.invite(request)
    const { body, requestDigest } = await verifyInvite({ bytes: original, recipient: member.did })
    const other = await signInvite({
      identity: creator.identity,
      recipient: member.did,
      requestDigest,
      body: { ...body, controller: 'did:kokuin:other' },
    })
    const failure = await b.join(other).then(
      () => null,
      (error: unknown) => error,
    )
    expect(DeviceErrors.isDirect(failure, 'WELCOME_MISMATCH')).toBe(true)
    expect(
      (await (await member.base.device(member.base.base)).joins.find(requestDigest))?.status,
    ).toBe('pending')
    const { controller: _controller, ...unstated } = body
    const legacy = await signInvite({
      identity: creator.identity,
      recipient: member.did,
      requestDigest,
      body: unstated,
    })
    await active(await b.join(legacy))
  },
)

test('an unreachable controller chain does not use up the request', async () => {
  const f = await controllerFixture()
  const creator = await f.addMember()
  const member = await f.addMember()
  const a = await creator.open()
  const b = await member.open()
  const group = await a.createGroup({ hub: teamURL, anchored: false })
  await active(group)
  const controller = await f.bindingFor({ member, kind: 'controller' })
  const { request } = await b.prepareJoin({ controller })
  const invite = await group.invite(request)
  f.chains.available = false
  const failure = await b.join(invite).then(
    () => null,
    (error: unknown) => error,
  )
  expect(MLSErrors.isDirect(failure, 'CONTROLLER_HEAD_UNAVAILABLE')).toBe(true)
  const requestDigest = await blake3B64U({ input: request })
  expect(
    (await (await member.base.device(member.base.base)).joins.find(requestDigest))?.status,
  ).toBe('pending')
  f.chains.available = true
  await active(await b.join(invite))
})

test.each(['renew', 'ledger'] as const)(
  'a rejoin drops pending renewals without a notice and retains ledger receipts (%s)',
  async (kind) => {
    const f = await createControllerTeam({ kinds: ['controller', 'controller'] })
    const creator = f.groups[0]
    const member = f.members[1]
    const oldDevice = f.devices[1]
    const binding = f.bindings[1]
    if (creator == null || member == null || oldDevice == null || binding == null)
      throw new Error('Missing member')
    await oldDevice.dispose()
    const issued = Math.floor(Date.now() / 1000)
    await waitFor(() => expect(Math.floor(Date.now() / 1000)).toBeGreaterThan(issued))
    const replacement = await f.bindingFor({ member, kind: 'controller' })
    const storage = member.base
    const runtime = createRuntime()
    const registry = createDeviceGroupRegistry({ storage, runtime })
    const lost = vi.fn(async () => {})
    const joins = createDeviceJoins({
      device: {
        identity: member.identity,
        storage,
        runtime,
        protocols: {},
        handlers: () => ({}),
        hooks: { commitLost: lost },
      },
      registry,
    })
    const pending = await joins.prepare({ controller: replacement })
    const invite = await creator.invite(pending.request)
    const candidate = (await member.stored(f.groupID)).serialized
    const renewalRecord = encodeCommitRecord({
      kind: 'renew',
      candidate,
      added: [],
      removed: [],
      renewal: binding,
    })
    const ledgerRecord = encodeCommitRecord({ kind: 'ledger', candidate, added: [], removed: [] })
    await member.write(f.groupID, {
      receipts: [
        {
          publishID: 'renew-receipt',
          kind: 'renew',
          outcome: 'lost',
          bodies: [],
          journal: renewalRecord,
        },
        {
          publishID: 'ledger-receipt',
          kind: 'ledger',
          outcome: 'lost',
          bodies: ['app'],
          journal: ledgerRecord,
        },
      ],
    })
    const journal = createDeviceCommitJournal({ storage, groupID: f.groupID })
    await journal.put({
      kind,
      publishID: 'pending',
      epoch: candidate.epoch,
      expectedHead: null,
      commit: new Uint8Array([1]),
      tokens: [],
      bodies: kind === 'ledger' ? ['pending-app'] : [],
      journal: kind === 'renew' ? renewalRecord : ledgerRecord,
    })
    await joins.join(invite)
    expect(await journal.get()).toBeNull()
    const receipts = (await member.read(f.groupID)).receipts
    expect(receipts.map(({ publishID }) => publishID)).toEqual(
      kind === 'renew' ? ['ledger-receipt'] : ['ledger-receipt', 'pending'],
    )
    expect(receipts.every((receipt) => receipt.kind === 'ledger')).toBe(true)
    expect(lost).not.toHaveBeenCalled()
    expect(member.lost).toEqual([])
    await registry.registry.dispose()
  },
)

test('a listed member invite rejects before admission and removal allows another invite', async () => {
  const f = await createTeam({ creatorManaged: false })
  const admit = vi.fn(async () => {})
  await f.creator.device.dispose()
  const creator = await f.creator.open({ hooks: { admitCommit: admit } })
  const group = creator.group(f.groupID)
  if (group == null) throw new Error('Missing group')
  await active(group)
  const { request } = await f.member.device.prepareJoin()
  const before = await group.snapshot()
  const commits = f.hub.commits.length
  await expect(group.invite(request)).rejects.toMatchObject({ reason: 'MEMBER_ALREADY_PRESENT' })
  expect(admit).not.toHaveBeenCalled()
  expect(f.hub.commits).toHaveLength(commits)
  expect(await group.snapshot()).toEqual(before)
  expect(await (await f.creator.ports(f.groupID)).commitJournal.get()).toBeNull()
  await group.remove(f.member.did)
  await expect(group.invite(request)).resolves.toBeInstanceOf(Uint8Array)
})
