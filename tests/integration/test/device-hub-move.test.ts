import {
  type CreateDeviceParams,
  createDevice,
  createHubRegistry,
  type DeviceGroup,
  type DeviceProtocols,
  type DeviceStorage,
} from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { commitLedgerEntries, HUB_ENTRY_TYPE, ROLE_ENTRY_TYPE, signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
})
const oldURL = 'https://old.example/'
const newURL = 'https://new.example/'
const aliasURL = 'https://alias.example/'
const protocols = {
  app: {
    live: {
      type: 'event',
      data: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
    note: {
      type: 'event',
      retain: 'log',
      data: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
} as const satisfies DeviceProtocols
type Group = DeviceGroup<typeof protocols>
const waitFor = (callback: () => unknown) => vi.waitFor(callback, { timeout: 30_000 })

function createHubs() {
  const start = () => wireFixture(cleanup, { chains: false, authorize: () => true })
  const wires = { [oldURL]: start(), [newURL]: start() }
  const wireOf = (url: string) => (url.startsWith(newURL) ? wires[newURL] : wires[oldURL])
  return {
    wireOf,
    runtime: () =>
      createRuntime({
        fetch: async (input) => {
          const url = input instanceof Request ? input.url : String(input)
          return Response.json({ did: wireOf(url).identity.id, protocols: {} })
        },
      }),
  }
}
type Hubs = ReturnType<typeof createHubs>

async function createMember(hubs: Hubs) {
  const identity = await deviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const received: Array<string> = []
  const changed: Array<string> = []
  const blocked = new Set<string>()
  const connected: Array<string> = []
  const open = async (
    from: DeviceStorage<MemoryScope> = storage,
    hubRegistry?: CreateDeviceParams<MemoryScope, typeof protocols>['hubs'],
  ) => {
    const device = await createDevice({
      identity,
      storage: from,
      runtime: hubs.runtime(),
      protocols,
      hubs: hubRegistry,
      handlers: () => ({
        app: {
          live: async ({ data }) => {
            received.push(data.text)
          },
          note: async ({ data }) => {
            received.push(data.text)
          },
        },
      }),
      createHubTransport: ({ dialURL }) => {
        if ([...blocked].some((url) => dialURL.startsWith(url)))
          throw new Error('connection refused')
        const transport = hubs.wireOf(dialURL).openTransport()
        const { origin } = new URL(dialURL)
        connected.push(`${origin}/`)
        void transport.disposed.finally(() => {
          connected.splice(connected.indexOf(`${origin}/`), 1)
        })
        return transport
      },
    })
    device.events.on('hubChanged', ({ hubURL }) => {
      changed.push(hubURL)
    })
    cleanup.push(() => device.dispose().catch(() => {}))
    return device
  }
  const record = async (groupID: string) => {
    const value = await (await storage.device(storage.base)).groups.get(groupID)
    if (value == null) throw new Error('Missing record')
    return value
  }
  const sign = (type: string, input: { groupID: string; subject: string; value: unknown }) =>
    signLedgerEntry({ identity, entry: { type, ...input } })
  return {
    identity,
    storage,
    received,
    changed,
    blocked,
    connected,
    open,
    record,
    sign,
    value: (groupID: string, value: string) =>
      sign('app.value', { groupID, subject: identity.id, value }),
  }
}
type Member = Awaited<ReturnType<typeof createMember>>
type Opened = { device: Awaited<ReturnType<Member['open']>>; group: Group }

async function createTeam(count: number, permission: 'admin' | 'member' = 'admin') {
  const hubs = createHubs()
  const members: Array<Member> = []
  const opened: Array<Opened> = []
  for (let index = 0; index < count; index++) members.push(await createMember(hubs))
  const [first] = members
  if (first == null) throw new Error('Missing member')
  const device = await first.open()
  const group = await device.createGroup({ hub: oldURL, anchored: false })
  opened.push({ device, group })
  for (const member of members.slice(1)) {
    const device = await member.open()
    const { request } = await device.prepareJoin()
    opened.push({
      device,
      group: await device.join(await group.invite(request, { permission })),
    })
  }
  await together(opened.map(({ group }) => group))
  return { hubs, members, opened, groupID: group.id }
}
const send = (group: Group, text: string) =>
  group.protocol('app').dispatch('note', { data: { text } })
const commitValue = async (member: Member, group: Group, value: string) =>
  group.commitLedger({ tokens: [await member.value(group.id, value)] })
const valuesOf = async (group: Group) =>
  (await group.snapshot()).ledger
    .filter((entry) => entry.verified.entry.type === 'app.value')
    .map((entry) => entry.verified.entry.value)
async function together(groups: Array<Group>) {
  await waitFor(async () => {
    const states = await Promise.all(groups.map((group) => group.snapshot()))
    for (const state of states) {
      expect(state.epoch).toBe(states[0]?.epoch)
      expect(state.ledger.map((entry) => entry.token)).toEqual(
        states[0]?.ledger.map((entry) => entry.token),
      )
    }
    for (const group of groups)
      expect(group.health()).toMatchObject({ running: true, activation: 'active', blocked: null })
  })
}
const onHub = (groups: Array<Group>, url: string) =>
  waitFor(() => {
    for (const group of groups) {
      expect(group.hubURL).toBe(url)
      expect(group.health().move).toBeNull()
    }
  })
const groupOf = (device: Opened['device'], groupID: string): Group => {
  const group = device.group(groupID)
  if (group == null) throw new Error('Missing group')
  return group
}
const part = <TValue>(values: Array<TValue>, index: number): TValue => {
  const value = values[index]
  if (value == null) throw new Error('Missing part')
  return value
}
const storeIDOf = async (hubs: Hubs, url: string): Promise<string> => {
  const connection = hubs.wireOf(url).connect(await deviceIdentity())
  return (await connection.raw.info()).storeID
}

test('two members follow an admin to another hub and keep every message', async () => {
  const { members, opened } = await createTeam(3)
  const [alice, bob, carol] = [part(members, 0), part(members, 1), part(members, 2)]
  const groups = opened.map(({ group }) => group)
  const [a, b] = [part(groups, 0), part(groups, 1)]
  await send(a, 'just before')
  const moving = a.setHub({ hub: newURL })
  const during = send(b, 'during').catch(() => send(b, 'during'))
  await moving
  await onHub(groups, newURL)
  await during
  await together(groups)
  await commitValue(bob, b, 'from bob')
  await together(groups)
  expect(await valuesOf(a)).toEqual(['from bob'])
  await send(a, 'after')
  await waitFor(() => {
    expect(new Set(carol.received)).toEqual(new Set(['just before', 'during', 'after']))
    expect(new Set(bob.received)).toEqual(new Set(['just before', 'after']))
    expect(new Set(alice.received)).toEqual(new Set(['during']))
  })
  for (const { changed } of members) expect(changed).toEqual([newURL])
}, 120_000)

test('a commit that loses against a move is refused and can be made again', async () => {
  const { members, opened } = await createTeam(2)
  const groups = opened.map(({ group }) => group)
  const [a, b] = [part(groups, 0), part(groups, 1)]
  const bob = part(members, 1)
  const built = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const token = await bob.value(b.id, 'late')
  const losing = b.commit({
    build: async ({ group }) => {
      const result = await commitLedgerEntries({ group, identity: bob.identity, tokens: [token] })
      built.resolve()
      await gate.promise
      return { kind: 'ledger', result }
    },
  })
  const refused = expect(losing).rejects.toMatchObject({ name: 'HubChangingError' })
  await built.promise
  await a.setHub({ hub: newURL })
  gate.resolve()
  await refused
  await onHub(groups, newURL)
  await together(groups)
  expect(await valuesOf(b)).toEqual([])
  await b.commitLedger({ tokens: [token] })
  await together(groups)
  expect(await valuesOf(a)).toEqual(['late'])
}, 120_000)

test('a member that was away follows from hub to hub and back', async () => {
  const { members, opened, groupID } = await createTeam(2)
  const { group: a } = part(opened, 0)
  const bob = part(members, 1)
  await part(opened, 1).device.dispose()
  await a.setHub({ hub: newURL })
  await commitValue(part(members, 0), a, 'on the new hub')
  await a.setHub({ hub: oldURL })
  await commitValue(part(members, 0), a, 'back')
  const b = groupOf(await bob.open(), groupID)
  await waitFor(() => expect(bob.changed).toEqual([newURL, oldURL]))
  await onHub([a, b], oldURL)
  await together([a, b])
  expect(await valuesOf(b)).toEqual(['on the new hub', 'back'])
}, 120_000)

for (const permission of ['member', 'admin'] as const) {
  test(`a follower with the ${permission} role arrives after a crash at every durable write`, async () => {
    const { members, opened, groupID } = await createTeam(2, permission)
    const { group: a } = part(opened, 0)
    const [alice, bob] = [part(members, 0), part(members, 1)]
    await part(opened, 1).device.dispose()
    let url = newURL
    let finished = false
    for (let write = 1; !finished; write++) {
      await a.setHub({ hub: url })
      const crash = createCrashingStorage(bob.storage)
      const device = await bob.open(crash.storage)
      const crashed = () =>
        crash.storage.device(crash.storage.base).then(
          () => false,
          () => true,
        )
      crash.crashAfter(write)
      const target = url
      await waitFor(async () =>
        expect(
          (await crashed()) ||
            ((await bob.record(groupID)).designatedHubURL === target &&
              device.group(groupID)?.health().activation === 'active'),
        ).toBe(true),
      )
      const { designatedHubURL } = await bob.record(groupID)
      finished = designatedHubURL === url
      await device.dispose().catch(() => {})
      const again = await bob.open()
      const b = groupOf(again, groupID)
      await onHub([a, b], url)
      await together([a, b])
      await commitValue(alice, a, `write ${write}`)
      await together([a, b])
      await again.dispose()
      if (finished) expect(write).toBeGreaterThan(3)
      url = url === newURL ? oldURL : newURL
    }
  }, 180_000)
}

for (const order of ['removal first', 'move first'] as const) {
  test(`a removed member does not follow, ${order}`, async () => {
    const { members, opened, groupID } = await createTeam(3)
    const [alice, bob] = [part(members, 0), part(members, 1)]
    const { group: a } = part(opened, 0)
    const { group: c } = part(opened, 2)
    await part(opened, 1).device.dispose()
    const demotion = await alice.sign(ROLE_ENTRY_TYPE, {
      groupID,
      subject: bob.identity.id,
      value: 'member',
    })
    if (order === 'move first') await a.setHub({ hub: newURL })
    await a.remove(bob.identity.id, { ledgerEntries: [demotion] })
    if (order === 'removal first') await a.setHub({ hub: newURL })
    await onHub([a, c], newURL)
    await together([a, c])
    const device = await bob.open()
    await waitFor(async () =>
      expect(await bob.record(groupID)).toMatchObject({ status: 'removed', hubChange: null }),
    )
    expect(device.failedGroups()).toEqual([])
    expect(bob.changed).toEqual(order === 'move first' ? [newURL] : [])
  }, 120_000)
}

test('an entry of a member without the admin role moves nobody', async () => {
  const { hubs, members, opened, groupID } = await createTeam(2)
  const groups = opened.map(({ group }) => group)
  const [a, b] = [part(groups, 0), part(groups, 1)]
  const [alice, bob] = [part(members, 0), part(members, 1)]
  const token = await bob.sign(HUB_ENTRY_TYPE, {
    groupID,
    subject: groupID,
    value: {
      hubURL: newURL,
      hubStoreID: await storeIDOf(hubs, newURL),
      serverDID: hubs.wireOf(newURL).identity.id,
    },
  })
  await a.commitLedger({
    tokens: [
      await alice.sign(ROLE_ENTRY_TYPE, { groupID, subject: bob.identity.id, value: 'member' }),
    ],
  })
  await together(groups)
  await expect(a.commitLedger({ tokens: [token] })).rejects.toThrow()
  await expect(b.commitLedger({ tokens: [token] })).rejects.toThrow()
  await commitValue(alice, a, 'still here')
  await together(groups)
  expect(await valuesOf(b)).toEqual(['still here'])
  expect((await a.snapshot()).hub).toBeNull()
  await onHub(groups, oldURL)
}, 120_000)

test('an old invite brings a new member to the current hub after two moves', async () => {
  const { hubs, opened, members } = await createTeam(1)
  const { group: a } = part(opened, 0)
  const late = await createMember(hubs)
  const device = await late.open()
  const invite = await a.invite((await device.prepareJoin()).request)
  await a.setHub({ hub: newURL })
  await commitValue(part(members, 0), a, 'between')
  await a.setHub({ hub: oldURL })
  await a.setHub({ hub: newURL })
  const group = await device.join(invite)
  await onHub([a, group], newURL)
  await together([a, group])
  await waitFor(() => expect(late.changed).toEqual([newURL, oldURL, newURL]))
  await send(a, 'welcome')
  await waitFor(() => expect(late.received).toContain('welcome'))
}, 120_000)

async function prune(hubs: Hubs, url: string) {
  const now = Date.now()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.setSystemTime(now + 29 * 24 * 60 * 60 * 1000)
    await hubs.wireOf(url).store.purge({ olderThan: 0 })
  } finally {
    vi.useRealTimers()
  }
}

test('a member that recovers past two moves stays on the hub the group came back to', async () => {
  const { hubs, members, opened, groupID } = await createTeam(2)
  const [alice, bob] = [part(members, 0), part(members, 1)]
  const { group: a } = part(opened, 0)
  await part(opened, 1).device.dispose()
  await a.setHub({ hub: newURL })
  await a.setHub({ hub: oldURL })
  await prune(hubs, oldURL)
  await commitValue(alice, a, 'retained')
  const b = groupOf(await bob.open(), groupID)
  await together([a, b])
  await onHub([a, b], oldURL)
  expect(await valuesOf(b)).toEqual(['retained'])
  expect(bob.changed).toEqual([])
}, 120_000)

test('messages owed from the old hub are delivered before the switch', async () => {
  const { hubs, members, opened, groupID } = await createTeam(2)
  const { group: a } = part(opened, 0)
  const bob = part(members, 1)
  await part(opened, 1).device.dispose()
  await send(a, 'left behind')
  await waitFor(async () => {
    const { storage } = part(members, 0)
    expect(await (await storage.group(storage.base, groupID)).appOutbox.list()).toEqual([])
  })
  const wire = hubs.wireOf(newURL)
  const { groups } = await bob.storage.device(bob.storage.base)
  const hubChange = {
    hubURL: newURL,
    hubStoreID: await storeIDOf(hubs, newURL),
    serverDID: wire.identity.id,
    readOwed: true,
  }
  expect(await groups.replace({ ...(await bob.record(groupID)), hubChange })).toBe(true)
  bob.blocked.add(oldURL)
  const device = await bob.open()
  const b = groupOf(device, groupID)
  await waitFor(() => expect(b.health().move).toMatchObject({ step: 'leaving' }))
  expect((await bob.record(groupID)).hubChange?.readOwed).toBe(true)
  expect(bob.received).toEqual([])
  bob.blocked.clear()
  await device.networkChanged()
  await onHub([b], newURL)
  await waitFor(() => expect(bob.received).toEqual(['left behind']))
}, 120_000)

test('presence is announced again on the new hub', async () => {
  const { members, opened } = await createTeam(2)
  const [first, second] = [part(opened, 0), part(opened, 1)]
  const groups = [first.group, second.group]
  await second.device.setPresence({ label: 'Bob', availability: 'interactive', capabilities: [] })
  const bob = part(members, 1).identity.id
  const announcement = async (member: Member, memberDID: string) =>
    (
      await (
        await member.storage.device(member.storage.base)
      ).presence.listAnnouncements(first.group.id)
    ).find((item) => item.memberDID === memberDID)
  await waitFor(async () => expect(await announcement(part(members, 0), bob)).toBeDefined())
  await first.group.setHub({ hub: newURL })
  await onHub(groups, newURL)
  await together(groups)
  await waitFor(async () => expect(await announcement(part(members, 1), bob)).toBeDefined())
}, 120_000)

test('a member that cannot reach the new hub waits and follows later', async () => {
  const { members, opened, groupID } = await createTeam(2)
  const [alice, bob] = [part(members, 0), part(members, 1)]
  const { group: a } = part(opened, 0)
  const { device, group: b } = part(opened, 1)
  bob.blocked.add(newURL)
  await a.setHub({ hub: newURL })
  await commitValue(alice, a, 'ahead')
  await waitFor(() => expect(b.health().move).toMatchObject({ hubURL: newURL, step: 'checking' }))
  await expect(commitValue(bob, b, 'refused')).rejects.toMatchObject({ name: 'HubChangingError' })
  await send(b, 'held')
  expect((await bob.record(groupID)).designatedHubURL).toBe(oldURL)
  expect(await valuesOf(b)).toEqual([])
  bob.blocked.clear()
  await device.networkChanged()
  await onHub([a, b], newURL)
  await together([a, b])
  expect(await valuesOf(b)).toEqual(['ahead'])
  await waitFor(() => expect(alice.received).toEqual(['held']))
}, 120_000)

test('a member keeps its log and position when only the address of the store changes', async () => {
  const { hubs, members, opened, groupID } = await createTeam(2)
  const groups = opened.map(({ group }) => group)
  const [a, b] = [part(groups, 0), part(groups, 1)]
  const [alice, bob] = [part(members, 0), part(members, 1)]
  await send(a, 'one')
  await waitFor(() => expect(bob.received).toEqual(['one']))
  const token = await alice.sign(HUB_ENTRY_TYPE, {
    groupID,
    subject: groupID,
    value: {
      hubURL: aliasURL,
      hubStoreID: await storeIDOf(hubs, oldURL),
      serverDID: hubs.wireOf(oldURL).identity.id,
    },
  })
  await a.commitLedger({ tokens: [token] })
  await onHub(groups, aliasURL)
  await together(groups)
  await send(a, 'two')
  await waitFor(() => expect(bob.received).toEqual(['one', 'two']))
  await commitValue(bob, b, 'after')
  await together(groups)
  expect(await valuesOf(a)).toEqual(['after'])
}, 120_000)

test('two groups that move to a new address of their hub end with one connection', async () => {
  const { members, opened } = await createTeam(2)
  const [alice, bob] = [part(members, 0), part(members, 1)]
  const [first, second] = [part(opened, 0), part(opened, 1)]
  const other = await first.device.createGroup({ hub: oldURL, anchored: false })
  const { request } = await second.device.prepareJoin()
  const joined = await second.device.join(await other.invite(request, { permission: 'admin' }))
  await together([other, joined])
  await first.group.setHub({ hub: aliasURL })
  await onHub([first.group, second.group], aliasURL)
  await other.setHub({ hub: aliasURL })
  await onHub([other, joined], aliasURL)
  await waitFor(() => {
    expect(alice.connected).toEqual([aliasURL])
    expect(bob.connected).toEqual([aliasURL])
  })
  await together([first.group, second.group])
  await together([other, joined])
  for (const [index, [from, to]] of [
    [first.group, second.group],
    [other, joined],
  ].entries()) {
    if (from == null || to == null) throw new Error('Missing group')
    await send(from, `logged ${index}`)
    await from.protocol('app').dispatch('live', { data: { text: `live ${index}` } })
    await to.protocol('app').dispatch('live', { data: { text: `answer ${index}` } })
  }
  await waitFor(() => {
    expect(new Set(bob.received)).toEqual(new Set(['logged 0', 'live 0', 'logged 1', 'live 1']))
    expect(new Set(alice.received)).toEqual(new Set(['answer 0', 'answer 1']))
  })
  expect(alice.connected).toEqual([aliasURL])
  expect(bob.connected).toEqual([aliasURL])
}, 120_000)

for (const [state, permission] of [
  ['stranded on', 'admin'],
  ['cut off from', 'member'],
] as const) {
  test(`a member ${state} the old hub arrives when it is removed and invited again`, async () => {
    const { hubs, members, opened, groupID } = await createTeam(2, permission)
    const [alice, bob] = [part(members, 0), part(members, 1)]
    const { group: a } = part(opened, 0)
    await part(opened, 1).device.dispose()
    await commitValue(alice, a, 'missed')
    await a.setHub({ hub: newURL })
    if (state === 'stranded on') await prune(hubs, oldURL)
    else bob.blocked.add(oldURL)
    await commitValue(alice, a, 'ahead')
    const device = await bob.open()
    const b = groupOf(device, groupID)
    if (state === 'stranded on') {
      await waitFor(() => expect(b.health()).toMatchObject({ recovery: 'stranded', move: null }))
      await expect(commitValue(bob, b, 'refused')).rejects.toBeInstanceOf(Error)
    }
    expect(await bob.record(groupID)).toMatchObject({
      designatedHubURL: oldURL,
      hubChange: null,
      source: { hubURL: oldURL },
    })
    expect(await valuesOf(b)).toEqual([])
    expect(await valuesOf(a)).toEqual(['missed', 'ahead'])
    expect(bob.changed).toEqual([])
    const { request } = await device.prepareJoin()
    const { epoch } = await a.snapshot()
    await expect(a.invite(request, { permission })).rejects.toMatchObject({
      reason: 'MEMBER_ALREADY_PRESENT',
    })
    expect((await a.snapshot()).epoch).toBe(epoch)
    await a.remove(bob.identity.id)
    const again = await device.join(await a.invite(request, { permission }))
    await onHub([a, again], newURL)
    await together([a, again])
    const { members: listed } = await a.snapshot()
    expect(listed.filter(({ id }) => id === bob.identity.id)).toHaveLength(1)
    expect(bob.changed).toEqual([newURL])
    await waitFor(() => expect(bob.connected).toEqual([newURL]))
    await send(a, 'welcome back')
    await send(again, 'thanks')
    await waitFor(() => {
      expect(bob.received).toEqual(['welcome back'])
      expect(alice.received).toEqual(['thanks'])
    })
  }, 120_000)
}

test('setHub ends when another member removes this device while it waits', async () => {
  const { members, opened, groupID } = await createTeam(2)
  const [alice, bob] = [part(members, 0), part(members, 1)]
  const { group: a } = part(opened, 0)
  await part(opened, 1).device.dispose()
  alice.blocked.add(aliasURL)
  const registry = createHubRegistry()
  const gate = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  let checks = 0
  const device = await bob.open(bob.storage, {
    acquire: (input) => {
      const lease = registry.acquire(input)
      if (input.hubURL !== aliasURL) return lease
      return {
        ...lease,
        get connected() {
          return lease.connected
        },
        get connectionGate() {
          return lease.connectionGate
        },
        get chain() {
          return lease.chain
        },
        info: async () => {
          if (++checks > 1) {
            waiting.resolve()
            await gate.promise
          }
          if (lease.info == null) throw new Error('Missing info')
          return lease.info()
        },
      }
    },
  })
  const b = groupOf(device, groupID)
  await together([a, b])
  const ended = expect(b.setHub({ hub: aliasURL })).rejects.toThrow('Group is not active')
  await waiting.promise
  const demotion = await alice.sign(ROLE_ENTRY_TYPE, {
    groupID,
    subject: bob.identity.id,
    value: 'member',
  })
  await waitFor(() => expect(a.health().move).toMatchObject({ hubURL: aliasURL }))
  await a.remove(bob.identity.id, { ledgerEntries: [demotion] })
  await ended
  expect(await bob.record(groupID)).toMatchObject({
    status: 'removed',
    designatedHubURL: oldURL,
    hubChange: null,
  })
  gate.resolve()
  await waitFor(() => expect(bob.connected).toEqual([]))
  expect(bob.changed).toEqual([])
}, 120_000)
