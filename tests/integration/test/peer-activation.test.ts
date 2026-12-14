import { isDeepStrictEqual } from 'node:util'
import { randomIdentity } from '@kokuin/token'
import { deriveChainID, deriveNodeID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import {
  createInvite,
  createKeyPackageBundle,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import {
  buildInviteCommit,
  createGroupCrypto,
  createGroupMLS,
  createHubAnchoredGroup,
  createLedgerEntrySlot,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  GroupHandleRegistry,
  guardedReplace,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { createMemoryGroupStateWorld } from '@kumiai/mls-rpc-testing'
import {
  type AdoptionRecord,
  createGroupPeer,
  HubActivationError,
  RecoveryRequiredError,
} from '@kumiai/rpc'
import { createMemoryPeerStoresFixture, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test } from 'vitest'

import {
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  decodeJournal,
  encodeJournal,
} from './app-lane-e2e.js'
import { createActivationHost } from './fixtures/activation-host.js'
import { wireFixture } from './fixtures/delegated-recovery.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

type CryptoVariant = 'ordinary' | 'registry'

async function setup(variant: CryptoVariant) {
  const identity = randomIdentity()
  const stores = createMemoryPeerStoresFixture()
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(33))
  let durable: import('@kumiai/mls').SerializedGroupState | undefined
  const created = await createHubAnchoredGroup({
    identity,
    groupID: 'ordinary-anchored-root',
    now: Date.now,
    registrationStore: stores.stores.registrationStore,
    controllerSigner: {
      controllerKey: async () => ({ alg: 'Ed25519', bytes: controller.publicKey }),
      signController: async () => null,
    },
    persist: async ({ group }) => {
      durable = structuredClone(serializeGroupState(group))
    },
  })
  let group = created.group
  const originalGenesis = await stores.stores.registrationStore.get()
  const wire = wireFixture(cleanup)
  let connection = wire.connect(identity)
  const metadata = new Map<string, Uint8Array>()
  const host = createActivationHost({
    read: async (key) => metadata.get(key) ?? null,
    write: async ({ key, value }) => {
      metadata.set(key, value.slice())
    },
  })
  const info = await connection.adapter.info?.()
  if (info == null) throw new Error('Missing hub store identity')
  const source = await host.source({
    groupID: group.groupID,
    anchored: true,
    requested: { logSource: `hub:${info.storeID}` },
  })
  const world = createMemoryGroupStateWorld()
  let registry = new GroupHandleRegistry({ scopes: world.scopes, runtime: createRuntime() })
  const openAccess = async (seed = false) => {
    if (variant === 'registry') {
      if (seed)
        await registry.seed({ groupID: group.groupID, handle: group, scope: world.scopes.base })
      return createRegistryHandleAccess({
        registry,
        groupID: group.groupID,
        initialEpoch: Number(group.epoch),
        scope: world.scopes.base,
      })
    }
    return simpleHandleAccess({
      handle: () => group,
      adopt: async (next) => {
        group = next
      },
      persist: async (next) => {
        durable = structuredClone(serializeGroupState(next))
      },
    })
  }
  let access = await openAccess(true)
  const openCrypto = () =>
    variant === 'ordinary'
      ? createGroupCrypto({ access })
      : createRegistryGroupCrypto({
          registry,
          groupID: group.groupID,
          initialEpoch: Number(group.epoch),
          runtime: createRuntime(),
        })
  const crypto = openCrypto()
  const journal = createMemoryCommitJournal()
  const outbox = createMemoryAppOutbox()
  let commitGap = false
  const guardedHub = (adapter: typeof connection.adapter) => ({
    ...adapter,
    get chain() {
      return adapter.chain
    },
    get connectionGate() {
      return adapter.connectionGate
    },
    get events() {
      return adapter.events
    },
    fetchTopic: async (request: Parameters<typeof adapter.fetchTopic>[0]) => {
      const result = await adapter.fetchTopic(request)
      return commitGap && request.bound === true ? { ...result, gap: true } : result
    },
  })
  const duties = new Map<string, AdoptionRecord>()
  const peerParams = {
    ...source,
    hub: guardedHub(connection.adapter),
    crypto,
    mls: createGroupMLS({ access, identity, entrySlot: createLedgerEntrySlot() }),
    ...stores.stores,
    adoptionObligations: {
      list: async () => structuredClone([...duties.values()]),
      put: async (record: AdoptionRecord) => {
        const prior = duties.get(record.publishID)
        if (prior != null && !isDeepStrictEqual(prior, record)) throw new Error('Conflicting duty')
        duties.set(record.publishID, structuredClone(record))
      },
      clear: async (publishID: string) => {
        duties.delete(publishID)
      },
    },
    journal,
    recoveryJournal: createMemoryRecoveryJournal(),
    appOutbox: outbox,
    appOutboxLimit: 10,
    adoptJournalled: async (bytes: Uint8Array) => {
      const restored = await restoreGroupState({ serialized: decodeJournal(bytes) })
      if (restored.epoch > group.epoch) await guardedReplace({ access, next: restored })
    },
    localDID: identity.id,
    protocols: {
      activation: { message: { type: 'event', data: { type: 'object' } } },
    } as const,
    handlers: { activation: { message: () => {} } },
  }
  const peer = createGroupPeer(peerParams)
  let activePeer = peer
  cleanup.push(async () => {
    await activePeer.dispose()
    await activePeer.drained()
    await registry.dispose()
  })
  await peer.resync()
  return {
    peer,
    crypto,
    access,
    stores,
    wire,
    identity,
    connection,
    source,
    originalGenesis,
    outbox,
    journal,
    group: () => group,
    strand: () => {
      commitGap = true
    },
    restart: async () => {
      await activePeer.dispose()
      await activePeer.drained()
      await connection.adapter.dispose()
      connection = wire.connect(identity)
      if (variant === 'registry') {
        group = await access.read((handle) => handle)
        durable = structuredClone(serializeGroupState(group))
      }
      await registry.dispose()
      registry = new GroupHandleRegistry({ scopes: world.scopes, runtime: createRuntime() })
      if (durable == null) throw new Error('Missing durable MLS snapshot')
      group = await restoreGroupState({ serialized: structuredClone(durable) })
      access = await openAccess()
      const reopened = await stores.reopen()
      activePeer = createGroupPeer({
        ...peerParams,
        ...reopened,
        hub: guardedHub(connection.adapter),
        crypto: openCrypto(),
        mls: createGroupMLS({ access, identity, entrySlot: createLedgerEntrySlot() }),
      })
      await activePeer.resync()
      return activePeer
    },
  }
}

test.each(['ordinary', 'registry'] as const)(
  'ordinary peer registers and durably proves its created root (%s)',
  async (variant) => {
    const { crypto, stores, wire, connection, originalGenesis } = await setup(variant)
    const anchor = await crypto.hubAnchor()
    if (anchor == null) throw new Error('Missing authenticated anchor')
    const chainID = deriveChainID(anchor.genesisKey)
    const installed = await crypto.hubEpochKey()
    await expect((await stores.reopen()).anchorStore.load()).resolves.toMatchObject({
      proved: {
        audience: wire.identity.id,
        chainID: toB64U(chainID),
        nodeID: toB64U(deriveNodeID({ chainID, publicKey: installed.publicKey })),
        epoch: installed.epoch,
      },
    })
    expect(await stores.stores.registrationStore.get()).toBeNull()
    expect((await connection.adapter.chain?.info({ chainID: toB64U(chainID) }))?.genesis).toEqual(
      originalGenesis,
    )
  },
)

test.each(['ordinary', 'registry'] as const)(
  'a real walker strand closes publication and adoption gates (%s)',
  async (variant) => {
    const f = await setup(variant)
    const member = f.peer.protocol('activation')
    await member.dispatch('message', { data: {} })
    f.strand()
    const adoption = await f.peer.reconcileAdoptions()
    expect((await f.outbox.getCommitCursor())?.stranded).toBe(true)
    expect(adoption.state).toBe('stranded')
    await expect(member.dispatch('message', { data: {} })).rejects.toBeInstanceOf(
      HubActivationError,
    )
    let builds = 0
    await expect(
      f.peer.commit({
        build: async () => {
          builds++
          throw new Error('must not build while stranded')
        },
      }),
    ).rejects.toBeInstanceOf(RecoveryRequiredError)
    expect(builds).toBe(0)
    const restarted = await f.restart()
    await expect(restarted.reconcileAdoptions()).resolves.toMatchObject({ state: 'stranded' })
  },
)

test.each(['ordinary', 'registry'] as const)(
  'normal commit switches commit coverage to its installed child (%s)',
  async (variant) => {
    const f = await setup(variant)
    const joining = randomIdentity()
    const bundle = await createKeyPackageBundle({ identity: joining, now: Date.now })
    await f.peer.commit({
      build: buildInviteCommit({
        access: f.access,
        now: Date.now,
        prepare: async ({ group }) => ({
          invite: (
            await createInvite({
              group,
              identity: f.identity,
              recipientDID: joining.id,
              permission: 'member',
            })
          ).invite,
          keyPackage: bundle.publicPackage,
          options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
        }),
      }),
    })
    const installed = (await f.stores.stores.anchorStore.load())?.proved
    expect(installed).not.toBeNull()
    const cursor = await f.outbox.getCommitCursor()
    expect(
      cursor == null ||
        (cursor.epoch === installed?.epoch && cursor.authority?.nodeID === installed?.nodeID),
    ).toBe(true)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'a strand save that lands then rejects still closes member publication (%s)',
  async (variant) => {
    const f = await setup(variant)
    const member = f.peer.protocol('activation')
    const save = f.outbox.putCommitCursor.bind(f.outbox)
    f.outbox.putCommitCursor = async (cursor) => {
      await save(cursor)
      if (cursor?.stranded) throw new Error('strand save landed then rejected')
    }
    f.strand()
    await expect(f.peer.reconcileAdoptions()).rejects.toThrow('strand save landed then rejected')
    expect((await f.outbox.getCommitCursor())?.stranded).toBe(true)
    await expect(member.dispatch('message', { data: {} })).rejects.toBeInstanceOf(
      HubActivationError,
    )
    f.outbox.putCommitCursor = save
    const restarted = await f.restart()
    await expect(restarted.reconcileAdoptions()).resolves.toMatchObject({ state: 'stranded' })
  },
)

test.each(['ordinary', 'registry'] as const)(
  'accepted replay switches parent coverage after durable adoption rejected (%s)',
  async (variant) => {
    const f = await setup(variant)
    const invite =
      (rejectAdoption: boolean) =>
      async ({ group }: { group: import('@kumiai/mls').GroupHandle }) => {
        const joining = randomIdentity()
        const bundle = await createKeyPackageBundle({ identity: joining, now: Date.now })
        return {
          invite: (
            await createInvite({
              group,
              identity: f.identity,
              recipientDID: joining.id,
              permission: 'member',
            })
          ).invite,
          keyPackage: bundle.publicPackage,
          options: {
            serializeJournal: ({
              result,
            }: {
              result: import('@kumiai/mls-rpc').InviteCommitResult
            }) => encodeJournal(result.newGroup),
            adopt: async ({ result }: { result: import('@kumiai/mls-rpc').InviteCommitResult }) => {
              await guardedReplace({ access: f.access, next: result.newGroup })
              if (rejectAdoption) throw new Error('durable adoption landed but rejected')
            },
          },
        }
      }
    await f.peer.commit({
      build: buildInviteCommit({ access: f.access, now: Date.now, prepare: invite(false) }),
    })
    const parent = (await f.stores.stores.anchorStore.load())?.proved
    if (parent == null) throw new Error('Missing parent proof')
    await f.outbox.putCommitCursor({
      source: f.source.logSource,
      position: null,
      epoch: parent.epoch,
      authority: { audience: parent.audience, chainID: parent.chainID, nodeID: parent.nodeID },
    })
    const parentCursor = await f.outbox.getCommitCursor()
    expect(parentCursor?.stranded).not.toBe(true)
    await expect(
      f.peer.commit({
        build: buildInviteCommit({ access: f.access, now: Date.now, prepare: invite(true) }),
      }),
    ).rejects.toThrow('durable adoption landed but rejected')
    expect(f.journal.slot()?.acceptedAs).toBeDefined()
    expect(await f.access.read((handle) => handle.epoch)).toBe(2n)
    const restarted = await f.restart()
    await restarted.replay()
    const installed = (await f.stores.stores.anchorStore.load())?.proved
    const cursor = await f.outbox.getCommitCursor()
    expect(cursor).toMatchObject({
      epoch: installed?.epoch,
      authority: { nodeID: installed?.nodeID },
    })
    expect(cursor?.stranded).not.toBe(true)
  },
)
