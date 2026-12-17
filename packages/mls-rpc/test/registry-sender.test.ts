import type * as mls from '@kumiai/mls'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  LeafLapsedError,
  processWelcome,
  renewLeaf,
  restoreGroupState,
  serializeGroupState,
  UnsupportedStateVersionError,
} from '@kumiai/mls'
import {
  createRegistryGroupCrypto,
  GroupHandleConflictError,
  GroupHandleRegistry,
  type StoredGroupState,
} from '@kumiai/mls-rpc'
import {
  createMemoryGroupStateWorld,
  type MemoryScope,
  randomDeviceIdentity,
} from '@kumiai/mls-rpc-testing'
import { encodeAppAAD, type GroupCrypto } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { createProposal, defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { fixtureOptions } from './fixtures/capability-tokens.js'
import { timedBinding } from './fixtures/controller.js'
import { fixtureChain, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import {
  createManualScheduler,
  createRegistryGroup,
  type RegistryGroup,
} from './fixtures/registry-world.js'

vi.mock('@kumiai/mls', async (importOriginal) => {
  const original = await importOriginal<typeof mls>()
  return { ...original, restoreGroupState: vi.fn(original.restoreGroupState) }
})

const restores = vi.mocked(restoreGroupState)
const runtime = createRuntime()
const groups: Array<RegistryGroup> = []
const registries: Array<GroupHandleRegistry<MemoryScope>> = []
const bytes = (value: string) => new TextEncoder().encode(value)
const text = (value: Uint8Array) => new TextDecoder().decode(value)
const aad = encodeAppAAD({ intent: 'log', topicID: 'restore-count' })
const ref = (id: string) => ({
  id,
  topicID: 'restore-count',
  protocol: 'test/log',
  segment: 1,
  position: '1',
})
const senderGeneration = (handle: GroupHandle) => handle.senderGeneration()

async function setup() {
  const scheduler = createManualScheduler()
  const group = await createRegistryGroup({
    id: `registry-sender-${groups.length}`,
    size: 2,
    registry: { scheduleReceiveFlush: scheduler.schedule },
  })
  groups.push(group)
  const alice = group.members[0]
  const bob = group.members[1]
  if (alice == null || bob == null) throw new Error('missing members')
  const crypto = (registry: GroupHandleRegistry<MemoryScope>, initialEpoch = 2) =>
    createRegistryGroupCrypto({ registry, groupID: group.groupID, initialEpoch, runtime })
  const store = await alice.world.scopes.store(alice.world.scopes.base)
  const bobStore = await bob.world.scopes.store(bob.world.scopes.base)
  const stored = async (receiver = false) => {
    const state = await (receiver ? bobStore : store).get(group.groupID)
    if (state == null || state.deleted) throw new Error('missing live state')
    return state
  }
  const restart = (receiver = false) => {
    const registry = (receiver ? bob : alice).restart()
    registries.push(registry)
    return registry
  }
  const read = (registry: GroupHandleRegistry<MemoryScope>) =>
    registry.readHandle({ groupID: group.groupID, fn: senderGeneration })
  const bobCrypto = createRegistryGroupCrypto({
    registry: bob.registry,
    groupID: group.groupID,
    initialEpoch: 2,
    runtime,
    pending: {
      scope: bob.world.scopes.base,
      list: () => bobStore.listOpened(group.groupID),
      complete: (id) => bobStore.completeOpened(group.groupID, id),
    },
  })
  restores.mockClear()
  return {
    group,
    groupID: group.groupID,
    alice,
    bob,
    store,
    bobStore,
    stored,
    restart,
    read,
    crypto,
    aliceCrypto: crypto(alice.registry),
    bobCrypto,
  }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const registry of registries.splice(0)) await registry.dispose()
  for (const group of groups.splice(0)) {
    for (const member of group.members) await member.registry.dispose()
  }
})

test('a staged open clones the held handle without restoring', async () => {
  const s = await setup()
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const opened = await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })
  expect(text(opened.payload)).toBe('durable')
  expect(restores).not.toHaveBeenCalled()
})

test('merging dirty receives into a moved row restores no handle', async () => {
  const s = await setup()
  const sealed = await s.aliceCrypto.wrap({ bytes: bytes('durable'), aad })
  const ephemeral = await s.aliceCrypto.wrap({ bytes: bytes('ephemeral') })
  let writes = 0
  let atStagedWrite = -1
  let atMergeSave = -1
  s.bob.store.intercept('saveOpened', (next) => async (params) => {
    if (writes++ === 0) {
      atStagedWrite = restores.mock.calls.length
      expect(text((await s.bobCrypto.unwrap({ bytes: ephemeral })).payload)).toBe('ephemeral')
      const state = await s.stored(true)
      expect(
        await s.bobStore.save({
          groupID: s.groupID,
          serialized: state.serialized,
          stateVersion: state.stateVersion + 1,
          expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
        }),
      ).toBe(true)
      s.bob.store.intercept('save', (save) => async (value) => {
        atMergeSave = restores.mock.calls.length
        return save(value)
      })
    }
    return next(params)
  })
  expect(
    text((await s.bobCrypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref('f1') })).payload),
  ).toBe('durable')
  expect(writes).toBe(2)
  expect(atStagedWrite).toBeGreaterThanOrEqual(0)
  expect(atMergeSave - atStagedWrite).toBe(0)
  const reloaded = s.restart(true)
  const restarted = createRegistryGroupCrypto({
    registry: reloaded,
    groupID: s.groupID,
    initialEpoch: await reloaded.readHandle({
      groupID: s.groupID,
      fn: (handle) => Number(handle.epoch),
    }),
    runtime,
    pending: {
      scope: s.bob.world.scopes.base,
      list: () => s.bobStore.listOpened(s.groupID),
      complete: (id) => s.bobStore.completeOpened(s.groupID, id),
    },
  })
  await expect(restarted.unwrap({ bytes: ephemeral })).rejects.toThrow()
  await expect(restarted.unwrap({ bytes: sealed })).rejects.toThrow()
})

test('a staged open racing a live send keeps the local sender lease', async () => {
  const s = await setup()
  const retained = await s.bobCrypto.wrap({ bytes: bytes('retained announce') })
  await s.bobCrypto.wrap({ bytes: bytes('second') })
  await s.bobCrypto.wrap({ bytes: bytes('third') })
  const incoming = await s.aliceCrypto.wrap({ bytes: bytes('durable incoming'), aad })
  const stop = s.bob.store.intercept('saveOpened', (next) => async (params) => {
    stop()
    await s.bobCrypto.wrap({ bytes: bytes('live during staged write') })
    return next(params)
  })
  expect(
    text(
      (await s.bobCrypto.unwrap({ bytes: incoming, expectedAAD: aad, frame: ref('race') })).payload,
    ),
  ).toBe('durable incoming')
  expect(await s.read(s.bob.registry)).toBe(4)
  const live = await s.bobCrypto.wrap({ bytes: bytes('live after staged open') })
  expect(await s.read(s.bob.registry)).toBe(5)
  expect(text((await s.aliceCrypto.unwrap({ bytes: live })).payload)).toBe('live after staged open')
  expect(text((await s.aliceCrypto.unwrap({ bytes: retained })).payload)).toBe('retained announce')
})

test('a restore after a crash starts past the reserved generations', async () => {
  const s = await setup()
  for (const payload of ['first', 'second', 'third'])
    await s.aliceCrypto.wrap({ bytes: bytes(payload) })
  const generation = await s.read(s.alice.registry)
  const state = await s.stored()
  expect(state.senderGenerationHWM).toBeGreaterThan(generation)
  const restarted = s.restart()
  expect(await s.read(restarted)).toBe(state.senderGenerationHWM)
  const crypto = createRegistryGroupCrypto({
    registry: restarted,
    groupID: s.groupID,
    initialEpoch: state.serialized.epoch,
    runtime,
  })
  const sealed = await crypto.wrap({ bytes: bytes('after crash') })
  expect(await s.read(restarted)).toBe(state.senderGenerationHWM + 1)
  expect(text((await s.bobCrypto.unwrap({ bytes: sealed })).payload)).toBe('after crash')
})

type AdvanceSetup = {
  group: RegistryGroup
  groupID: string
}

async function prepareAdvance(s: AdvanceSetup) {
  const authorWorld = createMemoryGroupStateWorld()
  const restart = () => {
    const registry = new GroupHandleRegistry({ runtime, scopes: authorWorld.scopes })
    registries.push(registry)
    return registry
  }
  const authorRegistry = restart()
  await authorRegistry.seed({
    groupID: s.groupID,
    handle: s.group.real.committer.handle,
    scope: authorWorld.scopes.base,
  })
  const store = await authorWorld.scopes.store(authorWorld.scopes.base)
  const newcomer = await randomDeviceIdentity()
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: newcomer }))
  const built = await authorRegistry.readHandle({
    groupID: s.groupID,
    fn: async (handle) => {
      const { invite } = await createInvite({
        group: handle,
        identity: s.group.real.committer.identity,
        recipientDID: newcomer.id,
        permission: 'member',
      })
      return {
        ...(await commitInvite({
          identity: s.group.real.committer.identity,
          now: Date.now,
          group: handle,
          keyPackage: bundle.publicPackage,
          invite,
        })),
        invite,
      }
    },
  })
  const world = createMemoryGroupStateWorld()
  const registry = new GroupHandleRegistry({ runtime, scopes: world.scopes })
  registries.push(registry)
  const joined = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: newcomer,
    invite: built.invite,
    welcome: built.welcomeMessage,
    keyPackageBundle: bundle,
  })
  await registry.seed({ groupID: s.groupID, handle: joined.group, scope: world.scopes.base })
  return { ...built, registry, authorRegistry, authorWorld, store, restart }
}

type AssertRestartParams = {
  groupID: string
  restart: () => GroupHandleRegistry<MemoryScope>
  sender: GroupCrypto
  epoch: number
  members: Array<string>
}

async function assertRestart({ groupID, restart, sender, epoch, members }: AssertRestartParams) {
  const registry = restart()
  const first = await registry.readHandle({ groupID, fn: (handle) => handle })
  expect(Number(first.epoch)).toBe(epoch)
  expect(
    first
      .listMembers()
      .map((member) => member.id)
      .sort(),
  ).toEqual(members.toSorted())
  const second = await registry.readHandle({ groupID, fn: (handle) => handle })
  expect(first).not.toBe(second)
  const crypto = createRegistryGroupCrypto({ registry, groupID, initialEpoch: epoch, runtime })
  const sealed = await sender.wrap({ bytes: bytes('after restart') })
  expect(text((await crypto.unwrap({ bytes: sealed })).payload)).toBe('after restart')
}

test.each(['restore count', 'restart state'])(
  'replacing a cached handle preserves %s',
  async (check) => {
    const s = await setup()
    const built = await prepareAdvance(s)
    restores.mockClear()
    await built.authorRegistry.seed({
      groupID: s.groupID,
      handle: built.newGroup,
      scope: built.authorWorld.scopes.base,
      replace: true,
    })
    if (check === 'restore count') expect(restores).toHaveBeenCalledTimes(0)
    const sender = s.crypto(built.registry, 3)
    await assertRestart({
      groupID: s.groupID,
      restart: built.restart,
      sender,
      epoch: 3,
      members: built.newGroup.listMembers().map((member) => member.id),
    })
  },
)

test('a newer row version beats a warm cache', async () => {
  const s = await setup()
  const built = await prepareAdvance(s)
  const state = await built.store.get(s.groupID)
  if (state == null || state.deleted) throw new Error('missing live state')
  expect(
    await built.store.save({
      groupID: s.groupID,
      serialized: state.serialized,
      stateVersion: state.stateVersion + 1,
      expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
    }),
  ).toBe(true)
  restores.mockClear()
  await built.authorRegistry.seed({
    groupID: s.groupID,
    handle: built.newGroup,
    scope: built.authorWorld.scopes.base,
    replace: true,
  })
  expect(restores).toHaveBeenCalledTimes(1)
  const sender = s.crypto(built.registry, 3)
  await assertRestart({
    groupID: s.groupID,
    restart: built.restart,
    sender,
    epoch: 3,
    members: built.newGroup.listMembers().map((member) => member.id),
  })
})

test('an obsolete state surfaces UnsupportedStateVersionError', async () => {
  const s = await setup()
  const state = await s.stored()
  const obsolete = { ...state.serialized, mlsState: new Uint8Array(state.serialized.mlsState) }
  obsolete.mlsState[0] = 3
  s.alice.store.intercept('get', () => async () => ({
    ...state,
    serialized: obsolete,
    stateVersion: state.stateVersion + 1,
  }))
  const registry = s.restart()
  await expect(
    registry.readHandle({ groupID: s.groupID, fn: async (group) => group.epoch }),
  ).rejects.toBeInstanceOf(UnsupportedStateVersionError)
})

test('restore fast-forwards a sender far behind its mark without encrypting', async () => {
  const s = await setup()
  await s.store.reserveSenderGenerations({
    groupID: s.groupID,
    epoch: 2,
    current: 0,
    size: 2000,
    expectedHWM: 0,
  })
  const handle = await s.alice.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  const encrypt = vi.spyOn(Object.getPrototypeOf(handle), 'encrypt')
  expect(await s.read(s.restart())).toBe(2000)
  expect(encrypt).not.toHaveBeenCalled()
})

test('a state with unapplied proposals restores without advancing', async () => {
  const s = await setup()
  const peer = s.group.real.members[1]?.peer
  if (peer == null) throw new Error('missing peer')
  const built = await createProposal({
    context: peer.context,
    state: peer.state,
    proposal: {
      proposalType: defaultProposalTypes.group_context_extensions,
      groupContextExtensions: { extensions: peer.state.groupContext.extensions },
    },
  })
  const frame = encode(mlsMessageEncoder, built.message)
  const group = await s.alice.registry.readHandle({ groupID: s.groupID, fn: (handle) => handle })
  await group.processMessage({ message: frame, commitPolicy: () => 'accept' })
  expect(group.pendingProposals()).toHaveLength(1)
  const state: StoredGroupState = {
    deleted: false,
    serialized: serializeGroupState(group),
    stateVersion: 0,
    senderGenerationHWM: 64,
  }
  s.alice.store.intercept('get', () => async () => state)
  const observed = await s.restart().readHandle({
    groupID: s.groupID,
    fn: (handle) => ({
      proposals: handle.pendingProposals().length,
      generation: senderGeneration(handle),
    }),
  })
  expect(observed).toEqual({ proposals: 1, generation: 0 })
})

test('a lapsed leaf restores as stored', async () => {
  const s = await setup()
  const startedAt = Date.now()
  const now = Math.floor(startedAt / 1000)
  const alice = s.group.real.members[0]?.identity
  const bob = s.group.real.members[1]?.identity
  if (alice == null || bob == null) throw new Error('missing identities')
  const binding = await timedBinding({ identity: alice, iat: now - 10, exp: now + 3600 })
  const created = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID: s.groupID,
      controller: binding,
      controllerLog: { chain: fixtureChain(binding.head), events: [] },
    }),
  )
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: bob,
      controller: await timedBinding({ identity: bob, iat: now - 10, exp: now + 3600 }),
    }),
  )
  const { invite } = await createInvite({
    group: created.group,
    identity: alice,
    recipientDID: bob.id,
  })
  const admitted = await commitInvite({
    identity: alice,
    now: Date.now,
    group: created.group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const receiver = (
    await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: admitted.welcomeMessage,
      keyPackageBundle: bundle,
    })
  ).group
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(startedAt + 3_661_000)
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: bob,
      now: Date.now,
      group: receiver,
      binding: await timedBinding({
        identity: bob,
        iat: Math.floor(Date.now() / 1000) - 10,
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    }),
  )
  const lapsed = admitted.newGroup
  await lapsed.processMessage({
    message: renewed.commitMessage,
    resolveCarriedTokens: async () => renewed.carriedTokens,
  })
  expect(lapsed.sendAdmission()).toMatchObject({ admissible: false, reason: 'lapsed' })
  await expect(lapsed.advanceSenderGeneration({ target: 64 })).rejects.toBeInstanceOf(
    LeafLapsedError,
  )
  const stored = senderGeneration(lapsed)
  s.alice.store.intercept('get', () => async () => ({
    deleted: false,
    serialized: serializeGroupState(lapsed),
    stateVersion: 0,
    senderGenerationHWM: stored + 64,
  }))
  const observed = await s.restart().readHandle({
    groupID: s.groupID,
    fn: (handle) => ({ admission: handle.sendAdmission(), generation: senderGeneration(handle) }),
  })
  expect(observed).toEqual({
    admission: expect.objectContaining({ admissible: false, reason: 'lapsed' }),
    generation: stored,
  })
}, 30000)

test('a renewal whose receive flush loses its compare-and-swap still sends', async () => {
  const s = await setup()
  const frame = await s.alice.registry.withSenderHandle(s.groupID, (handle) =>
    handle.encrypt({ plaintext: bytes('inbound') }),
  )
  await s.bob.registry.withReceiveHandle(s.groupID, async (handle) => ({
    result: await handle.decrypt({ message: frame }),
    accepted: 1,
  }))
  const state = await s.stored(true)
  const receiver = s.group.real.members[1]?.handle
  const sender = s.group.real.members[0]?.handle
  if (receiver == null || sender == null) throw new Error('missing handles')
  expect(
    await s.bobStore.save({
      groupID: s.groupID,
      serialized: serializeGroupState(receiver),
      stateVersion: state.stateVersion + 1,
      expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
    }),
  ).toBe(true)
  const reply = await s.bob.registry.withSenderHandle(s.groupID, (handle) =>
    handle.encrypt({ plaintext: bytes('reply') }),
  )
  expect(text((await sender.decrypt({ message: reply })).payload)).toBe('reply')
})

for (const exhaust of [false, true]) {
  test(
    exhaust
      ? 'a renewal that never wins gives up without encrypting'
      : 'a renewal that keeps losing its compare-and-swap still sends',
    async () => {
      const s = await setup()
      const sender = s.group.real.members[0]?.handle
      if (sender == null) throw new Error('missing sender')
      const inbound = await sender.encrypt({ plaintext: bytes('inbound') })
      await s.bob.registry.withReceiveHandle(s.groupID, async (handle) => ({
        result: await handle.decrypt({ message: inbound }),
        accepted: 1,
      }))
      let conflicts = 0
      const stop = s.bob.store.intercept('save', (next) => async (params) => {
        if (exhaust || conflicts < 3) {
          conflicts++
          const state = await s.stored(true)
          await next({
            groupID: s.groupID,
            serialized: state.serialized,
            stateVersion: state.stateVersion + 1,
            expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
          })
        }
        return next(params)
      })
      const encrypt = vi.fn((handle: GroupHandle) => handle.encrypt({ plaintext: bytes('reply') }))
      if (exhaust) {
        await expect(s.bob.registry.withSenderHandle(s.groupID, encrypt)).rejects.toBeInstanceOf(
          GroupHandleConflictError,
        )
        expect(conflicts).toBeGreaterThan(0)
        expect(conflicts).toBeLessThanOrEqual(36)
        expect(encrypt).not.toHaveBeenCalled()
        stop()
        await s.bob.registry.flushReceives(s.groupID)
        await expect(
          s.restart(true).withReceiveHandle(s.groupID, async (handle) => ({
            result: await handle.decrypt({ message: inbound }),
            accepted: 1,
          })),
        ).rejects.toThrow()
      } else {
        const reply = await s.bob.registry.withSenderHandle(s.groupID, encrypt)
        expect(conflicts).toBe(3)
        expect(text((await sender.decrypt({ message: reply })).payload)).toBe('reply')
        stop()
      }
    },
  )
}

test('each restart consumes one lease', async () => {
  const s = await setup()
  const gaps: Array<number> = []
  const frames: Array<Uint8Array> = []
  for (let launch = 0; launch < 5; launch++) {
    frames.push(
      await s
        .restart()
        .withSenderHandle(s.groupID, (handle) =>
          handle.encrypt({ plaintext: bytes(`launch ${launch}`) }),
        ),
    )
    const state = await s.stored()
    const stored = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: state.serialized,
    })
    gaps.push(state.senderGenerationHWM - senderGeneration(stored))
  }
  expect(Math.max(...gaps), `gaps ${gaps.join(', ')}`).toBeLessThanOrEqual(64)
  const receiver = s.group.real.members[1]?.handle
  if (receiver == null) throw new Error('missing receiver')
  for (const [launch, frame] of frames.entries())
    expect(text((await receiver.decrypt({ message: frame })).payload)).toBe(`launch ${launch}`)
})

test('a reopened sender never reuses an application generation', async () => {
  const s = await setup()
  const firstPayload = bytes('before reopening')
  const firstFrame = await s.aliceCrypto.wrap({ bytes: firstPayload })
  expect((await s.bobCrypto.unwrap({ bytes: firstFrame })).payload).toEqual(firstPayload)
  const reopenedCrypto = s.crypto(s.restart())
  const secondPayload = bytes('after reopening')
  const secondFrame = await reopenedCrypto.wrap({ bytes: secondPayload })
  expect((await s.bobCrypto.unwrap({ bytes: secondFrame })).payload).toEqual(secondPayload)
})

test('a crash mid-lease resumes at the mark and the receiver accepts the gap', async () => {
  const s = await setup()
  const first = await s.aliceCrypto.wrap({ bytes: bytes('published before crash') })
  expect((await s.bobCrypto.unwrap({ bytes: first })).payload).toEqual(
    bytes('published before crash'),
  )
  const reserved = (await s.stored()).senderGenerationHWM
  expect(reserved).toBe(64)
  await s.alice.registry.readHandle({
    groupID: s.groupID,
    fn: (handle) => handle.encrypt({ plaintext: bytes('lost at crash') }),
  })
  const reopenedRegistry = s.restart()
  const nextGeneration = await s.read(reopenedRegistry)
  expect(nextGeneration).toBeGreaterThanOrEqual(reserved ?? 0)
  const next = bytes('published after crash')
  expect(
    (await s.bobCrypto.unwrap({ bytes: await s.crypto(reopenedRegistry).wrap({ bytes: next }) }))
      .payload,
  ).toEqual(next)
})

test('a reserved but unused lease is skipped after a crash', async () => {
  const s = await setup()
  const hwm = await s.store.reserveSenderGenerations({
    groupID: s.groupID,
    epoch: 2,
    current: 0,
    size: 64,
    expectedHWM: 0,
  })
  expect(hwm).toBe(64)
  const reopenedRegistry = s.restart()
  expect(await s.read(reopenedRegistry)).toBe(64)
  const payload = bytes('first frame after lease-only crash')
  expect(
    (await s.bobCrypto.unwrap({ bytes: await s.crypto(reopenedRegistry).wrap({ bytes: payload }) }))
      .payload,
  ).toEqual(payload)
})

test('one reservation covers many wraps without state saves', async () => {
  const s = await setup()
  const saves = s.alice.store.count('save')
  const reserves = s.alice.store.count('reserveSenderGenerations')
  const payload = bytes('leased frame')
  for (let index = 0; index < 3; index++)
    expect(
      (await s.bobCrypto.unwrap({ bytes: await s.aliceCrypto.wrap({ bytes: payload }) })).payload,
    ).toEqual(payload)
  expect(s.alice.store.count('save') - saves).toBe(0)
  expect(s.alice.store.count('reserveSenderGenerations') - reserves).toBe(1)
})

test('concurrent wraps share one lease without restoring the handle', async () => {
  const s = await setup()
  const gets = s.alice.store.count('get')
  const reserves = s.alice.store.count('reserveSenderGenerations')
  const held = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  s.alice.store.intercept('reserveSenderGenerations', (next) => async (params) => {
    started.resolve()
    await held.promise
    return next(params)
  })
  const wraps = Promise.all(
    [1, 2, 3].map((value) => s.aliceCrypto.wrap({ bytes: new Uint8Array([value]) })),
  )
  await started.promise
  await new Promise((resolve) => setTimeout(resolve, 0))
  held.resolve()
  expect(await wraps).toHaveLength(3)
  expect(s.alice.store.count('reserveSenderGenerations') - reserves).toBe(1)
  expect(s.alice.store.count('get') - gets).toBe(0)
  expect((await s.stored()).senderGenerationHWM).toBe(64)
})

test('a sender reserves 64 generations and the receiver opens the next frame', async () => {
  const s = await setup()
  const payload = bytes('after an unpublished lease')
  const frame = await s.alice.registry.readHandle({
    groupID: s.groupID,
    fn: async (handle) => {
      const copy = handle.clone()
      for (let index = 0; index < 64; index++) await copy.encrypt({ plaintext: new Uint8Array() })
      expect(copy.senderGeneration()).toBe(64)
      expect(handle.senderGeneration()).toBe(0)
      for (let index = 0; index < 64; index++) await handle.encrypt({ plaintext: new Uint8Array() })
      return await handle.encrypt({ plaintext: payload })
    },
  })
  expect((await s.bobCrypto.unwrap({ bytes: frame })).payload).toEqual(payload)
  await s.bob.registry.flushReceives(s.groupID)
})

test.each(['commit', 'rollback'])(
  'a restore inside a transaction does not use the timer yield (%s)',
  async (settlement) => {
    const s = await setup()
    const before = await s.stored(true)
    s.bob.registry.invalidate(s.groupID)
    restores.mockClear()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate'] })
    const run = s.bob.world.scopes.withTransaction(s.bob.world.scopes.base, async (scope) => {
      await s.bob.registry.withHandleReplacing({
        groupID: s.groupID,
        scope,
        fn: async (handle) => {
          expect(s.bob.world.scopes.isTransactionBound(scope)).toBe(true)
          return { result: undefined, updated: handle }
        },
      })
      if (settlement === 'rollback') throw new Error('rollback restoration')
    })
    if (settlement === 'rollback') await expect(run).rejects.toThrow('rollback restoration')
    else await run
    expect(vi.getTimerCount()).toBe(0)
    expect(restores).toHaveBeenCalledWith(expect.objectContaining({ yield: false }))
    const after = await s.stored(true)
    if (settlement === 'rollback') expect(after).toEqual(before)
    else expect(after.serialized.epoch).toBe(before.serialized.epoch)
  },
)
