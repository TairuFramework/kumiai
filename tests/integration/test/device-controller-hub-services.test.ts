import { Client } from '@enkaku/client'
import { serve } from '@enkaku/server'
import {
  type CreateDeviceParams,
  createDevice,
  type DeviceGroup,
  type PresenceProfile,
} from '@kumiai/device'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { unpacedHubs } from './fixtures/device.js'
import { controllerHubURL, deviceControllerFixture } from './fixtures/device-controllers.js'

const nextURL = 'https://next.example/'
const thirdURL = 'https://third.example/'
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const protocols = {
  chat: { note: { type: 'event' as const, retain: 'log' as const } },
  files: { note: { type: 'event' as const, retain: 'log' as const } },
}
const tunnelProtocol = {
  size: { type: 'request', param: { type: 'string' }, result: { type: 'number' } },
} as const
const profile: PresenceProfile = {
  label: 'device',
  availability: 'interactive',
  capabilities: ['chat', 'files', 'transfer', 'opaque'].map((protocol) => ({
    protocol,
    version: 1,
    transports: null,
  })),
}
const active = (...groups: Array<DeviceGroup<typeof protocols>>) =>
  vi.waitFor(
    () => {
      for (const group of groups)
        expect(group.health()).toMatchObject({ running: true, activation: 'active', blocked: null })
    },
    { timeout: 20_000 },
  )

async function fixture() {
  const f = await deviceControllerFixture(cleanup)
  const next = wireFixture(cleanup, {
    chains: false,
    authorize: () => true,
    clock: () => Math.floor(Date.now() / 1000),
  })
  const third = wireFixture(cleanup, {
    chains: false,
    authorize: () => true,
    clock: () => Math.floor(Date.now() / 1000),
  })
  const wireFor = (url: string) =>
    url.startsWith(nextURL) ? next : url.startsWith(thirdURL) ? third : f.wire
  const received = Array.from({ length: 4 }, () => ({ chat: 0, files: 0 }))
  const selectors = Array.from({ length: 4 }, () =>
    vi.fn(({ anchor }: { anchor: { app?: unknown } }) => {
      const files =
        anchor.app != null &&
        typeof anchor.app === 'object' &&
        'kind' in anchor.app &&
        anchor.app.kind === 'files'
      return {
        protocols: [files ? ('files' as const) : ('chat' as const)],
        tunnels: files ? ['transfer'] : [],
      }
    }),
  )
  const open = async (
    index: number,
    options: Pick<CreateDeviceParams<MemoryScope, typeof protocols>, 'hooks' | 'controllers'> = {},
  ) => {
    const identity = f.identities[index]
    const storage = f.storage[index]
    const seen = received[index]
    const servicesFor = selectors[index]
    if (identity == null || storage == null || seen == null || servicesFor == null)
      throw new Error('Missing fixture')
    const device = await createDevice({
      identity,
      storage,
      runtime: createRuntime({
        fetch: async (input) =>
          Response.json({
            did: wireFor(input instanceof Request ? input.url : String(input)).identity.id,
            protocols: {},
          }),
      }),
      protocols,
      ...options,
      handlers: () => ({
        chat: {
          note: async () => {
            seen.chat++
          },
        },
        files: {
          note: async () => {
            seen.files++
          },
        },
      }),
      servicesFor,
      presence: profile,
      tunnels: {
        transfer: {
          serve: ({ transport }) =>
            serve<typeof tunnelProtocol>({
              transport,
              protocol: tunnelProtocol,
              requireAuth: false,
              handlers: { size: ({ param }) => param.length },
            }),
        },
      },
      hubs: unpacedHubs(),
      createHubTransport: ({ dialURL }) => wireFor(dialURL).openTransport(),
    })
    cleanup.push(() => device.dispose())
    return device
  }
  return { ...f, open, received, selectors, next, third }
}

test('two controller groups retain different services across a real hub move', async () => {
  const f = await fixture()
  const alice = await f.open(0)
  const bob = await f.open(1)
  const chat = await alice.createGroup({
    hub: controllerHubURL,
    anchored: false,
    anchorApp: { kind: 'chat' },
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  const files = await alice.createGroup({
    hub: controllerHubURL,
    anchored: false,
    anchorApp: { kind: 'files' },
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  const join = async (group: DeviceGroup<typeof protocols>) =>
    bob.join(
      await group.invite(
        (
          await bob.prepareJoin({
            controller: { ...(await f.bindingFor(1)), controllerLog: f.log },
          })
        ).request,
      ),
    )
  const bChat = await join(chat)
  const bFiles = await join(files)
  await active(chat, files, bChat, bFiles)
  await chat.protocol('chat').dispatch('note')
  await files.protocol('files').dispatch('note')
  await vi.waitFor(() => expect(f.received[1]).toEqual({ chat: 1, files: 1 }), { timeout: 20_000 })
  expect(() => chat.protocol('files')).toThrow(
    expect.objectContaining({ reason: 'PROTOCOL_NOT_IN_GROUP' }),
  )
  expect(() => files.protocol('chat')).toThrow(
    expect.objectContaining({ reason: 'PROTOCOL_NOT_IN_GROUP' }),
  )
  const client = new Client<typeof tunnelProtocol>({
    transport: await files.tunnel<typeof tunnelProtocol>({
      protocol: 'transfer',
      memberDID: bob.did,
    }),
  })
  expect(await client.request('size', { param: 'hello' })).toBe(5)
  await client.dispose()
  await expect(chat.tunnel({ protocol: 'transfer', memberDID: bob.did })).rejects.toMatchObject({
    reason: 'PROTOCOL_NOT_IN_GROUP',
  })
  await vi.waitFor(
    async () => {
      expect(
        (await bChat.members.list())[0]?.profile.capabilities.map(({ protocol }) => protocol),
      ).toEqual(['chat'])
      expect(
        (await bFiles.members.list())[0]?.profile.capabilities.map(({ protocol }) => protocol),
      ).toEqual(['files', 'transfer'])
    },
    { timeout: 20_000 },
  )
  expect(
    (await bChat.members.query({ timeoutMs: 2000 }))[0]?.profile.capabilities.map(
      ({ protocol }) => protocol,
    ),
  ).toEqual(['chat'])
  expect(
    (await bFiles.members.query({ timeoutMs: 2000 }))[0]?.profile.capabilities.map(
      ({ protocol }) => protocol,
    ),
  ).toEqual(['files', 'transfer'])
  expect(f.selectors[0]).toHaveBeenCalledTimes(2)
  expect(f.selectors[1]).toHaveBeenCalledTimes(2)
  await chat.setHub({ hub: nextURL })
  await files.setHub({ hub: nextURL })
  await vi.waitFor(
    () => {
      for (const group of [chat, files, bChat, bFiles]) expect(group.hubURL).toBe(nextURL)
    },
    { timeout: 20_000 },
  )
  await active(chat, files, bChat, bFiles)
  await chat.protocol('chat').dispatch('note')
  await files.protocol('files').dispatch('note')
  await vi.waitFor(() => expect(f.received[1]).toEqual({ chat: 2, files: 2 }), { timeout: 20_000 })
  expect(() => bChat.protocol('files')).toThrow()
  expect(() => bFiles.protocol('chat')).toThrow()
  const movedClient = new Client<typeof tunnelProtocol>({
    transport: await files.tunnel<typeof tunnelProtocol>({
      protocol: 'transfer',
      memberDID: bob.did,
    }),
  })
  expect(await movedClient.request('size', { param: 'moved' })).toBe(5)
  await movedClient.dispose()
  await bob.dispose()
  const restored = await f.open(1)
  const restoredChat = restored.group(chat.id)
  const restoredFiles = restored.group(files.id)
  if (restoredChat == null || restoredFiles == null) throw new Error('Missing restored groups')
  await active(restoredChat, restoredFiles)
  expect(() => restoredChat.protocol('files')).toThrow()
  expect(() => restoredFiles.protocol('chat')).toThrow()
  await restoredChat.recover()
  await active(restoredChat)
  expect(f.selectors[1]).toHaveBeenCalledTimes(6)
}, 60_000)

test('a joiner sees unchanged anchorApp after move recovery and restart', async () => {
  const f = await fixture()
  const alice = await f.open(0)
  const bob = await f.open(1)
  const app = { kind: 'files', recoverySecret: 'member-visible', nested: [null, true, 12] }
  const group = await alice.createGroup({
    hub: controllerHubURL,
    anchored: false,
    anchorApp: app,
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  const joined = await bob.join(
    await group.invite(
      (await bob.prepareJoin({ controller: { ...(await f.bindingFor(1)), controllerLog: f.log } }))
        .request,
    ),
  )
  await active(group, joined)
  expect((await joined.snapshot()).anchor?.app).toEqual(app)
  await group.setHub({ hub: nextURL })
  await vi.waitFor(() => expect(joined.hubURL).toBe(nextURL), { timeout: 20_000 })
  await active(group, joined)
  expect(await joined.recover()).toMatchObject({ advanced: true })
  await active(group, joined)
  expect((await joined.snapshot()).anchor?.app).toEqual(app)
  await bob.dispose()
  const restored = await f.open(1)
  const reopened = restored.group(group.id)
  if (reopened == null) throw new Error('Missing restored group')
  await active(reopened)
  expect((await reopened.snapshot()).anchor?.app).toEqual(app)
  expect(f.selectors[1]?.mock.calls.at(-1)?.[0].anchor.app).toEqual(app)
}, 40_000)

test('empty application services still recover over a real hub', async () => {
  const f = await fixture()
  for (const selector of f.selectors) selector.mockReturnValue({ protocols: [], tunnels: [] })
  const alice = await f.open(0)
  const bob = await f.open(1)
  const group = await alice.createGroup({
    hub: controllerHubURL,
    anchored: false,
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  const joined = await bob.join(
    await group.invite(
      (
        await bob.prepareJoin({
          controller: { ...(await f.bindingFor(1)), controllerLog: f.log },
        })
      ).request,
    ),
  )
  await active(group, joined)
  expect(() => joined.protocol('chat')).toThrow(
    expect.objectContaining({ reason: 'PROTOCOL_NOT_IN_GROUP' }),
  )
  expect(await joined.recover()).toMatchObject({ advanced: true })
  await active(group, joined)
  for (const selector of f.selectors.slice(0, 2)) expect(selector).toHaveBeenCalledTimes(1)
}, 40_000)

test('two management devices racing a move converge while an offline member returns', async () => {
  const f = await fixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let armed = false
  const alice = await f.open(0, {
    hooks: {
      admitCommit: async () => {
        if (!armed) return
        armed = false
        entered.resolve()
        await release.promise
      },
    },
  })
  const bob = await f.open(1)
  const carol = await f.open(2)
  const group = await alice.createGroup({
    hub: controllerHubURL,
    anchored: false,
    anchorApp: { kind: 'chat' },
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  const join = async (device: typeof alice, index: number) =>
    device.join(
      await group.invite(
        (
          await device.prepareJoin({
            controller: { ...(await f.bindingFor(index)), controllerLog: f.log },
          })
        ).request,
      ),
    )
  const b = await join(bob, 1)
  await join(carol, 2)
  await active(group, b)
  await carol.dispose()
  armed = true
  const losing = group.setHub({ hub: thirdURL })
  losing.catch(() => {})
  await entered.promise
  try {
    await b.setHub({ hub: nextURL })
  } finally {
    release.resolve()
  }
  await expect(losing).rejects.toBeInstanceOf(Error)
  const returningDevice = await f.open(2)
  const returning = returningDevice.group(group.id)
  if (returning == null) throw new Error('Missing returning member')
  await vi.waitFor(
    () => {
      for (const member of [group, b, returning]) expect(member.hubURL).toBe(nextURL)
    },
    { timeout: 20_000 },
  )
  await active(group, b, returning)
  const snapshots = await Promise.all([group, b, returning].map((member) => member.snapshot()))
  for (const snapshot of snapshots) {
    expect(snapshot.epoch).toBe(snapshots[0]?.epoch)
    expect(snapshot.hub?.hubURL).toBe(nextURL)
  }
  expect(
    f.third.publicationAttempts.filter((attempt) => attempt.expectedHead !== undefined),
  ).toEqual([])
  await returning.protocol('chat').dispatch('note')
  await vi.waitFor(() => expect(f.received[1]?.chat).toBe(1), { timeout: 20_000 })
}, 60_000)

test('recovery during a move retains recorded removals and app policy', async () => {
  const f = await fixture()
  const alice = await f.open(0)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let waiting = true
  let opened = 0
  let checked = 0
  const bob = await f.open(1, {
    controllers: {
      openCandidate: async () => {
        opened++
        if (waiting) {
          waiting = false
          entered.resolve()
          await release.promise
        }
        return {
          isSignerAllowed: async () => true,
          assertCurrent: async () => {
            checked++
          },
        }
      },
    },
  })
  const group = await alice.createGroup({
    hub: controllerHubURL,
    anchored: false,
    anchorApp: { kind: 'chat' },
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  const joined = await bob.join(
    await group.invite(
      (await bob.prepareJoin({ controller: { ...(await f.bindingFor(1)), controllerLog: f.log } }))
        .request,
    ),
  )
  await group.revoke(await f.removeManager(3))
  await vi.waitFor(
    async () => expect((await joined.snapshot()).epoch).toBe((await group.snapshot()).epoch),
    { timeout: 20_000 },
  )
  const recovering = joined.recover().catch(() => null)
  await entered.promise
  try {
    await group.setHub({ hub: nextURL })
  } finally {
    release.resolve()
  }
  await recovering
  await vi.waitFor(() => expect(joined.hubURL).toBe(nextURL), { timeout: 20_000 })
  await active(group, joined)
  expect(await joined.recover()).toMatchObject({ advanced: true })
  await active(group, joined)
  expect(opened).toBeGreaterThan(0)
  expect(checked).toBeGreaterThan(0)
  const controller = (await joined.snapshot()).registry.controllers.get(f.controllerID)
  expect(controller?.removedMembers.has(f.members[3] ?? '')).toBe(true)
  expect((await joined.snapshot()).anchor?.app).toEqual({ kind: 'chat' })
}, 60_000)
