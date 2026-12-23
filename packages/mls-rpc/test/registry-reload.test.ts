import type { GroupHandle } from '@kumiai/mls'
import { createRegistryGroupCrypto, type GroupHandleRegistry } from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { readSenderData } from '@kumiai/mls-testing'
import { createRuntime } from '@sozai/runtime'
import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'
import { afterEach, expect, test } from 'vitest'

import {
  createManualScheduler,
  createRegistryGroup,
  type RegistryGroup,
} from './fixtures/registry-world.js'

type Registry = GroupHandleRegistry<MemoryScope>

const runtime = createRuntime()
const groups: Array<RegistryGroup> = []
const registries: Array<Registry> = []

afterEach(async () => {
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0))
    for (const member of group.members) await member.registry.dispose()
})

async function setup() {
  const scheduler = createManualScheduler()
  const group = await createRegistryGroup({
    id: `registry-reload-${groups.length}`,
    size: 2,
    registry: { scheduleReceiveFlush: scheduler.schedule },
  })
  groups.push(group)
  const [alice, bob] = group.members
  const peer = group.real.members[1]?.peer
  if (alice == null || bob == null || peer == null) throw new Error('missing members')
  const { groupID } = group
  const crypto = async (registry: Registry) =>
    createRegistryGroupCrypto({
      registry,
      groupID,
      initialEpoch: await registry.readHandle({ groupID, fn: (handle) => Number(handle.epoch) }),
      runtime,
    })
  return {
    groupID,
    alice,
    bob,
    scheduler,
    crypto,
    restart: () => {
      const registry = alice.restart()
      registries.push(registry)
      return registry
    },
    generationOf: async (frame: Uint8Array): Promise<number> => {
      const message = decode(mlsMessageDecoder, frame)
      if (message?.wireformat !== wireformats.mls_private_message) throw new Error('not private')
      const { generation } = await readSenderData({
        message: message.privateMessage,
        senderDataSecret: peer.state.keySchedule.senderDataSecret,
        cipherSuite: peer.context.cipherSuite,
      })
      return generation
    },
  }
}

const encrypt = (handle: GroupHandle) => handle.encrypt({ plaintext: new Uint8Array([1]) })

function pausedSend(registry: Registry, groupID: string, outcome?: Error) {
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const frames: Array<Uint8Array> = []
  const sent = registry.withSenderHandle(groupID, async (handle) => {
    entered.resolve()
    await resume.promise
    frames.push(await encrypt(handle))
    if (outcome != null) throw outcome
  })
  sent.catch(() => {})
  return { entered: entered.promise, resume: resume.resolve, frames, sent }
}

async function turnsUntil(work: Promise<unknown>): Promise<void> {
  let ended = false
  void work.then(() => {
    ended = true
  })
  for (let turn = 0; turn < 500 && !ended; turn++)
    await new Promise((resolve) => setImmediate(resolve))
}

const evictions = {
  'a reload': (registry: Registry, groupID: string) => {
    void registry.reload(groupID)
  },
  'two reloads': (registry: Registry, groupID: string) => {
    void registry.reload(groupID)
    void registry.reload(groupID)
  },
  'an invalidation': (registry: Registry, groupID: string) => registry.invalidate(groupID),
}

for (const [name, evict] of Object.entries(evictions)) {
  test.each([undefined, new Error('send failed')])(
    `${name} during a send never repeats a generation (send error: %s)`,
    async (outcome) => {
      const s = await setup()
      const { registry } = s.alice
      const frames = [await registry.withSenderHandle(s.groupID, encrypt)]
      const first = pausedSend(registry, s.groupID, outcome)
      await first.entered
      const queued = pausedSend(registry, s.groupID)
      evict(registry, s.groupID)
      await new Promise((resolve) => setImmediate(resolve))
      const later = registry.withSenderHandle(s.groupID, encrypt)
      await turnsUntil(later)
      first.resume()
      queued.resume()
      if (outcome == null) await first.sent
      else await expect(first.sent).rejects.toBe(outcome)
      await queued.sent
      frames.push(...first.frames, ...queued.frames)
      frames.push(await later)
      frames.push(await registry.withSenderHandle(s.groupID, encrypt))
      registry.invalidate(s.groupID)
      frames.push(await registry.withSenderHandle(s.groupID, encrypt))
      frames.push(await s.restart().withSenderHandle(s.groupID, encrypt))
      const generations = await Promise.all(frames.map(s.generationOf))
      expect(generations).toHaveLength(7)
      expect(new Set(generations).size, `generations ${generations}`).toBe(7)
      const bob = await s.crypto(s.bob.registry)
      for (const frame of frames)
        expect((await bob.unwrap({ bytes: frame })).payload).toEqual(new Uint8Array([1]))
    },
  )
}

test('a send whose encryption fails gives up its generation', async () => {
  const s = await setup()
  const { registry } = s.alice
  const first = await registry.withSenderHandle(s.groupID, encrypt)
  let handed: number | undefined
  await expect(
    registry.withSenderHandle(s.groupID, async (handle) => {
      handed = handle.senderGeneration()
      throw new Error('encryption failed')
    }),
  ).rejects.toThrow('encryption failed')
  const next = await registry.withSenderHandle(s.groupID, encrypt)
  expect(handed).toBe((await s.generationOf(first)) + 1)
  expect(await s.generationOf(next)).toBe((await s.generationOf(first)) + 2)
})

test('a frame opened during a reload stays spent', async () => {
  const s = await setup()
  const { registry } = s.bob
  const frame = await (await s.crypto(s.alice.registry)).wrap({ bytes: new Uint8Array([7]) })
  const entered = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const receiving = registry.withReceiveHandle(s.groupID, async (handle) => {
    entered.resolve()
    await resume.promise
    return { result: await handle.decrypt({ message: frame }), accepted: 1 }
  })
  await entered.promise
  const { dropped } = registry.reload(s.groupID)
  const joined = registry.reload(s.groupID)
  await new Promise((resolve) => setImmediate(resolve))
  resume.resolve()
  await receiving
  await Promise.all([dropped, joined.dropped])
  await expect((await s.crypto(registry)).unwrap({ bytes: frame })).rejects.toThrow()
  const restarted = s.bob.restart()
  registries.push(restarted)
  await expect((await s.crypto(restarted)).unwrap({ bytes: frame })).rejects.toThrow()
})

test('a reload ends when the registry is disposed during a send', async () => {
  const s = await setup()
  const { registry } = s.alice
  const send = pausedSend(registry, s.groupID)
  await send.entered
  const { dropped } = registry.reload(s.groupID)
  await registry.dispose()
  await dropped
  send.resume()
  await send.sent
  const next = await s.restart().withSenderHandle(s.groupID, encrypt)
  const generations = await Promise.all([...send.frames, next].map(s.generationOf))
  expect(new Set(generations).size).toBe(2)
})

test('a disposed registry stops retrying a reload whose save fails', async () => {
  const s = await setup()
  const { registry } = s.bob
  const frame = await (await s.crypto(s.alice.registry)).wrap({ bytes: new Uint8Array([7]) })
  await (await s.crypto(registry)).unwrap({ bytes: frame })
  const failed = Promise.withResolvers<void>()
  s.bob.store.intercept('save', () => async () => {
    failed.resolve()
    throw new Error('connection lost')
  })
  const { dropped } = registry.reload(s.groupID)
  await failed.promise
  await registry.dispose()
  await dropped
  expect(s.scheduler.pending.filter((task) => !task.cancelled)).toEqual([])
})

test('an idle entry is dropped before the reload returns', async () => {
  const s = await setup()
  const { registry } = s.alice
  await registry.withSenderHandle(s.groupID, encrypt)
  const reads = s.alice.store.count('get')
  registry.reload(s.groupID)
  await registry.readHandle({ groupID: s.groupID, fn: (handle) => handle.epoch })
  expect(s.alice.store.count('get')).toBe(reads + 1)
})
