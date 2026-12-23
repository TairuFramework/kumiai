import { capabilityDigest } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  didFromInception,
  digestOf,
} from '@kokuin/controller'
import { blake3B64U } from '@kokuin/crypto'
import { createMultiKeyIdentity } from '@kokuin/token'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeGroupAnchor,
  mintLeafCapability,
  processWelcome,
  serializeGroupState,
} from '@kumiai/mls'
import { createGroupMLS, createLedgerEntrySlot } from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { encodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { decodeRequest, signInvite } from '../src/envelope.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { createDeviceJoins } from '../src/joins.js'
import type { DeviceStorage } from '../src/storage.js'

async function controllerFixture() {
  const agent = (seed: number) =>
    createMultiKeyIdentity({
      writeSeed: new Uint8Array(32).fill(seed),
      authoritySeed: new Uint8Array(32).fill(seed + 40),
      agreementSeed: new Uint8Array(32).fill(seed + 80),
    })
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed, profile: 0 })
  const evidence = [inception]
  const controllerID = didFromInception(inception.event)
  const fixtureResolveControllerChain = async () => structuredClone(evidence)
  const alice = await agent(41)
  const bob = await agent(51)
  const carol = await agent(61)
  const entrySlot = createLedgerEntrySlot()
  const { group: initial } = await createGroup({
    identity: alice,
    now: Date.now,
    groupID: 'durable-head',
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const carolBundle = await createKeyPackageBundle({ identity: carol, now: Date.now })
  const firstInvite = await createInvite({
    group: initial,
    identity: alice,
    recipientDID: carol.id,
    permission: 'member',
  })
  const firstCommit = await commitInvite({
    identity: alice,
    now: Date.now,
    group: initial,
    invite: firstInvite.invite,
    keyPackage: carolBundle.publicPackage,
  })
  const { group: receiverGroup } = await processWelcome({
    identity: carol,
    keyPackageBundle: carolBundle,
    invite: firstInvite.invite,
    welcome: firstCommit.welcomeMessage,
    options: {
      resolveLedgerEntries: entrySlot.resolve,
      resolveControllerChain: async () => null,
    },
  })
  const group = firstCommit.newGroup
  const signer = await createControllerIdentity({
    seed,
    profile: 0,
    log: { chain: evidence, events: [] },
  })
  const capability = await mintLeafCapability({
    now: Date.now,
    signer,
    controllerID,
    audience: bob.id,
    leafKey: bob.writeKey.publicKey,
    exp: Math.floor(Date.now() / 1000) + 3600,
  })
  const binding = {
    id: controllerID,
    head: { sequence: inception.event.s, digest: digestOf(inception.event) },
    capabilityDigest: capabilityDigest(capability),
  }
  const bundle = await createKeyPackageBundle({
    now: Date.now,
    identity: bob,
    controller: binding,
    capabilityTokens: [capability],
    resolveControllerChain: fixtureResolveControllerChain,
  })
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const committed = await commitInvite({
    identity: alice,
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  return { alice, bob, carol, entrySlot, receiverGroup, committed, evidence, group }
}

test('a remote controller chain and group survive restart and every durable write crash together', async () => {
  const { carol, entrySlot, receiverGroup, committed, evidence } = await controllerFixture()
  let boundaries = 0
  for (let boundary = 0; boundary <= boundaries; boundary++) {
    const world = createMemoryDeviceWorld()
    const base = await world.open()
    const crash = createCrashingStorage(base)
    const storage: DeviceStorage<MemoryScope> = crash.storage
    storage.resolveControllerChain = (scope) => async () => {
      const stored = await (await storage.device(scope)).hubs.getServerDID('controller-chain')
      return stored == null
        ? null
        : stored === JSON.stringify(evidence)
          ? structuredClone(evidence)
          : null
    }
    const makeRegistry = (store: typeof storage) =>
      createDeviceGroupRegistry({
        storage: store,
        runtime: createRuntime(),
        hooks: {
          stateChanged: async (tx, change) => {
            expect(change.cause).toBe('remoteCommit')
            expect(change.controllerChains).toEqual([evidence])
            expect(store.isTransactionBound(tx)).toBe(true)
            expect(
              await (await store.device(tx)).hubs.setServerDID({
                hubURL: 'controller-chain',
                expected: null,
                serverDID: JSON.stringify(change.controllerChains?.[0]),
              }),
            ).toBe(true)
          },
        },
      })
    const registry = makeRegistry(storage)
    const groupID = receiverGroup.groupID
    await (await storage.device(storage.base)).groups.insert({
      groupID,
      revision: 0,
      status: 'active',
      membership: 0,
      anchored: false,
      anchor: encodeGroupAnchor(receiverGroup.anchor),
      hubStoreID: null,
      designatedHubURL: null,
      source: null,
      hubChange: null,
      installedPublishID: null,
      receipts: [],
    })
    await registry.seed({ groupID, handle: receiverGroup.clone(), cause: 'join' })
    const access = registry.access(groupID)
    const mls = createGroupMLS({
      access,
      identity: carol,
      entrySlot,
      onControllerChains: access.controllerChains,
    })
    const apply = (port: typeof mls) =>
      port.processCommit({
        commit: committed.commitMessage,
        context: {
          resolveControllerChains: async () => [evidence],
          resolveLedgerEntries: async () => committed.newGroup.ledgerTokens,
          resolveCarriedTokens: async () => committed.carriedTokens,
        },
      })
    const writes = crash.writes()
    if (boundary > 0) crash.crashAfter(boundary)
    await apply(mls).catch((error: unknown) => {
      if (boundary === 0) throw error
    })
    if (boundary === 0) boundaries = crash.writes() - writes
    const reopened: DeviceStorage<MemoryScope> = await world.open()
    reopened.resolveControllerChain = (scope) => async () => {
      const stored = await (await reopened.device(scope)).hubs.getServerDID('controller-chain')
      return stored === JSON.stringify(evidence) ? structuredClone(evidence) : null
    }
    const restarted = makeRegistry(reopened)
    const snapshot = await restarted.snapshot(groupID)
    const stored = await (await reopened.device(reopened.base)).hubs.getServerDID(
      'controller-chain',
    )
    expect(stored != null).toBe(snapshot.epoch === Number(committed.newGroup.epoch))
    if (stored == null) {
      const access = restarted.access(groupID)
      await apply(
        createGroupMLS({
          access,
          identity: carol,
          entrySlot,
          onControllerChains: access.controllerChains,
        }),
      )
    }
    const restored = makeRegistry(reopened)
    expect((await restored.snapshot(groupID)).members).toHaveLength(3)
    expect((await restored.snapshot(groupID)).epoch).toBe(Number(committed.newGroup.epoch))
  }
  expect(boundaries).toBeGreaterThan(0)
}, 60_000)

for (const operation of [
  'join',
  'replay',
  'concurrent',
  'cancel',
  'expiry',
  'different',
  'anchor',
  'epoch',
  'forgotten',
] as const) {
  const joining = operation !== 'replay'
  test(`a missing controller chain is resolved from the ${joining ? `base scope during Welcome opening with ${operation}` : 'own commit journal before the hook stores it'}`, async () => {
    const f = await controllerFixture()
    const storage: DeviceStorage<MemoryScope> = await createMemoryDeviceWorld().open()
    const runtime = createRuntime()
    let hooks = 0
    let fetches = 0
    storage.resolveControllerChain = (scope) => async () => {
      const saved = await (await storage.device(scope)).hubs.getServerDID('controller-chain')
      if (saved != null) return structuredClone(f.evidence)
      if (joining) {
        expect(storage.isTransactionBound(scope)).toBe(false)
        await Promise.resolve()
        fetches++
        return structuredClone(f.evidence)
      }
      return null
    }
    const registry = createDeviceGroupRegistry({
      storage,
      runtime,
      hooks: {
        stateChanged: async (tx, change) => {
          expect(change.cause).toBe('ownCommit')
          expect(change.controllerChains).toEqual([f.evidence])
          hooks++
          await (await storage.device(tx)).hubs.setServerDID({
            hubURL: 'controller-chain',
            expected: null,
            serverDID: JSON.stringify(f.evidence),
          })
        },
      },
    })
    const device = {
      storage,
      runtime,
      identity: joining
        ? await createMultiKeyIdentity({
            writeSeed: new Uint8Array(32).fill(71),
            authoritySeed: new Uint8Array(32).fill(111),
            agreementSeed: new Uint8Array(32).fill(151),
          })
        : f.alice,
      protocols: {},
      handlers: () => ({}),
    }
    if (joining) {
      const joins = createDeviceJoins({ device, registry })
      const request = await joins.prepare()
      const { invite } = await createInvite({
        group: f.committed.newGroup,
        identity: f.alice,
        recipientDID: device.identity.id,
        permission: 'member',
      })
      const result = await commitInvite({
        identity: f.alice,
        now: Date.now,
        group: f.committed.newGroup,
        invite,
        keyPackage: decodeRequest(request.request),
      })
      const bytes = await signInvite({
        identity: f.alice,
        recipient: device.identity.id,
        requestDigest: await blake3B64U({ input: request.request }),
        body: {
          groupID: f.group.groupID,
          inviter: f.alice.id,
          anchored: false,
          hubURL: 'https://hub.example/',
          hubStoreID: 'fixture-store',
          hubServerDID: f.alice.id,
          invite: result.invite,
          welcome: result.welcomeMessage,
        },
      })
      const opened = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const original = storage.withTransaction
      let pause = true
      storage.withTransaction = async (scope, fn) => {
        if (pause) {
          pause = false
          opened.resolve()
          await release.promise
        }
        return await original(scope, fn)
      }
      const pending = joins.join(bytes)
      const outcome = pending.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      await opened.promise
      try {
        if (operation === 'concurrent' || operation === 'forgotten') await joins.join(bytes)
        if (operation === 'forgotten') {
          const records = (await storage.device(storage.base)).groups
          const current = await records.get(f.group.groupID)
          if (current == null) throw new Error('Missing group')
          expect(await records.replace({ ...current, status: 'forgotten' })).toBe(true)
        }
        if (operation === 'anchor' || operation === 'epoch') {
          const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
          const other =
            operation === 'anchor'
              ? (
                  await createGroup({
                    identity: f.alice,
                    groupID: f.group.groupID,
                    now: Date.now,
                    hub: { genesisKey: key.publicKey, initialControllerKey: null },
                  })
                ).group
              : result.newGroup
          await (await storage.device(storage.base)).groups.insert({
            groupID: f.group.groupID,
            revision: 0,
            status: 'active',
            membership: 0,
            anchored: operation === 'anchor',
            anchor: encodeGroupAnchor(other.anchor),
            hubStoreID: operation === 'anchor' ? 'fixture-store' : null,
            designatedHubURL: null,
            source: null,
            hubChange: null,
            installedPublishID: null,
            receipts: [],
          })
          if (operation === 'epoch')
            await registry.seed({
              groupID: f.group.groupID,
              handle: result.newGroup,
              cause: 'join',
            })
        }
        if (operation === 'cancel') await joins.cancel(request.requestID)
        if (operation === 'expiry')
          await (await storage.device(storage.base)).joins.expire(Number.MAX_SAFE_INTEGER)
        if (operation === 'different')
          await (await storage.device(storage.base)).joins.consume({
            requestDigest: await blake3B64U({ input: request.request }),
            inviteDigest: await blake3B64U({ input: new Uint8Array([9]) }),
            groupID: f.group.groupID,
            now: runtime.now(),
          })
      } finally {
        release.resolve()
      }
      const settled = await outcome
      if (operation === 'cancel' || operation === 'expiry' || operation === 'different') {
        expect(settled).toMatchObject({ error: { name: 'UnknownJoinError' } })
        const before = fetches
        await expect(joins.join(bytes)).rejects.toMatchObject({ name: 'UnknownJoinError' })
        expect(fetches).toBe(before)
      } else if (operation === 'anchor')
        expect(settled).toMatchObject({ error: { name: 'AnchorMismatchError' } })
      else if (operation === 'forgotten')
        expect(settled).toMatchObject({ error: { name: 'GroupForgottenError' } })
      else expect(settled).toMatchObject({ value: { groupID: f.group.groupID } })
      expect(fetches).toBeGreaterThan(0)
    } else {
      const groupID = f.group.groupID
      await (await storage.device(storage.base)).groups.insert({
        groupID,
        revision: 0,
        status: 'active',
        membership: 0,
        anchored: false,
        anchor: encodeGroupAnchor(f.group.anchor),
        hubStoreID: null,
        designatedHubURL: null,
        source: null,
        hubChange: null,
        installedPublishID: null,
        receipts: [],
      })
      await registry.seed({ groupID, handle: f.group, cause: 'create' })
      const commits = createDeviceGroupCommits({ device, registry, groupID })
      const journal = encodeCommitRecord({
        kind: 'invite',
        candidate: serializeGroupState(f.committed.newGroup),
        added: [f.bob.id],
        removed: [],
      })
      await commits.journal.put({
        kind: 'invite',
        publishID: 'bound-invite',
        expectedHead: null,
        epoch: Number(f.group.epoch),
        commit: f.committed.commitMessage,
        bodies: [],
        tokens: f.committed.carriedTokens,
        controllerChains: [f.evidence],
        journal,
      })
      await commits.adoptJournalled(journal)
      await commits.adoptJournalled(journal)
      expect(hooks).toBe(1)
      const restored = createDeviceGroupRegistry({ storage, runtime })
      expect((await restored.snapshot(groupID)).members).toHaveLength(3)
    }
  }, 60_000)
}
