import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { createDevice } from '../src/device.js'
import type { ServicesFor } from '../src/device-types.js'
import { resolveGroupServices } from '../src/group-services.js'
import { active, hubURL, setup } from './fixtures/hub.js'

const protocols = {
  chat: { note: { type: 'event' as const, retain: 'log' as const } },
  files: { note: { type: 'event' as const, retain: 'log' as const } },
}
const tunnels = { transfer: {}, browse: { serve: () => ({ dispose: async () => {} }) } }
const anchor = { version: 1, creatorDID: 'did:example:creator', app: { kind: 'chat' } }
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const resolve = (servicesFor?: ServicesFor<typeof protocols>) =>
  resolveGroupServices({ groupID: 'group', anchor, protocols, tunnels, servicesFor })
const fixture = async (servicesFor?: ServicesFor<typeof protocols>) => {
  const world = createMemoryDeviceWorld()
  const identity = await randomDeviceIdentity()
  const handlers = vi.fn(() => ({
    chat: { note: async () => {} },
    files: { note: async () => {} },
  }))
  const open = async () => {
    const device = await createDevice({
      identity,
      storage: await world.open(),
      runtime: createRuntime(),
      protocols,
      tunnels,
      handlers,
      servicesFor,
    })
    cleanup.push(() => device.dispose())
    return device
  }
  return { open, handlers }
}

test('omitted selector and omitted fields select all', () => {
  expect(resolve()).toEqual({ protocols, tunnels, filterPresence: false })
  expect(resolve(() => ({}))).toEqual({ protocols, tunnels, filterPresence: true })
})

test('empty lists select none', () => {
  expect(resolve(() => ({ protocols: [], tunnels: [] }))).toEqual({
    protocols: {},
    tunnels: {},
    filterPresence: true,
  })
})

test('tunnel names need not be protocol names and definitions retain their order', () => {
  expect(Object.keys(resolve(() => ({ protocols: ['files', 'chat', 'files'] })).protocols)).toEqual(
    ['chat', 'files'],
  )
  expect(resolve(() => ({ protocols: ['files', 'chat', 'files'], tunnels: ['browse'] }))).toEqual({
    protocols,
    tunnels: { browse: tunnels.browse },
    filterPresence: true,
  })
})

test('selector input and output are detached', () => {
  const selection = { protocols: ['chat'] as Array<'chat' | 'files'>, tunnels: ['browse'] }
  const result = resolve(({ anchor: input }) => {
    input.app = { changed: true }
    return selection
  })
  selection.protocols.push('files')
  selection.tunnels.length = 0
  expect(anchor.app).toEqual({ kind: 'chat' })
  expect(Object.keys(result.protocols)).toEqual(['chat'])
  expect(Object.keys(result.tunnels)).toEqual(['browse'])
})

test.each([
  null,
  [],
  'chat',
  { protocols: 'chat' },
  { tunnels: [1] },
  { protocols: Array(1) },
  { protocols: Object.assign(Array(1), { extra: 'chat' }) },
  { protocols: ['chat'], unknown: [] },
  Object.create({ protocols: ['chat'] }),
  Promise.resolve({ protocols: [] }),
  { protocols: ['missing'] },
  { protocols: ['toString'] },
  { tunnels: ['toString'] },
  { protocols: ['device/presence/v1'] },
  { tunnels: ['kumiai/private'] },
  { protocols: ['kumiai.private'] },
])('invalid selection %j fails with GROUP_SERVICES_INVALID', (value) => {
  expect(() => resolve(() => value as never)).toThrow(
    expect.objectContaining({ reason: 'GROUP_SERVICES_INVALID' }),
  )
})

test('unknown, inherited and reserved names fail one group before handlers or hub I/O', async () => {
  for (const name of ['missing', 'toString', 'device/presence/v1']) {
    const f = await fixture(({ anchor }) =>
      anchor.app === 'bad' ? { protocols: [name as 'chat'] } : {},
    )
    const device = await f.open()
    const good = await device.createGroup()
    await vi.waitFor(() => expect(good.health().running).toBe(true))
    const calls = f.handlers.mock.calls.length
    const bad = await device.createGroup({ anchorApp: 'bad' })
    await vi.waitFor(() =>
      expect(device.failedGroups()).toEqual([
        { groupID: bad.id, error: expect.objectContaining({ reason: 'GROUP_SERVICES_INVALID' }) },
      ]),
    )
    expect(f.handlers).toHaveBeenCalledTimes(calls)
    expect(good.health().running).toBe(true)
  }
})

test('a throwing selector is isolated and retryHubs reevaluates it, including a second failure', async () => {
  const error = new Error('host selection')
  let broken = true
  const selector = vi.fn(() => {
    if (broken) throw error
    return { protocols: [], tunnels: [] }
  })
  const f = await fixture(selector)
  const device = await f.open()
  const group = await device.createGroup()
  await vi.waitFor(() => expect(device.failedGroups()).toEqual([{ groupID: group.id, error }]))
  await device.retryHubs()
  await vi.waitFor(() => expect(selector).toHaveBeenCalledTimes(2))
  expect(device.failedGroups()).toEqual([{ groupID: group.id, error }])
  broken = false
  await device.retryHubs()
  await vi.waitFor(() => expect(group.health().running).toBe(true))
  expect(selector).toHaveBeenCalledTimes(3)
  expect(device.failedGroups()).toEqual([])
})

test('two groups run different protocols and excluded outgoing services fail before hub work', async () => {
  const f = await fixture(({ anchor }) => ({
    protocols: anchor.app === 'files' ? ['files'] : ['chat'],
    tunnels: [],
  }))
  const device = await f.open()
  const chat = await device.createGroup()
  const files = await device.createGroup({ anchorApp: 'files' })
  await vi.waitFor(() => expect(files.health().running).toBe(true))
  await chat.protocol('chat').dispatch('note')
  await files.protocol('files').dispatch('note')
  expect(() => chat.protocol('files')).toThrow(
    expect.objectContaining({ reason: 'PROTOCOL_NOT_IN_GROUP' }),
  )
  await expect(chat.tunnel({ protocol: 'browse', memberDID: device.did })).rejects.toMatchObject({
    reason: 'PROTOCOL_NOT_IN_GROUP',
  })
  await expect(chat.tunnel({ protocol: 'missing', memberDID: device.did })).rejects.toMatchObject({
    reason: 'TUNNEL_PROTOCOL_UNKNOWN',
  })
})

test('saved protocol surfaces recheck after restart and empty application services still run', async () => {
  let selected = true
  const selector = vi.fn(() => ({ protocols: selected ? ['app' as const] : [], tunnels: [] }))
  const f = await setup({ servicesFor: selector })
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const saved = group.protocol('app')
  await saved.dispatch('ping')
  selected = false
  await group.setHub({ hub: hubURL })
  await active(group)
  await expect(saved.dispatch('ping')).rejects.toMatchObject({ reason: 'PROTOCOL_NOT_IN_GROUP' })
  expect(selector).toHaveBeenCalledTimes(2)
  expect(await group.catchUp()).toBe('current')
})

test('selection runs once per start, not per settlement, presence update, refresh or reconnect', async () => {
  const selector = vi.fn(() => ({}))
  const f = await fixture(selector)
  const device = await f.open()
  const group = await device.createGroup()
  await vi.waitFor(() => expect(group.health().running).toBe(true))
  await group.catchUp()
  await group.protocol('chat').dispatch('note')
  await device.setPresence({ label: 'new', availability: 'mobile', capabilities: [] })
  await device.refreshTunnels()
  await device.networkChanged()
  expect(selector).toHaveBeenCalledTimes(1)
})

test('a failed selection after restore makes no hub requests or handlers and preserves its anchor', async () => {
  let broken = false
  const selector = vi.fn(({ anchor }: Parameters<ServicesFor<typeof protocols>>[0]) => {
    if (broken) throw new Error('selection failed')
    anchor.app = 'detached'
    return {}
  })
  const handlers = vi.fn(() => ({
    app: { ping: async () => {}, live: async () => {}, note: async () => {} },
  }))
  const f = await setup({ servicesFor: selector, handlers })
  const { device } = await f.open()
  const group = await device.createGroup({ hub: hubURL, anchored: false, anchorApp: 'original' })
  await active(group)
  await device.dispose()
  const calls = f.hub.calls
  const built = handlers.mock.calls.length
  broken = true
  const { device: reopened } = await f.open()
  await vi.waitFor(() => expect(reopened.failedGroups()).toHaveLength(1))
  expect(f.hub.calls).toBe(calls)
  expect(handlers).toHaveBeenCalledTimes(built)
  expect((await reopened.group(group.id)?.snapshot())?.anchor?.app).toBe('original')
})

test('incoming excluded protocols are unregistered and their handlers are omitted', async () => {
  const rpc = await import('@kumiai/rpc')
  const build = vi.spyOn(rpc, 'createGroupPeer')
  const f = await fixture(() => ({ protocols: ['chat'], tunnels: [] }))
  const device = await f.open()
  const group = await device.createGroup()
  await vi.waitFor(() => expect(group.health().running).toBe(true))
  const registered = build.mock.calls.at(-1)?.[0]
  expect(Object.keys(registered?.protocols ?? {})).toEqual(['chat', 'device/presence/v1'])
  expect(Object.keys(registered?.handlers ?? {})).toEqual(['chat', 'device/presence/v1'])
  build.mockRestore()
})

test.each(['device/private', 'kumiai/private', 'kumiai.private'])(
  'a reserved registered name %s is refused by the selector',
  (name) => {
    for (const kind of ['protocols', 'tunnels'] as const) {
      expect(() =>
        resolveGroupServices({
          groupID: 'group',
          anchor,
          protocols: { [name]: {} },
          tunnels: { [name]: {} },
          servicesFor: () => ({ [kind]: [name] }),
        }),
      ).toThrow(expect.objectContaining({ reason: 'GROUP_SERVICES_INVALID' }))
    }
  },
)

test('disposal after restoring a handle prevents selection and runtime construction', async () => {
  const registries = await import('../src/group-registry.js')
  const runtimes = await import('../src/group-runtime.js')
  const build = registries.createDeviceGroupRegistry
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const registrySpy = vi
    .spyOn(registries, 'createDeviceGroupRegistry')
    .mockImplementation((params) => {
      const registry = build(params)
      return {
        ...registry,
        snapshot: async (groupID) => {
          const snapshot = await registry.snapshot(groupID)
          entered.resolve()
          await release.promise
          return snapshot
        },
      }
    })
  const runtimeSpy = vi.spyOn(runtimes, 'createGroupRuntime')
  const selector = vi.fn(() => ({}))
  const f = await fixture(selector)
  const device = await f.open()
  const creating = device.createGroup().then(
    () => null,
    (error: unknown) => error,
  )
  await entered.promise
  const disposing = device.dispose()
  release.resolve()
  expect(await creating).toMatchObject({ reason: 'DEVICE_DISPOSED' })
  await disposing
  expect(selector).not.toHaveBeenCalled()
  expect(runtimeSpy).not.toHaveBeenCalled()
  registrySpy.mockRestore()
  runtimeSpy.mockRestore()
})

test('an async selector fails only its group without an unhandled rejection', async () => {
  const f = await fixture((async () => {
    throw new Error('async selection')
  }) as never)
  const device = await f.open()
  const group = await device.createGroup()
  await vi.waitFor(() =>
    expect(device.failedGroups()).toEqual([
      { groupID: group.id, error: expect.objectContaining({ reason: 'GROUP_SERVICES_INVALID' }) },
    ]),
  )
  expect(f.handlers).not.toHaveBeenCalled()
})
