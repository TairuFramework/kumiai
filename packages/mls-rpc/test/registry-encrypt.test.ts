import { GroupHandle, LeafLapsedError } from '@kumiai/mls'
import {
  createGroupCrypto,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  type GroupHandleRegistry,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { readSenderData } from '@kumiai/mls-testing'
import { encodeAppAAD } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createManualScheduler,
  createRegistryCryptoGroup,
  createRegistryGroup,
  type RegistryCryptoGroup,
  type RegistryGroup,
  type RegistryMember,
} from './fixtures/registry-world.js'
import { probeSends, type SendGate } from './fixtures/send-gates.js'

type Registry = GroupHandleRegistry<MemoryScope>

const runtime = createRuntime()
const plaintext = new Uint8Array([1])
const aad = encodeAppAAD({ intent: 'log', topicID: 'encrypt' })
const groups: Array<RegistryGroup> = []
const registries: Array<Registry> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0))
    for (const member of group.members) await member.registry.dispose()
})

async function setup() {
  const scheduler = createManualScheduler()
  const group = await createRegistryGroup({
    id: `registry-encrypt-${groups.length}`,
    size: 2,
    registry: { scheduleReceiveFlush: scheduler.schedule },
  })
  groups.push(group)
  const [alice, bob] = group.members
  const peer = group.real.members[1]?.peer
  if (alice == null || bob == null || peer == null) throw new Error('missing members')
  const { groupID } = group
  const crypto = (registry: Registry) =>
    createRegistryGroupCrypto({ registry, groupID, initialEpoch: 2, runtime })
  return {
    groupID,
    live: group.real.members[0]?.handle as GroupHandle,
    alice,
    bob,
    crypto,
    send: (registry: Registry) => registry.encrypt({ groupID, plaintext }),
    restart: () => {
      const registry = alice.restart()
      registries.push(registry)
      return registry
    },
    stored: async () => {
      const state = await (await alice.world.scopes.store(alice.world.scopes.base)).get(groupID)
      if (state == null || state.deleted) throw new Error('missing live state')
      return state
    },
    generationsOf: (frames: Array<Uint8Array>) =>
      Promise.all(
        frames.map(async (frame) => {
          const message = decode(mlsMessageDecoder, frame)
          if (message?.wireformat !== wireformats.mls_private_message)
            throw new Error('not private')
          const { generation } = await readSenderData({
            message: message.privateMessage,
            senderDataSecret: peer.state.keySchedule.senderDataSecret,
            cipherSuite: peer.context.cipherSuite,
          })
          return generation
        }),
      ),
  }
}

const settled = (work: unknown): Promise<void> =>
  Promise.resolve(work).then(
    () => {},
    () => {},
  )

async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await new Promise((resolve) => setImmediate(resolve))
}

for (const stage of ['advance', 'encrypt'] as const) {
  test(`sends on both sides of an invalidation use their own generations (held at ${stage})`, async () => {
    const s = await setup()
    const { registry } = s.alice
    const probe = probeSends()
    const first = await s.send(registry)
    const failure = new Error('encryption failed')
    probe.fail('encrypt', failure)
    await expect(s.send(registry)).rejects.toBe(failure)
    const gate = probe.hold(stage)
    const held = s.send(registry)
    await gate.entered
    registry.invalidate(s.groupID)
    const later = await s.send(registry)
    gate.release()
    const frames = [first, await held, later, await s.send(registry)]
    expect(await s.generationsOf(frames)).toEqual([0, 2, 3, 4])
    const bob = s.crypto(s.bob.registry)
    for (const frame of frames)
      expect((await bob.unwrap({ bytes: frame })).payload).toEqual(plaintext)
  })
}

test('a send held while a staged open loses its version uses its own generation', async () => {
  const s = await setup()
  const { registry } = s.alice
  const store = await s.alice.world.scopes.store(s.alice.world.scopes.base)
  const bob = s.crypto(s.bob.registry)
  const receiver = createRegistryGroupCrypto({
    registry,
    groupID: s.groupID,
    initialEpoch: 2,
    runtime,
    pending: {
      scope: s.alice.world.scopes.base,
      list: () => store.listOpened(s.groupID),
      complete: (id) => store.completeOpened(s.groupID, id),
    },
  })
  const [ordinary, logged] = [
    await bob.wrap({ bytes: plaintext }),
    await bob.wrap({ bytes: plaintext, aad }),
  ]
  const probe = probeSends()
  await s.send(registry)
  probe.fail('encrypt', new Error('encryption failed'))
  await expect(s.send(registry)).rejects.toThrow('encryption failed')
  const gate = probe.hold('advance')
  let held: Promise<Uint8Array> | undefined
  const invalidate = vi.spyOn(registry, 'invalidate')
  const stop = s.alice.store.intercept('saveOpened', (next) => async (params) => {
    stop()
    await receiver.unwrap({ bytes: ordinary })
    await registry.flushReceives(s.groupID)
    held = s.send(registry)
    await gate.entered
    return next(params)
  })
  const opened = await receiver.unwrap({
    bytes: logged,
    expectedAAD: aad,
    frame: {
      id: 'staged',
      topicID: 'encrypt',
      protocol: 'test/log',
      segment: 1,
      position: '1',
    },
  })
  expect(opened.payload).toEqual(plaintext)
  expect(invalidate).toHaveBeenCalled()
  const later = await s.send(registry)
  gate.release()
  if (held == null) throw new Error('missing held send')
  const frames = [await held, later]
  expect(new Set(await s.generationsOf(frames)).size).toBe(2)
  expect(new Set(await s.generationsOf(probe.sent.map(({ frame }) => frame))).size).toBe(
    probe.sent.length,
  )
})

test('each message of a series stays inside a lease of its own registry', async () => {
  const s = await setup()
  const { registry } = s.alice
  const probe = probeSends()
  for (let index = 0; index < 48; index++) await s.send(registry)
  const second = s.restart()
  const restarted = s.restart()
  const sends: Array<Promise<Uint8Array>> = []
  for (let index = 0; index < 34; index++)
    for (const target of [registry, second, restarted]) sends.push(s.send(target))
  await Promise.all(sends)
  const generations = await s.generationsOf(probe.sent.map(({ frame }) => frame))
  expect(generations).toHaveLength(150)
  expect(new Set(generations).size).toBe(150)
  expect(Math.max(...generations)).toBeLessThan((await s.stored()).senderGenerationHWM)
})

test('a handle restored without advancing starts from a reservation of its own', async () => {
  const s = await setup()
  const probe = probeSends()
  await s.send(s.alice.registry)
  const mark = (await s.stored()).senderGenerationHWM
  const restarted = s.restart()
  probe.fail('advance', new LeafLapsedError('lapsed'))
  expect(
    await restarted.readHandle({
      groupID: s.groupID,
      fn: (handle) => handle.senderGeneration(),
    }),
  ).toBe(0)
  const frame = await s.send(restarted)
  expect(await s.generationsOf([frame])).toEqual([mark])
  expect((await s.stored()).senderGenerationHWM).toBeGreaterThan(mark)
})

test('a send that the leaf does not admit takes no generation', async () => {
  const s = await setup()
  const { registry } = s.alice
  const first = await s.send(registry)
  const mark = (await s.stored()).senderGenerationHWM
  const { advanceSenderGeneration } = GroupHandle.prototype
  let lapsed = true
  vi.spyOn(GroupHandle.prototype, 'advanceSenderGeneration').mockImplementation(async function (
    this: GroupHandle,
    params,
  ) {
    if (lapsed) throw new LeafLapsedError('lapsed')
    return advanceSenderGeneration.call(this, params)
  })
  for (let attempt = 0; attempt < 600; attempt++)
    await expect(s.send(registry)).rejects.toBeInstanceOf(LeafLapsedError)
  lapsed = false
  const next = await s.send(registry)
  expect(await s.generationsOf([first, next])).toEqual([0, 1])
  expect((await s.stored()).senderGenerationHWM).toBe(mark)
  expect((await s.crypto(s.bob.registry).unwrap({ bytes: next })).payload).toEqual(plaintext)
})

test('a reservation whose reply is lost gives no generation to send with', async () => {
  const s = await setup()
  const { registry } = s.alice
  const lost = new Error('connection lost')
  const stop = s.alice.store.intercept('reserveSenderGenerations', (next) => async (params) => {
    stop()
    await next(params)
    throw lost
  })
  await expect(s.send(registry)).rejects.toBe(lost)
  const mark = (await s.stored()).senderGenerationHWM
  expect(mark).toBe(64)
  expect(await s.generationsOf([await s.send(registry)])).toEqual([mark])
})

test('a send fails without encrypting when the handle does not reach its generation', async () => {
  const s = await setup()
  const { registry } = s.alice
  const probe = probeSends()
  await s.send(registry)
  probe.fail('encrypt', new Error('encryption failed'))
  await expect(s.send(registry)).rejects.toThrow('encryption failed')
  probe.skipAdvance()
  await expect(s.send(registry)).rejects.toThrow('was not prepared')
  expect(probe.sent).toHaveLength(1)
  expect(await s.generationsOf([await s.send(registry)])).toEqual([3])
})

test('a handle callback that moves the sender generation is refused and saves nothing', async () => {
  const s = await setup()
  const { registry } = s.alice
  await s.send(registry)
  const before = await s.stored()
  for (const attempt of [
    () =>
      registry.withHandle({
        groupID: s.groupID,
        fn: (handle) => handle.advanceSenderGeneration({ target: 5 }),
      }),
    () =>
      registry.withHandle({
        groupID: s.groupID,
        fn: async (handle, persist) => {
          await handle.advanceSenderGeneration({ target: 5 })
          await persist(handle)
        },
      }),
    () =>
      registry.withHandleReplacing({
        groupID: s.groupID,
        fn: async (handle) => {
          await handle.advanceSenderGeneration({ target: 5 })
          return { result: undefined, updated: handle }
        },
      }),
  ])
    await expect(attempt()).rejects.toThrow('use encrypt() to send')
  expect(await s.stored()).toEqual(before)
  await expect(
    registry.withHandle({
      groupID: s.groupID,
      fn: async (handle) => {
        await handle.advanceSenderGeneration({ target: 5 })
        throw new Error('callback failed')
      },
    }),
  ).rejects.toThrow('callback failed')
  expect(await s.stored()).toEqual(before)
  expect(await s.generationsOf([await s.send(registry)])).toEqual([1])
})

test('a late reservation reply grants only the range it reserved', async () => {
  const s = await setup()
  const { registry } = s.alice
  const stored = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  const stop = s.alice.store.intercept('reserveSenderGenerations', (next) => async (params) => {
    stop()
    const mark = await next(params)
    stored.resolve()
    await reply.promise
    return mark
  })
  const held = s.send(registry)
  await stored.promise
  registry.invalidate(s.groupID)
  await registry.readHandle({ groupID: s.groupID, fn: () => {} })
  reply.resolve()
  const frames = [await held]
  const second = s.restart()
  for (let index = 0; index < 70; index++) frames.push(await s.send(registry), await s.send(second))
  expect(new Set(await s.generationsOf(frames)).size).toBe(141)
})

test('a send rejects when its handle was advanced before the encryption', async () => {
  const s = await setup()
  const { registry } = s.alice
  const { live } = s
  const frames = [await s.send(registry)]
  const gate = probeSends((handle) => handle === live).hold('encrypt')
  const held = s.send(registry).then((frame) => {
    frames.push(frame)
  })
  await gate.entered
  await live.advanceSenderGeneration({ target: 5 })
  gate.release()
  await expect(held).rejects.toThrow()
  registry.invalidate(s.groupID)
  for (let index = 0; index < 8; index++) frames.push(await s.send(registry))
  expect(new Set(await s.generationsOf(frames)).size).toBe(9)
})

type HandleAccessCryptoParams = { member: RegistryMember; registry: Registry; groupID: string }

const handleAccessCrypto = ({ member, registry, groupID }: HandleAccessCryptoParams) =>
  createGroupCrypto({
    access: createRegistryHandleAccess({
      registry,
      groupID,
      scope: member.world.scopes.base,
      initialEpoch: 2,
    }),
  })

test('two registries on one store share the generations through a handle access', async () => {
  const s = await setup()
  const { registry } = s.alice
  const second = handleAccessCrypto({
    member: s.alice,
    registry: s.restart(),
    groupID: s.groupID,
  })
  const frames: Array<Uint8Array> = []
  for (let index = 0; index < 40; index++) frames.push(await s.send(registry))
  for (let index = 0; index < 5; index++) frames.push(await second.wrap({ bytes: plaintext }))
  for (let index = 0; index < 40; index++) frames.push(await s.send(registry))
  expect(new Set(await s.generationsOf(frames)).size).toBe(85)
})

function mulberry32(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

type MixedParams = { s: RegistryCryptoGroup; seed: number; steps: number }

async function runMixed({ s, seed, steps }: MixedParams) {
  const random = mulberry32(seed)
  const pick = <Item>(items: ReadonlyArray<Item>): Item =>
    items[Math.floor(random() * items.length)] as Item
  const { aliceMember: alice, groupID } = s
  const store = await alice.world.scopes.store(alice.world.scopes.base)
  const { ownLeafIndex } = s.group.real.committer.handle
  const probe = probeSends((handle) => handle.ownLeafIndex === ownLeafIndex)
  const open: Array<Registry> = [alice.registry, alice.restart()]
  registries.push(open[1] as Registry)
  const gates: Array<SendGate> = []
  const work: Array<Promise<void>> = []
  const run = (task: unknown) => {
    work.push(settled(task))
  }
  let frames = 0
  let stopLosses: (() => void) | undefined
  const incoming = () => s.bobRegistry.encrypt({ groupID, plaintext })
  const operations: Record<string, (registry: Registry) => unknown> = {
    send: (registry) => run(registry.encrypt({ groupID, plaintext })),
    burst: (registry) => {
      for (let index = 0; index < 12; index++) run(registry.encrypt({ groupID, plaintext }))
    },
    handleAccess: (registry) =>
      run(handleAccessCrypto({ member: alice, registry, groupID }).wrap({ bytes: plaintext })),
    held: (registry) => {
      gates.push(probe.hold(pick(['advance', 'encrypt'])))
      run(registry.encrypt({ groupID, plaintext }))
    },
    release: () => gates.shift()?.release(),
    failed: (registry) => {
      if (random() < 0.5) probe.fail('encrypt', new Error('encryption failed'))
      else probe.failAfterEncrypt(new Error('send failed'))
      run(registry.encrypt({ groupID, plaintext }))
    },
    refused: (registry) => {
      probe.fail(pick(['admit', 'advance']), new LeafLapsedError('lapsed'))
      run(registry.encrypt({ groupID, plaintext }))
    },
    restoredWithoutAdvance: (registry) => {
      probe.fail('advance', new LeafLapsedError('lapsed'))
      registry.invalidate(groupID)
      run(registry.readHandle({ groupID, fn: () => {} }))
      run(registry.encrypt({ groupID, plaintext }))
    },
    invalidate: (registry) => registry.invalidate(groupID),
    reload: (registry) => run(registry.reload(groupID).dropped),
    lostReply: () => {
      stopLosses?.()
      const stop = alice.store.intercept('reserveSenderGenerations', (next) => async (params) => {
        stop()
        await next(params)
        throw new Error('connection lost')
      })
      stopLosses = stop
    },
    restart: (registry) => {
      const next = alice.restart()
      registries.push(next)
      open[open.indexOf(registry)] = next
    },
    receive: async (registry) => {
      const frame = await incoming()
      const crypto = createRegistryGroupCrypto({ registry, groupID, initialEpoch: 1, runtime })
      run(crypto.unwrap({ bytes: frame }))
    },
    flush: (registry) => run(registry.flushReceives(groupID)),
    staged: async (registry) => {
      const frame = await s.bobRegistry.encrypt({ groupID, plaintext, aad })
      const crypto = createRegistryGroupCrypto({
        registry,
        groupID,
        initialEpoch: 1,
        runtime,
        pending: {
          scope: alice.world.scopes.base,
          list: () => store.listOpened(groupID),
          complete: (id) => store.completeOpened(groupID, id),
        },
      })
      frames++
      const position = `${frames}`
      run(
        crypto.unwrap({
          bytes: frame,
          expectedAAD: aad,
          frame: { id: position, topicID: 'encrypt', protocol: 'test/log', segment: 1, position },
        }),
      )
    },
    save: (registry) => run(registry.withHandle({ groupID, fn: async () => {} })),
  }
  const weights: ReadonlyArray<string> = [
    ...Object.keys(operations),
    'send',
    'send',
    'held',
    'release',
    'release',
    'invalidate',
    'staged',
  ]
  for (let step = 0; step < steps; step++) {
    await operations[pick(weights)]?.(pick(open))
    await turns(Math.floor(random() * 4))
    if (step === Math.floor(steps / 2)) {
      for (const gate of gates.splice(0)) gate.release()
      await Promise.all(work.splice(0))
      const built = await s.invite()
      await s.process(s.bobRegistry, built.commitMessage)
      for (const registry of open) registry.invalidate(groupID)
    }
  }
  for (const gate of gates.splice(0)) gate.release()
  await Promise.all(work)
  stopLosses?.()
  probe.disarm()
  return {
    open,
    failed: probe.failed,
    sent: probe.sent.map(({ epoch, leaf, generation }) => `${epoch}:${leaf}:${generation}`),
  }
}

test.each([11, 23, 47, 101, 211, 419])(
  'mixed operations give every message its own generation (seed %i)',
  async (seed) => {
    const s = await createRegistryCryptoGroup(`registry-encrypt-mixed-${seed}`)
    groups.push(s.group)
    const { sent, open, failed } = await runMixed({ s, seed, steps: 160 })
    expect(sent.length).toBeGreaterThan(50)
    expect(failed.admit).toBeGreaterThan(0)
    expect(failed.advance).toBeGreaterThan(0)
    expect(failed.encrypt).toBeGreaterThan(0)
    expect(new Set(sent.map((key) => key.split(':')[0])).size).toBe(2)
    expect(sent.filter((key, index) => sent.indexOf(key) !== index)).toEqual([])
    for (const registry of open)
      expect(await registry.encrypt({ groupID: s.groupID, plaintext })).toBeInstanceOf(Uint8Array)
  },
  60_000,
)
