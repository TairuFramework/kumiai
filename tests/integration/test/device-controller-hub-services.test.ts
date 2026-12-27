import { Client } from '@enkaku/client'
import { serve } from '@enkaku/server'
import { createDevice, type DeviceGroup, type PresenceProfile } from '@kumiai/device'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { unpacedHubs } from './fixtures/device.js'
import { controllerHubURL, deviceControllerFixture } from './fixtures/device-controllers.js'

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
  const received = Array.from({ length: 2 }, () => ({ chat: 0, files: 0 }))
  const selectors = Array.from({ length: 2 }, () =>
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
  const open = async (index: number) => {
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
        fetch: async () => Response.json({ did: f.wire.identity.id, protocols: {} }),
      }),
      protocols,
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
      createHubTransport: () => f.wire.openTransport(),
    })
    cleanup.push(() => device.dispose())
    return device
  }
  return { ...f, open, received, selectors }
}

test('two controller groups select different services on a real hub', async () => {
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
  expect(f.selectors[1]).toHaveBeenCalledTimes(4)
}, 60_000)

test('a joining device sees unchanged anchorApp after a restart', async () => {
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
  for (const selector of f.selectors) expect(selector).toHaveBeenCalledTimes(1)
}, 40_000)
