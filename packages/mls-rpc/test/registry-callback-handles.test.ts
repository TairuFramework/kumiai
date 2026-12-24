import { commitLedgerEntries, type GroupHandle, MLSErrors, signLedgerEntry } from '@kumiai/mls'
import {
  createRegistryHandleAccess,
  GroupHandleRegistry,
  type GroupStateHooks,
} from '@kumiai/mls-rpc'
import { createMemoryGroupStateWorld, type MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createRegistryCryptoGroup, type RegistryCryptoGroup } from './fixtures/registry-world.js'
import { probeSends } from './fixtures/send-gates.js'

const plaintext = new Uint8Array([1])
const failure = new Error('callback failed')
let groups = 0

afterEach(() => vi.restoreAllMocks())

async function setup() {
  const s = await createRegistryCryptoGroup(`callback-handles-${groups++}`)
  const refusals: Array<unknown> = []
  const probe = probeSends()
  return {
    ...s,
    probe,
    refusals,
    attempt: async (handle: GroupHandle) => {
      for (const target of [handle, handle.clone()])
        refusals.push(await target.encrypt({ plaintext }).catch((error: unknown) => error))
    },
    assertRefused: (count: number) => {
      expect(refusals).toHaveLength(count)
      for (const error of refusals)
        expect(MLSErrors.isDirect(error, 'ENCRYPTION_RESTRICTED')).toBe(true)
    },
    assertDistinct: (count: number) => {
      expect(probe.sent).toHaveLength(count)
      const sent = probe.sent.map(({ epoch, leaf, generation }) => `${epoch}:${leaf}:${generation}`)
      expect(new Set(sent).size).toBe(count)
    },
  }
}

type Callback = (handle: GroupHandle) => Promise<{ result: undefined; updated: GroupHandle }>
type Lender = (s: RegistryCryptoGroup, fn: Callback) => Promise<unknown>

const options = (s: RegistryCryptoGroup) => ({
  resolveLedgerEntries: s.group.real.resolveLedgerEntries,
})

const replacers: Record<string, Lender> = {
  withHandleReplacing: (s, fn) =>
    s.bobRegistry.withHandleReplacing({ groupID: s.groupID, fn, options: options(s) }),
  withHandleReplacingInTransaction: (s, fn) =>
    s.bobRegistry.withHandleReplacingInTransaction({
      groupID: s.groupID,
      scope: s.bobMember.world.scopes.base,
      fn: ({ handle }) => fn(handle),
      options: options(s),
    }),
}

const lenders: Record<string, Lender> = {
  ...replacers,
  withHandle: ({ bobRegistry, groupID }, fn) => bobRegistry.withHandle({ groupID, fn }),
  'HandleAccess.mutate': ({ bobRegistry, bobMember, groupID }, fn) =>
    createRegistryHandleAccess({
      registry: bobRegistry,
      groupID,
      scope: bobMember.world.scopes.base,
      initialEpoch: 1,
    }).mutate(fn),
}

describe.each(Object.keys(lenders))('a %s callback cannot encrypt', (name) => {
  const lend = lenders[name] as Lender

  test.each(['throws', 'returns'])('when it %s in the same epoch', async (end) => {
    const s = await setup()
    await s.bobRegistry.encrypt({ groupID: s.groupID, plaintext })
    const run = lend(s, async (handle) => {
      await s.attempt(handle)
      if (end === 'throws') throw failure
      return { result: undefined, updated: handle }
    })
    if (end === 'throws') await expect(run).rejects.toBe(failure)
    else await run
    s.assertRefused(2)
    await s.bobRegistry.encrypt({ groupID: s.groupID, plaintext })
    await s.restart().encrypt({ groupID: s.groupID, plaintext })
    s.assertDistinct(3)
  })
})

describe.each(Object.keys(replacers))('a %s callback cannot encrypt', (name) => {
  const lend = replacers[name] as Lender

  test.each(['throws', 'returns'])('when it applies a commit and then %s', async (end) => {
    const s = await setup()
    const built = await s.invite()
    await s.bobRegistry.encrypt({ groupID: s.groupID, plaintext })
    const run = lend(s, async (handle) => {
      await s.attempt(handle)
      await handle.processMessage({ message: built.commitMessage })
      await s.attempt(handle)
      if (end === 'throws') throw failure
      return { result: undefined, updated: handle }
    })
    if (end === 'throws') await expect(run).rejects.toBe(failure)
    else await run
    s.assertRefused(4)
    await s.bobRegistry.encrypt({ groupID: s.groupID, plaintext })
    await s.restart().encrypt({ groupID: s.groupID, plaintext })
    s.assertDistinct(3)
  })
})

test('a group built from a callback handle cannot encrypt', async () => {
  const s = await setup()
  const { aliceRegistry, groupID } = s
  const token = await signLedgerEntry({
    identity: s.alice,
    entry: {
      type: 'app.note',
      groupID,
      subject: s.alice.id,
      value: null,
    },
  })
  await aliceRegistry
    .withHandleReplacing({
      groupID,
      fn: async (handle, persist) => {
        const { newGroup } = await commitLedgerEntries({
          identity: s.alice,
          group: handle,
          tokens: [token],
        })
        await persist(newGroup)
        await s.attempt(newGroup)
        throw failure
      },
    })
    .catch((error: unknown) => expect(error).toBe(failure))
  s.assertRefused(2)
  await aliceRegistry.encrypt({ groupID, plaintext })
  expect(s.probe.sent).toMatchObject([{ epoch: 2, generation: 0 }])
})

test('handles lent for reading or opening cannot encrypt', async () => {
  const s = await setup()
  const { bobRegistry, bobMember, groupID } = s
  const { base } = bobMember.world.scopes
  await bobRegistry.readHandle({ groupID, fn: s.attempt })
  await bobMember.world.scopes.withTransaction(base, async (scope) => {
    await bobRegistry.readHandle({ groupID, scope, fn: s.attempt })
    await s.restart().readHandle({ groupID, scope, fn: s.attempt })
  })
  await bobRegistry.openStaged(groupID, s.attempt)
  s.assertRefused(8)
  await bobRegistry.encrypt({ groupID, plaintext })
  await s.restart().encrypt({ groupID, plaintext })
  s.assertDistinct(2)
})

test('the guard and precondition of a replacement cannot encrypt', async () => {
  const s = await setup()
  const { bobRegistry, groupID } = s
  const next = s.group.real.members[0]?.handle.clone()
  if (next == null) throw new Error('missing handle')
  for (const accepted of [false, true])
    expect(
      await bobRegistry.replaceHandle({
        groupID,
        handle: next,
        guard: s.attempt,
        precondition: async (_, candidate) => {
          await s.attempt(candidate)
          return accepted
        },
      }),
    ).toBe(accepted)
  s.assertRefused(8)
  await bobRegistry.encrypt({ groupID, plaintext })
  await s.restart().encrypt({ groupID, plaintext })
  s.assertDistinct(2)
})

test('the hooks of a seed and a save cannot encrypt', async () => {
  const s = await setup()
  const world = createMemoryGroupStateWorld()
  const { groupID } = s
  const { base } = world.scopes
  const called: Array<string> = []
  const observe = async (name: string, handle: GroupHandle | null | undefined) => {
    if (handle == null) return
    called.push(name)
    await s.attempt(handle)
  }
  const hooks: GroupStateHooks<MemoryScope> = {
    beforeSave: (_, { handle }) => observe('beforeSave', handle),
    afterSave: (_, { handle }) => observe('afterSave', handle),
    beforeSeedSave: (_, { handle }) => observe('beforeSeedSave', handle),
    afterSeedSave: async (_, { handle, previous }) => {
      await observe('afterSeedSave', handle)
      await observe('previous', previous())
    },
  }
  const registry = new GroupHandleRegistry({
    runtime: createRuntime(),
    scopes: world.scopes,
    hooks,
  })
  const committer = s.group.real.committer.handle
  const first = await s.aliceRegistry.readHandle({ groupID, fn: (handle) => handle })
  expect(first).not.toBe(committer)
  await registry.seed({ groupID, handle: first, scope: base })
  await registry.withHandle({ groupID, fn: async () => {} })
  await s.invite()
  const second = await s.aliceRegistry.readHandle({ groupID, fn: (handle) => handle })
  await registry.seed({ groupID, handle: second, scope: base, replace: true })
  expect(called).toEqual([
    'beforeSeedSave',
    'afterSeedSave',
    'beforeSave',
    'afterSave',
    'beforeSeedSave',
    'afterSeedSave',
    'previous',
  ])
  s.assertRefused(14)
})
