import {
  type GroupHandleRegistry,
  GroupStateErrors,
  MissingGroupMLSStateError,
} from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createRegistryCryptoGroup,
  type RegistryCryptoGroup,
  registryEpoch,
} from './fixtures/registry-world.js'
import { probeSends } from './fixtures/send-gates.js'

type Registry = GroupHandleRegistry<MemoryScope>

const plaintext = new Uint8Array([1])
const rollback = new Error('rollback')
let groups = 0

afterEach(() => vi.restoreAllMocks())

async function setup() {
  const s = await createRegistryCryptoGroup(`stale-state-${groups++}`, {
    registry: { mutexTimeoutMs: 200 },
  })
  const probe = probeSends()
  const send = (registry: Registry) => registry.encrypt({ groupID: s.groupID, plaintext })
  return {
    ...s,
    send,
    refuse: (registry: Registry) => send(registry).catch((error: unknown) => error),
    assertDistinct: () => {
      const sent = probe.sent.map(({ epoch, leaf, generation }) => `${epoch}:${leaf}:${generation}`)
      expect(new Set(sent).size).toBe(sent.length)
      return sent
    },
  }
}

const isStale = (error: unknown) => GroupStateErrors.isDirect(error, 'GROUP_STATE_STALE')

test('a send at an epoch that the store has left is refused until a reload', async () => {
  const s = await setup()
  const other = s.restart()
  await s.send(other)
  await s.process(s.bobRegistry, (await s.invite()).commitMessage)
  for (let index = 1; index < 49; index++) await s.send(other)
  expect(isStale(await s.refuse(other))).toBe(true)
  expect(isStale(await s.refuse(other))).toBe(true)
  await other.reload(s.groupID).dropped
  await s.send(other)
  await s.send(s.bobRegistry)
  const sent = s.assertDistinct()
  expect(sent.at(-2)).toMatch(/^2:/)
})

test('a send for a group that the store has deleted reports the missing state', async () => {
  const s = await setup()
  const other = s.restart()
  await registryEpoch(other, s.groupID)
  await s.bobRegistry.deleteHandle({ groupID: s.groupID, scope: s.bobMember.world.scopes.base })
  await expect(s.send(other)).rejects.toBeInstanceOf(MissingGroupMLSStateError)
})

type UncommittedRead = { s: RegistryCryptoGroup; reader: Registry }

async function readUncommittedEpoch({ s, reader }: UncommittedRead): Promise<void> {
  const { groupID, bobMember, bobRegistry } = s
  const built = await s.invite()
  await expect(
    bobMember.world.scopes.withTransaction(bobMember.world.scopes.base, async (scope) => {
      await bobRegistry.withHandleReplacing({
        groupID,
        scope,
        options: { resolveLedgerEntries: s.group.real.resolveLedgerEntries },
        fn: async (handle) => {
          await handle.processMessage({ message: built.commitMessage })
          return { result: undefined, updated: handle }
        },
      })
      expect(
        await reader.readHandle({ groupID, scope, fn: (handle) => Number(handle.epoch) }),
      ).toBe(2)
      throw rollback
    }),
  ).rejects.toBe(rollback)
}

test.each([
  { state: 'without earlier sends', earlier: false },
  { state: 'after earlier sends', earlier: true },
])('a reload recovers from an epoch that was rolled back ($state)', async ({ earlier }) => {
  const s = await setup()
  const reader = s.restart()
  if (earlier) {
    for (let index = 0; index < 3; index++) await s.send(reader)
    reader.invalidate(s.groupID)
  }
  await readUncommittedEpoch({ s, reader })
  expect(isStale(await s.refuse(reader))).toBe(true)
  await reader.reload(s.groupID).dropped
  await s.send(reader)
  expect(await registryEpoch(reader, s.groupID)).toBe(1)
  await s.send(s.bobRegistry)
  await s.send(s.restart())
  expect(s.assertDistinct()).toHaveLength(earlier ? 6 : 3)
})

test('a dropped entry behind a rolled back epoch is refused until a reload', async () => {
  const s = await setup()
  const reader = s.restart()
  await readUncommittedEpoch({ s, reader })
  reader.invalidate(s.groupID)
  expect(isStale(await s.refuse(reader))).toBe(true)
  await expect(reader.withHandle({ groupID: s.groupID, fn: async () => {} })).rejects.toSatisfy(
    isStale,
  )
  await reader.reload(s.groupID).dropped
  await s.send(reader)
  s.assertDistinct()
})

test('a reload during a send keeps the reserved range of the group', async () => {
  const s = await setup()
  const registry = s.restart()
  const stored = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  const stop = s.bobMember.store.intercept('reserveSenderGenerations', (next) => async (params) => {
    stop()
    const mark = await next(params)
    stored.resolve()
    await reply.promise
    return mark
  })
  const held = s.send(registry)
  await stored.promise
  await registry.reload(s.groupID).dropped
  await registryEpoch(registry, s.groupID)
  reply.resolve()
  await held
  const other = s.restart()
  for (let index = 0; index < 70; index++) {
    await s.send(registry)
    await s.send(other)
  }
  expect(s.assertDistinct()).toHaveLength(141)
})
