import {
  createDevice,
  type Device,
  type DeviceGroup,
  type DeviceProtocols,
  type InviteParams,
} from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { signLedgerEntry } from '@kumiai/mls'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const oldURL = 'https://old.example/'
const newURL = 'https://new.example/'
const protocols = {
  app: { note: { type: 'event', retain: 'log' } },
} as const satisfies DeviceProtocols
type TestDevice = Device<typeof protocols>
type Group = DeviceGroup<typeof protocols>
const waitFor = (callback: () => unknown) => vi.waitFor(callback, { timeout: 30_000 })

const isCommit = (payload: Uint8Array): boolean => {
  try {
    return decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.commit
  } catch {
    return false
  }
}
function createHub() {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const commits: Array<{ topicID: string; sequenceID: string }> = []
  const publish = wire.store.publish.bind(wire.store)
  vi.spyOn(wire.store, 'publish').mockImplementation(async (params) => {
    const result = await publish(params)
    if (isCommit(params.payload))
      commits.push({ topicID: params.topicID, sequenceID: result.sequenceID })
    return result
  })
  const trimBeforeLast = async () => {
    const commit = commits.at(-1)
    if (commit == null) throw new Error('Missing commit')
    await wire.store.trim({ topicID: commit.topicID, before: commit.sequenceID })
  }
  return { ...wire, trimBeforeLast }
}
type Hubs = Record<typeof oldURL | typeof newURL, ReturnType<typeof createHub>>

async function createMember(hubs: Hubs) {
  const identity = await deviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const hubOf = (url: string) => (url.startsWith(newURL) ? hubs[newURL] : hubs[oldURL])
  const open = async (): Promise<TestDevice> => {
    const device = await createDevice({
      hubs: unpacedHubs(),
      identity,
      storage,
      runtime: createRuntime({
        fetch: async (input) => {
          const url = input instanceof Request ? input.url : String(input)
          return Response.json({ did: hubOf(url).identity.id, protocols: {} })
        },
      }),
      protocols,
      handlers: () => ({ app: { note: async () => {} } }),
      createHubTransport: ({ dialURL }) => hubOf(dialURL).openTransport(),
    })
    cleanup.push(() => device.dispose().catch(() => {}))
    return device
  }
  return { identity, open }
}
type JoinParams = { from: Group; device: TestDevice; permission?: InviteParams['permission'] }
const join = async ({ from, device, permission }: JoinParams): Promise<Group> => {
  const { request } = await device.prepareJoin()
  return await device.join(await from.invite(request, { permission }))
}
const together = (...groups: Array<Group>) =>
  waitFor(async () => {
    const states = await Promise.all(groups.map((group) => group.snapshot()))
    for (const state of states) {
      expect(state.epoch).toBe(states[0]?.epoch)
      expect(state.removedDIDs).toEqual(states[0]?.removedDIDs)
    }
    for (const group of groups)
      expect(group.health()).toMatchObject({
        activation: 'active',
        blocked: null,
        recovery: 'idle',
        running: true,
      })
  })
const watchRecoveries = (device: TestDevice): Array<string> => {
  const states: Array<string> = []
  device.events.on('healthChanged', ({ health }) => {
    if (health.recovery !== 'idle') states.push(health.recovery)
  })
  return states
}
const isRemoved = (group: Group) => waitFor(() => expect(group.status).toBe('removed'))

async function createTeam() {
  const hubs: Hubs = { [oldURL]: createHub(), [newURL]: createHub() }
  const creator = await createMember(hubs)
  const manager = await createMember(hubs)
  const member = await createMember(hubs)
  const creatorDevice = await creator.open()
  const managerDevice = await manager.open()
  const memberDevice = await member.open()
  const creatorGroup = await creatorDevice.createGroup({
    hub: oldURL,
    anchored: false,
    creatorManaged: true,
  })
  const managerGroup = await join({
    from: creatorGroup,
    device: managerDevice,
    permission: 'admin',
  })
  const memberGroup = await join({ from: creatorGroup, device: memberDevice })
  await together(creatorGroup, managerGroup, memberGroup)
  const note = (value: string) =>
    signLedgerEntry({
      identity: manager.identity,
      entry: { type: 'app.value', groupID: creatorGroup.id, subject: manager.identity.id, value },
    })
  return {
    hubs,
    note,
    creator: { ...creator, device: creatorDevice, group: creatorGroup },
    manager: { ...manager, device: managerDevice, group: managerGroup },
    member: { ...member, device: memberDevice, group: memberGroup },
    addMember: () => createMember(hubs),
  }
}

test('the creator decides who is in the group, on both hubs', async () => {
  const { creator, manager, member, addMember } = await createTeam()
  const { request } = await (await (await addMember()).open()).prepareJoin()
  await expect(manager.group.invite(request)).rejects.toMatchObject({ reason: 'COMMIT_DENIED' })
  await expect(manager.group.setHub({ hub: newURL })).rejects.toMatchObject({
    reason: 'HUB_CHANGE_DENIED',
  })

  await creator.group.remove(member.identity.id)
  await isRemoved(member.group)
  const again = await join({ from: creator.group, device: member.device })
  await together(creator.group, manager.group, again)

  await creator.group.setHub({ hub: newURL })
  await waitFor(() => {
    for (const group of [creator.group, manager.group, again]) expect(group.hubURL).toBe(newURL)
  })
  await together(creator.group, manager.group, again)

  await manager.group.remove(member.identity.id, { permanent: true })
  await isRemoved(again)
  await together(creator.group, manager.group)
  expect((await creator.group.snapshot()).removedDIDs.size).toBe(1)
  const { request: banned } = await member.device.prepareJoin()
  await expect(creator.group.invite(banned)).rejects.toMatchObject({ name: 'RemovedMemberError' })
}, 120_000)

test('a creator that missed a removal the hub has deleted recovers before it invites', async () => {
  const { hubs, note, creator, manager, member, addMember } = await createTeam()
  await creator.device.dispose()
  await manager.group.remove(member.identity.id, { permanent: true })
  await manager.group.commitLedger({ tokens: [await note('later')] })
  await hubs[oldURL].trimBeforeLast()
  await manager.device.dispose()

  const group = (await creator.open()).group(creator.group.id)
  if (group == null) throw new Error('Missing group')
  const newcomer = await (await addMember()).open()
  const { request } = await newcomer.prepareJoin()
  await expect(group.invite(request)).rejects.toMatchObject({ reason: 'GROUP_STATE_UNPROVEN' })
  expect((await group.snapshot()).removedDIDs.size).toBe(0)

  const managerGroup = (await manager.open()).group(creator.group.id)
  if (managerGroup == null) throw new Error('Missing group')
  await group.recover().catch(() => {})
  await together(group, managerGroup)
  expect((await group.snapshot()).removedDIDs.size).toBe(1)
  await together(group, managerGroup, await newcomer.join(await group.invite(request)))
}, 120_000)

test('a new member joins a log that the hub has shortened', async () => {
  const { hubs, note, creator, manager, addMember } = await createTeam()
  const early = await (await addMember()).open()
  const earlyRecoveries = watchRecoveries(early)
  const { request } = await early.prepareJoin()
  const invite = await creator.group.invite(request)
  await hubs[oldURL].trimBeforeLast()
  const first = await early.join(invite)
  await together(creator.group, manager.group, first)
  await manager.group.commitLedger({ tokens: [await note('one')] })
  await together(creator.group, manager.group, first)
  expect(earlyRecoveries).toEqual([])

  const late = await (await addMember()).open()
  const lateRecoveries = watchRecoveries(late)
  const { request: lateRequest } = await late.prepareJoin()
  const lateInvite = await creator.group.invite(lateRequest)
  await manager.group.commitLedger({ tokens: [await note('two')] })
  await manager.group.commitLedger({ tokens: [await note('three')] })
  await hubs[oldURL].trimBeforeLast()
  const second = await late.join(lateInvite)
  await waitFor(() => expect(lateRecoveries).not.toEqual([]))
  await together(creator.group, manager.group, first, second)
}, 120_000)
