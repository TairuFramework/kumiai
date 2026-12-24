import { isDeepStrictEqual } from 'node:util'
import { normalizeDID } from '@kokuin/token'
import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { HubErrors } from '@kumiai/hub-protocol'
import type { HubPublishTransition } from '@kumiai/hub-tunnel'
import type { GroupHandle, SerializedGroupState } from '@kumiai/mls'
import {
  commitHubHandover,
  commitLedgerEntries,
  createInvite,
  createKeyPackageBundle,
  ROLE_ENTRY_TYPE,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import type { InviteCommitResult } from '@kumiai/mls-rpc'
import {
  buildInviteCommit,
  buildLedgerCommit,
  buildRemoveCommit,
  createGroupCrypto,
  createGroupMLS,
  createHubAnchoredGroup,
  createLedgerEntrySlot,
  createRegistryGroupCrypto,
  createRegistryHandleAccess,
  GroupHandleRegistry,
  guardedReplace,
  simpleHandleAccess,
  withRotationSigner,
} from '@kumiai/mls-rpc'
import { createMemoryGroupStateWorld } from '@kumiai/mls-rpc-testing'
import type { ControllerSignRequest, GroupCrypto } from '@kumiai/rpc'
import {
  type AdoptionRecord,
  type AnchorStore,
  type AppOutbox,
  type CommitCursor,
  commitTopic,
  createGroupPeer,
  decodeOwedIntent,
  encodeOwedIntent,
  HubActivationError,
  inboxTopic,
  protocolTopic,
  RecoveryRequiredError,
  rendezvousTopic,
} from '@kumiai/rpc'
import { createMemoryPeerStoresFixture, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { fromB64U, toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  decodeJournal,
  encodeJournal,
} from './app-lane-e2e.js'
import { createActivationHost } from './fixtures/activation-host.js'
import type { ActivationHooks } from './fixtures/activation-peer.js'
import {
  activationDeviceIdentities,
  activationScenario,
  hostileAncestorAdoption,
  withholdCommitTraffic,
} from './fixtures/activation-peer.js'
import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'
import { drainUntil } from './fixtures/drain.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

type CryptoVariant = 'ordinary' | 'registry'

async function setup(variant: CryptoVariant) {
  const identity = await deviceIdentity()
  const stores = createMemoryPeerStoresFixture()
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(33))
  let durable: SerializedGroupState | undefined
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
  const entrySlot = createLedgerEntrySlot()
  const openAccess = async (seed = false) => {
    if (variant === 'registry') {
      if (seed)
        await registry.seed({ groupID: group.groupID, handle: group, scope: world.scopes.base })
      return createRegistryHandleAccess({
        registry,
        entrySlot,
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
    mls: createGroupMLS({ access, identity, entrySlot }),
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
    restart: async (reuseAdapter = false) => {
      await activePeer.dispose()
      await activePeer.drained()
      if (!reuseAdapter) {
        await connection.adapter.dispose()
        connection = wire.connect(identity)
      }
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
        mls: createGroupMLS({ access, identity, entrySlot }),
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
    const joining = await deviceIdentity()
    const bundle = await createKeyPackageBundle({ identity: joining, now: Date.now })
    await f.peer.commit({
      build: buildInviteCommit({
        identity: f.identity,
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
      async ({ group }: { group: GroupHandle }) => {
        const joining = await deviceIdentity()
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
            serializeJournal: ({ result }: { result: InviteCommitResult }) =>
              encodeJournal(result.newGroup),
            adopt: async ({ result }: { result: InviteCommitResult }) => {
              await guardedReplace({ access: f.access, next: result.newGroup })
              if (rejectAdoption) throw new Error('durable adoption landed but rejected')
            },
          },
        }
      }
    await f.peer.commit({
      build: buildInviteCommit({
        identity: f.identity,
        access: f.access,
        now: Date.now,
        prepare: invite(false),
      }),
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
        build: buildInviteCommit({
          identity: f.identity,
          access: f.access,
          now: Date.now,
          prepare: invite(true),
        }),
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

test.each(['ordinary', 'registry'] as const)(
  'two member removal retains controller duty before journal (%s)',
  async (variant) => {
    for (const authority of ['local', 'external', 'handover'] as const) {
      const requests: Array<ControllerSignRequest> = []
      const approved = new Set<string>()
      const independentCopies: Array<SerializedGroupState> = []
      const successor = hubKeyPairFromSeed(new Uint8Array(32).fill(79))
      const order: Array<string> = []
      let controller: ReturnType<typeof hubKeyPairFromSeed> | undefined
      const f = await activationScenario({
        variant,
        cleanup,
        creatorHooks: {
          params: (params) => {
            const duties = params.adoptionObligations
            const journal = params.journal
            if (duties == null || journal == null) throw new Error('Missing durable commit ports')
            return {
              ...params,
              adoptionObligations: {
                ...duties,
                put: async (record) => {
                  order.push('obligation.put')
                  await duties.put(record)
                },
              },
              journal: {
                ...journal,
                put: async (entry) => {
                  order.push('journal.put')
                  await journal.put(entry)
                },
              },
              controllerSigner: {
                controllerKey: async () => {
                  if (controller == null) throw new Error('Missing host controller')
                  return { alg: 'Ed25519', bytes: controller.publicKey }
                },
                signController: async (request) => {
                  requests.push(request)
                  if (authority === 'external') return null
                  if (controller == null) throw new Error('Missing host controller')
                  return {
                    alg: 'Ed25519',
                    bytes: signHubStatement({
                      statement: decodeHubStatement(request.statement),
                      secretKey: controller.secretKey,
                    }).signature,
                  }
                },
              },
            }
          },
        },
      })
      controller = f.controller
      await f.creator.peer.resync()
      const bob = await f.invite({ member: f.creator })
      await bob.peer.resync()
      await bob.close()
      independentCopies.push(await f.creator.snapshot())
      const parent = await f.creator.crypto.hubEpochKey()
      const anchor = await f.creator.crypto.hubAnchor()
      if (anchor == null) throw new Error('Missing anchor')
      const chainID = deriveChainID(anchor.genesisKey)
      const parentNode = toB64U(deriveNodeID({ chainID, publicKey: parent.publicKey }))
      const settleParent = async (parentNode: string) => {
        await expect
          .poll(async () => {
            await f.creator.peer.reconcileAdoptions()
            if (authority === 'external') {
              const chain = f.creator.connection.adapter.chain
              if (chain == null) throw new Error('Missing external controller chain')
              for (const request of requests) {
                const encoded = toB64U(request.statement)
                if (approved.has(encoded)) continue
                const statement = decodeHubStatement(request.statement)
                if (statement.kind !== 'controllerAdoption')
                  throw new Error('Unexpected external request')
                const current = await chain.info({ chainID: toB64U(chainID) })
                if (statement.seq !== current.controllerSeq + 1) continue
                let independentlyVerified = false
                for (const serialized of independentCopies) {
                  const group = await restoreGroupState({ serialized })
                  const crypto = createGroupCrypto({
                    access: simpleHandleAccess({ handle: () => group, adopt: async () => {} }),
                  })
                  const child = deriveNodeID({
                    chainID,
                    publicKey: (await crypto.hubEpochKey()).publicKey,
                  })
                  if (toB64U(child) === toB64U(statement.child)) independentlyVerified = true
                }
                expect(independentlyVerified).toBe(true)
                await chain.control({
                  statement: encodeSignedHubStatement(
                    signHubStatement({ statement, secretKey: f.controller.secretKey }),
                  ),
                })
                approved.add(encoded)
              }
            }
            const info = await f.creator.connection.adapter.chain?.info({
              chainID: toB64U(chainID),
              nodes: [parentNode],
            })
            return info?.nodes?.[0]?.state
          })
          .toBe('superseded')
      }
      if (f.genesis == null) throw new Error('Missing registered genesis')
      const genesis = decodeHubStatement(decodeSignedHubStatement(f.genesis).statement)
      if (genesis.kind !== 'genesis') throw new Error('Missing genesis statement')
      await settleParent(toB64U(deriveNodeID({ chainID, publicKey: genesis.rootKey })))
      await expect
        .poll(async () => {
          await f.creator.peer.reconcileAdoptions()
          return (await f.creator.obligations.list()).length
        })
        .toBe(0)
      order.length = 0
      await f.creator.peer.commit({
        build: buildRemoveCommit({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
          prepare: async () => ({
            ...(authority === 'handover'
              ? {
                  hubHandover: signHubStatement({
                    secretKey: f.controller.secretKey,
                    statement: {
                      kind: 'controllerHandover',
                      chainID,
                      epoch: parent.epoch,
                      index: 1,
                      controllerKey: successor.publicKey,
                    },
                  }),
                }
              : {}),
            ledgerEntries: [],
            options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
          }),
        }),
      })
      independentCopies.push(await f.creator.snapshot())
      const dutyPutIndex = order.indexOf('obligation.put')
      const journalPutIndex = order.indexOf('journal.put')
      expect(dutyPutIndex).toBeGreaterThanOrEqual(0)
      expect(journalPutIndex).toBeGreaterThanOrEqual(0)
      expect(dutyPutIndex).toBeLessThan(journalPutIndex)
      await settleParent(parentNode)
      const info = await f.creator.connection.adapter.chain?.info({
        chainID: toB64U(chainID),
        nodes: [parentNode],
      })
      const parentStatus = info?.nodes?.[0]
      if (parentStatus == null) throw new Error('Missing parent status')
      expect(parentStatus.state).toBe('superseded')
      if (authority === 'external') expect(approved.size).toBeGreaterThan(0)
      if (authority === 'handover') {
        const adoption = requests.find((request) => {
          const statement = decodeHubStatement(request.statement)
          return statement.kind === 'controllerAdoption' && toB64U(statement.parent) === parentNode
        })
        expect(adoption?.controllerKey).toEqual({ alg: 'Ed25519', bytes: f.controller.publicKey })
      }
    }
  },
  60000,
)

test.each(['ordinary', 'registry'] as const)(
  'welcome proves admitted child before any member read (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { beforeJoin: true } })
    await expect.poll(async () => (await f.creator.outbox.list()).length).toBe(0)
    const secret = await createGroupMLS({
      access: f.creator.access,
      identity: f.creator.identity,
      entrySlot: createLedgerEntrySlot(),
    }).exportRecoverySecret()
    const anchor = await f.creator.crypto.hubAnchor()
    if (anchor == null) throw new Error('Missing anchor')
    const chainBytes = deriveChainID(anchor.genesisKey)
    const rendezvousTag = rendezvousTopic(secret)
    const boundRendezvous = deriveBoundTopicID({ chainID: chainBytes, tag: rendezvousTag })
    const order: Array<string> = []
    const memberTopics: Array<string> = []
    let registrations = 0
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing chain capability')
          return {
            ...hub,
            chain: {
              ...chain,
              register: async (request) => {
                registrations++
                return chain.register(request)
              },
              bind: async (request) => {
                if (request.tags.some((tag) => tag !== rendezvousTag)) order.push('bind')
                return chain.bind(request)
              },
            },
            subscribe: async (request) => {
              if (request.topicID !== boundRendezvous) order.push('subscribe')
              memberTopics.push(request.topicID)
              return hub.subscribe(request)
            },
            fetchTopic: async (request) => {
              if (request.topicID !== boundRendezvous) order.push('fetch')
              memberTopics.push(request.topicID)
              return hub.fetchTopic(request)
            },
            receive: (request) => {
              const subscription = hub.receive(request)
              return {
                ...subscription,
                [Symbol.asyncIterator]() {
                  const iterator = subscription[Symbol.asyncIterator]()
                  return {
                    next: async () => {
                      const result = await iterator.next()
                      if (!result.done && result.value.topicID !== boundRendezvous)
                        order.push('delivery')
                      return result
                    },
                    return: iterator.return?.bind(iterator),
                  }
                },
              }
            },
          }
        },
        params: (params) => {
          const store = params.anchorStore
          if (store == null) throw new Error('Missing anchor store')
          expect(params.registrationStore).toBeUndefined()
          return {
            ...params,
            anchorStore: {
              load: () => store.load(),
              save: async (slot) => {
                await store.save(slot)
                if (slot.proved != null) order.push('proof.save')
              },
            },
          }
        },
      },
    })
    await bob.peer.resync()
    const savedProof = (await bob.stores.stores.anchorStore.load())?.proved
    if (savedProof == null) throw new Error('Missing Welcome proof')
    const key = await bob.crypto.hubEpochKey()
    const admittedChild = toB64U(
      deriveNodeID({ chainID: fromB64U(savedProof.chainID), publicKey: key.publicKey }),
    )
    const proofSaveIndex = order.indexOf('proof.save')
    const firstMemberReadIndex = order.findIndex((phase) =>
      ['bind', 'subscribe', 'fetch', 'delivery'].includes(phase),
    )
    expect(proofSaveIndex).toBeGreaterThanOrEqual(0)
    expect(firstMemberReadIndex).toBeGreaterThanOrEqual(0)
    expect(savedProof.nodeID).toBe(admittedChild)
    expect(proofSaveIndex).toBeLessThan(firstMemberReadIndex)
    const preJoinPlaintexts = bob.plaintexts.filter((data) =>
      isDeepStrictEqual(data, { beforeJoin: true }),
    )
    expect(preJoinPlaintexts).toEqual([])
    expect(registrations).toBe(0)
    expect((await bob.outbox.getCommitCursor())?.stranded).not.toBe(true)
    order.length = 0
    await bob.restart()
    expect(order.indexOf('proof.save')).toBeLessThan(
      order.findIndex((phase) => ['bind', 'subscribe', 'fetch', 'delivery'].includes(phase)),
    )
    expect(memberTopics.length).toBeGreaterThan(0)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'pending duties resume before and after journal clearance (%s)',
  async (variant) => {
    for (const landed of [false, true]) {
      let controller: ReturnType<typeof hubKeyPairFromSeed> | undefined
      let fault = false
      let hold = false
      let signerEntered = false
      const release = Promise.withResolvers<void>()
      const settledDuties: Array<string> = []
      const f = await activationScenario({
        variant,
        cleanup,
        creatorHooks: {
          params: (params) => {
            const journal = params.journal
            const duties = params.adoptionObligations
            if (journal == null || duties == null) throw new Error('Missing commit stores')
            return {
              ...params,
              journal: {
                ...journal,
                clear: async (publishID) => {
                  if (!fault || landed) await journal.clear(publishID)
                  if (fault) throw new Error('interrupted journal clearance')
                },
              },
              adoptionObligations: {
                ...duties,
                clear: async (publishID) => {
                  await duties.clear(publishID)
                  settledDuties.push(publishID)
                },
              },
              controllerSigner: {
                controllerKey: async () => {
                  if (controller == null) throw new Error('Missing controller')
                  return { alg: 'Ed25519', bytes: controller.publicKey }
                },
                signController: async (request) => {
                  if (fault) return null
                  if (hold) {
                    signerEntered = true
                    await release.promise
                  }
                  if (controller == null) throw new Error('Missing controller')
                  return {
                    alg: 'Ed25519',
                    bytes: signHubStatement({
                      statement: decodeHubStatement(request.statement),
                      secretKey: controller.secretKey,
                    }).signature,
                  }
                },
              },
            }
          },
        },
      })
      controller = f.controller
      try {
        await f.creator.peer.resync()
        const bob = await f.invite({ member: f.creator })
        await bob.peer.resync()
        await bob.close()
        await expect
          .poll(async () => {
            await f.creator.peer.reconcileAdoptions()
            return (await f.creator.obligations.list()).length
          })
          .toBe(0)
        settledDuties.length = 0
        fault = true
        await expect(
          f.creator.peer.commit({
            build: buildRemoveCommit({
              identity: f.creator.identity,
              access: f.creator.access,
              memberDID: bob.identity.id,
              prepare: async () => ({
                ledgerEntries: [],
                options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
              }),
            }),
          }),
        ).rejects.toThrow('interrupted journal clearance')
        expect(await f.creator.obligations.list()).toHaveLength(1)
        expect(f.creator.journal.slot() == null).toBe(landed)
        fault = false
        hold = true
        await f.creator.restart()
        await expect.poll(() => signerEntered).toBe(true)
        let foregroundSettledWhileSignerHeld = false
        await f.creator.peer.reconcileAdoptions()
        foregroundSettledWhileSignerHeld = true
        expect(foregroundSettledWhileSignerHeld).toBe(true)
        let foregroundBuildEntered = false
        await expect(
          f.creator.peer.commit({
            build: async () => {
              foregroundBuildEntered = true
              throw new Error('foreground build reached while signer held')
            },
          }),
        ).rejects.toThrow('foreground build reached while signer held')
        expect(foregroundBuildEntered).toBe(true)
        expect(settledDuties).toEqual([])
        release.resolve()
        await expect
          .poll(async () => {
            await f.creator.peer.reconcileAdoptions()
            return (await f.creator.obligations.list()).length
          })
          .toBe(0)
        expect(settledDuties).toHaveLength(1)
      } finally {
        release.resolve()
      }
    }
  },
)

test.each(['ordinary', 'registry'] as const)(
  'dead installed branch blocks without duties or journal (%s)',
  async (variant) => {
    const f = await hostileAncestorAdoption({ variant, cleanup })
    expect(await f.creator.obligations.list()).toEqual([])
    const external = f.creator.connection.adapter.chain
    if (external == null) throw new Error('Missing chain')
    await f.adopt()
    await f.creator.peer.reconcileAdoptions()
    const obligations = await f.creator.obligations.list()
    const journal = await f.creator.journal.get()
    expect(obligations).toEqual([])
    expect(journal).toBeNull()
    await f.creator.peer.resync()
    let acceptedMemberSends = 0
    await f.creator.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: {} })
      .then(
        () => {
          acceptedMemberSends++
        },
        () => {},
      )
    expect(acceptedMemberSends).toBe(0)
    expect(f.creator.notices.some((notice) => notice.kind === 'superseded')).toBe(true)
    expect((await f.creator.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
      f.installed.nodeID,
    )
    const anchor = await f.creator.crypto.hubAnchor()
    if (anchor == null) throw new Error('Missing dead historical anchor')
    const secret = await createGroupMLS({
      access: f.creator.access,
      identity: f.creator.identity,
      entrySlot: createLedgerEntrySlot(),
    }).exportRecoverySecret()
    const topicID = deriveBoundTopicID({
      chainID: fromB64U(f.installed.chainID),
      tag: commitTopic(secret),
    })
    const history = await f.creator.connection.adapter.fetchTopic({
      subscriberDID: f.creator.identity.id,
      topicID,
      node: f.installed.nodeID,
      requireBound: f.installed.chainID,
      bound: true,
      proof: async () =>
        toB64(
          encodeSignedHubStatement(
            (
              await f.creator.crypto.signHubProof({
                audience: f.installed.audience,
                requesterDID: f.creator.identity.id,
                chainID: fromB64U(f.installed.chainID),
                issuedAt: Math.floor(Date.now() / 1000),
              })
            ).signed,
          ),
        ),
    })
    expect(history.gap).not.toBe(true)
    expect((await f.creator.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
      f.installed.nodeID,
    )
  },
)

test.each(['ordinary', 'registry'] as const)(
  'replay after witness adoption retains original transcript and position (%s)',
  async (variant) => {
    const accepted: Array<{
      transition: HubPublishTransition
      sequenceID: string
      expectedHead: string | null | undefined
    }> = []
    const order: Array<string> = []
    let markFault = false
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: {
        hub: (hub) => ({
          ...hub,
          chain: hub.chain,
          events: hub.events,
          connectionGate: hub.connectionGate,
          publish: async (request) => {
            const result = await hub.publish(request)
            if (request.transition != null)
              accepted.push({
                transition: structuredClone(request.transition),
                sequenceID: result.sequenceID,
                expectedHead: request.expectedHead,
              })
            return result
          },
        }),
        params: (params) => {
          const store = params.anchorStore
          const journal = params.journal
          if (store == null || journal == null) throw new Error('Missing replay stores')
          return {
            ...params,
            anchorStore: {
              load: () => store.load(),
              save: async (slot) => {
                await store.save(slot)
                if (slot.proved != null) order.push('proof.save')
              },
            },
            journal: {
              ...journal,
              markAccepted: async (request) => {
                if (markFault) throw new Error('accepted acknowledgement lost')
                await journal.markAccepted(request)
              },
              clear: async (publishID) => {
                order.push('journal.clear')
                await journal.clear(publishID)
              },
            },
          }
        },
      },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    const carol = await f.invite({ member: f.creator, permission: 'admin' })
    await carol.peer.resync()
    await bob.peer.resync()
    await bob.close()
    const parent = (await f.creator.stores.stores.anchorStore.load())?.proved
    if (parent == null) throw new Error('Missing removal parent')
    const chain = carol.connection.adapter.chain
    if (chain == null) throw new Error('Missing replay chain')
    const beforePublish = await chain.info({ chainID: parent.chainID, nodes: [parent.nodeID] })
    const expectedHead = beforePublish.nodes?.[0]?.head
    markFault = true
    await expect(
      f.creator.peer.commit({
        build: buildRemoveCommit({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
          prepare: async () => ({
            ledgerEntries: [],
            options: {
              serializeJournal: ({ result }) => encodeJournal(result.newGroup),
            },
          }),
        }),
      }),
    ).rejects.toThrow('accepted acknowledgement lost')
    const original = accepted.at(-1)
    if (original == null) throw new Error('Missing accepted removal')
    expect(f.creator.journal.slot()?.acceptedAs).toBeUndefined()
    await f.creator.peer.dispose()
    await f.creator.peer.drained()
    markFault = false
    await carol.peer.resync()
    await expect
      .poll(
        async () =>
          (
            await carol.connection.adapter.chain?.info({
              chainID: parent.chainID,
              nodes: [parent.nodeID],
            })
          )?.nodes?.[0]?.state,
      )
      .toBe('superseded')
    const descendant = await f.invite({ member: carol })
    await descendant.peer.resync()
    const rotation = decodeHubStatement(
      decodeSignedHubStatement(original.transition.rotation).statement,
    )
    if (rotation.kind !== 'rotation') throw new Error('Missing replay rotation')
    const topicID = rotation.commitTopic
    const union = await carol.connection.adapter.fetchTopic({
      subscriberDID: carol.identity.id,
      topicID,
      requireBound: parent.chainID,
    })
    const liveHead = await carol.connection.adapter.fetchTopic({
      subscriberDID: carol.identity.id,
      topicID,
      requireBound: parent.chainID,
      liveHead: true,
    })
    const explicitParent = await chain.info({ chainID: parent.chainID, nodes: [parent.nodeID] })
    expect(union.head).not.toBe(original.sequenceID)
    expect(liveHead.head).not.toBe(original.sequenceID)
    expect(liveHead.head).not.toBe(expectedHead)
    expect(union.head).not.toBe(expectedHead)
    expect(liveHead.messages).toEqual([])
    expect(explicitParent.nodes?.[0]?.head).toBe(original.sequenceID)
    expect(original.expectedHead).toBe(expectedHead)
    expect(rotation.expectedHead).toBe(expectedHead)
    order.length = 0
    await f.creator.restart()
    await f.creator.peer.replay()
    const replay = accepted.at(-1)
    if (replay == null) throw new Error('Missing accepted replay')
    expect(accepted.length).toBeGreaterThan(3)
    expect(replay.transition).toEqual(original.transition)
    expect(replay.sequenceID).toBe(original.sequenceID)
    expect(replay.expectedHead).toBe(expectedHead)
    const proofSaveIndex = order.indexOf('proof.save')
    const journalClearIndex = order.indexOf('journal.clear')
    expect(proofSaveIndex).toBeGreaterThanOrEqual(0)
    expect(journalClearIndex).toBeGreaterThanOrEqual(0)
    expect(proofSaveIndex).toBeLessThan(journalClearIndex)
    expect(f.creator.journal.slot()).toBeNull()
    expect(
      (await f.creator.obligations.list()).every((record) => record.parentNodeID !== parent.nodeID),
    ).toBe(true)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'removal closes publication on all four bound lanes (%s)',
  async (variant) => {
    const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(63))
    const creatorTopics = new Set<string>()
    const replyEntered = Promise.withResolvers<void>()
    const replyRelease = Promise.withResolvers<void>()
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: {
        hub: (hub) => ({
          ...hub,
          chain: hub.chain,
          events: hub.events,
          subscribe: async (request) => {
            creatorTopics.add(request.topicID)
            return hub.subscribe(request)
          },
        }),
        params: (params) => ({
          ...params,
          controllerSigner: {
            controllerKey: async () => ({ alg: 'Ed25519', bytes: controller.publicKey }),
            signController: async (request) => ({
              alg: 'Ed25519',
              bytes: signHubStatement({
                statement: decodeHubStatement(request.statement),
                secretKey: controller.secretKey,
              }).signature,
            }),
          },
        }),
      },
    })
    await f.creator.peer.resync()
    const previous = await f.creator.stores.stores.anchorStore.load()
    if (previous == null) throw new Error('Missing initial anchor')
    const subscriptions = new Set<string>()
    let removed = false
    let attemptsAfterRemoval = 0
    let hubAttemptsAfterRemoval = 0
    const attemptRemovedSend = <TResult>(send: () => Promise<TResult>): Promise<TResult> => {
      attemptsAfterRemoval++
      return send()
    }
    let removedMemberAcceptedSends = 0
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        params: (params) => ({
          ...params,
          handlers: {
            chat: {
              ...params.handlers.chat,
              'chat/double': async () => {
                replyEntered.resolve()
                await replyRelease.promise
                return { heldReply: true }
              },
            },
          },
        }),
        hub: (hub) => {
          const withheld = withholdCommitTraffic(hub)
          return {
            ...withheld,
            subscribe: async (request) => {
              subscriptions.add(request.topicID)
              return withheld.subscribe(request)
            },
            publish: async (request) => {
              if (removed) hubAttemptsAfterRemoval++
              const result = await withheld.publish(request)
              if (removed) removedMemberAcceptedSends++
              return result
            },
          }
        },
      },
    })
    cleanup.push(async () => {
      replyRelease.resolve()
    })
    await bob.peer.resync()
    const slot = await bob.stores.stores.anchorStore.load()
    const anchor = await bob.crypto.hubAnchor()
    if (slot?.proved == null || anchor == null) throw new Error('Missing member anchor/proof')
    const chainID = deriveChainID(anchor.genesisKey)
    const recoverySecret = await createGroupMLS({
      access: bob.access,
      identity: bob.identity,
      entrySlot: createLedgerEntrySlot(),
    }).exportRecoverySecret()
    const boundCommit = deriveBoundTopicID({ chainID, tag: commitTopic(recoverySecret) })
    const boundRendezvous = deriveBoundTopicID({ chainID, tag: rendezvousTopic(recoverySecret) })
    const boundProtocol = deriveBoundTopicID({
      chainID,
      tag: protocolTopic({ ...slot.anchor, protocol: 'chat' }),
    })
    const boundInbox = deriveBoundTopicID({
      chainID,
      tag: inboxTopic({ ...slot.anchor, memberDID: bob.identity.id }),
    })
    const expected = [boundCommit, boundRendezvous, boundProtocol, boundInbox]
    const usedTopics = [...subscriptions].sort(
      (left, right) => expected.indexOf(left) - expected.indexOf(right),
    )
    expect(usedTopics).toEqual([boundCommit, boundRendezvous, boundProtocol, boundInbox])
    expect(
      creatorTopics.has(
        deriveBoundTopicID({
          chainID,
          tag: protocolTopic({ ...previous.anchor, protocol: 'chat' }),
        }),
      ),
    ).toBe(true)
    const cached = bob.peer.protocol('chat')
    const directed = await cached.to(f.creator.identity.id)
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { historical: true } })
    await expect.poll(async () => (await f.creator.outbox.list()).length).toBe(0)
    const requestClient = await f.creator.peer.protocol('chat').to(bob.identity.id)
    const heldRequest = requestClient.request('chat/double', { param: {} })
    void heldRequest.catch(() => {})
    await replyEntered.promise
    await f.creator.peer.commit({
      build: buildRemoveCommit({
        identity: f.creator.identity,
        access: f.creator.access,
        memberDID: bob.identity.id,
        prepare: async () => ({
          ledgerEntries: [],
          options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
        }),
      }),
    })
    await expect.poll(async () => (await f.creator.obligations.list()).length).toBe(0)
    removed = true
    replyRelease.resolve()
    await expect(
      attemptRemovedSend(() =>
        bob.peer.commit({
          build: buildLedgerCommit({
            identity: bob.identity,
            access: bob.access,
            tokens: [],
            options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
          }),
        }),
      ),
    ).rejects.toBeInstanceOf(Error)
    await expect(
      attemptRemovedSend(() => cached.dispatch('chat/changed', { data: {} })),
    ).rejects.toBeInstanceOf(Error)
    await expect(
      attemptRemovedSend(() => directed.request('chat/double', { param: {} })),
    ).rejects.toBeInstanceOf(Error)
    await cached.dispatch('chat/posted', { data: { queuedAfterRemoval: true } })
    await expect.poll(() => attemptsAfterRemoval).toBeGreaterThanOrEqual(3)
    expect(hubAttemptsAfterRemoval).toBeGreaterThan(0)
    expect(removedMemberAcceptedSends).toBe(0)
    const proof = async () =>
      toB64(
        encodeSignedHubStatement(
          (
            await bob.crypto.signHubProof({
              audience: f.wire.identity.id,
              requesterDID: bob.identity.id,
              chainID,
              issuedAt: Math.floor(Date.now() / 1000),
            })
          ).signed,
        ),
      )
    const history = await bob.connection.adapter.fetchTopic({
      subscriberDID: bob.identity.id,
      topicID: boundProtocol,
      node: slot.proved.nodeID,
      requireBound: slot.proved.chainID,
      bound: true,
      proof,
    })
    expect(history.messages.length).toBeGreaterThan(0)
    const current = await f.creator.stores.stores.anchorStore.load()
    if (current?.proved == null) throw new Error('Missing installed child')
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { childOnly: true } })
    await expect.poll(async () => (await f.creator.outbox.list()).length).toBe(0)
    const childProtocol = deriveBoundTopicID({
      chainID,
      tag: protocolTopic({ ...current.anchor, protocol: 'chat' }),
    })
    await bob.connection.adapter.subscribe({
      subscriberDID: bob.identity.id,
      topicID: childProtocol,
      requireBound: slot.proved.chainID,
      proof,
    })
    await expect(
      bob.connection.adapter.fetchTopic({
        subscriberDID: bob.identity.id,
        topicID: childProtocol,
        node: current.proved.nodeID,
        requireBound: slot.proved.chainID,
        bound: true,
        proof,
      }),
    ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'PROOF_REQUIRED' } })
    expect(removedMemberAcceptedSends).toBe(0)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'delegated recovery restarts through confirmation before proof (%s)',
  async (variant) => {
    for (const rendezvousOnly of [false, true]) {
      const order: Array<string> = []
      const recoveryEvents: Array<unknown> = []
      const attempts: Array<{
        publishID: string | undefined
        transition: HubPublishTransition
        sequenceID: string
      }> = []
      let crash = true
      let owedToken: string | undefined
      let commitTopicID = ''
      let adoptedChild: string | undefined
      let measuringRecovery = false
      const clearedCursors: Array<CommitCursor | null> = []
      let clearedOrder: Array<string> = []
      const f = await activationScenario({ variant, cleanup })
      await f.creator.peer.resync()
      const bob = await f.invite({
        member: f.creator,
        hooks: {
          hub: (hub) => {
            const chain = hub.chain
            if (chain == null) throw new Error('Missing chain capability')
            return {
              ...hub,
              chain: {
                ...chain,
                prove: async (request) => {
                  if (measuringRecovery) order.push('prove')
                  return chain.prove(request)
                },
              },
              events: hub.events,
              publish: async (request) => {
                const result = await hub.publish(request)
                if (request.transition?.delegation != null)
                  attempts.push({
                    publishID: request.publishID,
                    transition: structuredClone(request.transition),
                    sequenceID: result.sequenceID,
                  })
                return result
              },
              subscribe: async (request) => {
                const measured = measuringRecovery && adoptedChild != null
                const commit = request.topicID === commitTopicID
                if (measured && request.retention == null)
                  order.push(commit ? 'prepare.commit' : 'prepare.other')
                if (measured && commit && request.retention != null) order.push('control.listen')
                await hub.subscribe(request)
                if (measured && commit && request.retention == null) order.push('prepared.commit')
              },
            }
          },
          mls: (mls) => ({
            ...mls,
            applyRecovery: async (request) => {
              const candidate = await mls.applyRecovery(request)
              if (candidate == null || 'renewalRequired' in candidate) return candidate
              return {
                ...candidate,
                judgeVerdict: async (opened) => {
                  const judgment = await candidate.judgeVerdict(opened)
                  if (judgment === 'authoritative' && opened.verdict.verdict === 'confirmed')
                    order.push('confirm')
                  return judgment
                },
                onAccepted: async () => {
                  await candidate.onAccepted()
                  adoptedChild = toB64U(candidate.delegated?.child ?? new Uint8Array())
                  order.push('durable.adopt')
                },
              }
            },
          }),
          params: (params) => {
            const store = params.anchorStore
            const journal = params.recoveryJournal
            if (store == null) throw new Error('Missing recovery anchor store')
            return {
              ...params,
              onRecovery: (event) => {
                recoveryEvents.push(event)
              },
              anchorStore: {
                load: () => store.load(),
                save: async (slot) => {
                  await store.save(slot)
                  if (slot.proved?.nodeID === adoptedChild) order.push('proof.save')
                },
              },
              recoveryJournal: {
                ...journal,
                markPublished: async (request) => {
                  if (crash) throw new Error('recovery publication reply lost')
                  await journal.markPublished(request)
                },
                markAbandoned: async (request) => {
                  await journal.markAbandoned(request)
                  order.push('abandon')
                },
                clear: async (publishID) => {
                  if (measuringRecovery) {
                    order.push('clear')
                    clearedCursors.push(await params.appOutbox.getCommitCursor())
                    clearedOrder = [...order]
                  }
                  await journal.clear(publishID)
                },
              },
            }
          },
        },
      })
      await bob.peer.resync()
      {
        const token = await signLedgerEntry({
          identity: f.creator.identity,
          entry: {
            type: ROLE_ENTRY_TYPE,
            groupID: 'activation-scenario',
            subject: bob.identity.id,
            value: 'admin',
          },
        })
        owedToken = token
        if (rendezvousOnly) {
          const offline = await f.creator.access.read((group) =>
            commitLedgerEntries({
              identity: f.creator.identity,
              group,
              tokens: [token],
              yield: false,
            }),
          )
          await bob.installUnpublishedCommit({
            commit: offline.commitMessage,
            ledgerEntries: [token],
            carriedTokens: offline.carriedTokens,
          })
          await expect(bob.peer.resync()).rejects.toMatchObject({
            code: 'KM05',
            data: { reason: 'NODE_UNKNOWN' },
          })
        }
      }
      const parent = (await bob.stores.stores.anchorStore.load())?.proved
      if (parent == null) throw new Error('Missing recovery parent')
      const secret = await createGroupMLS({
        access: bob.access,
        identity: bob.identity,
        entrySlot: createLedgerEntrySlot(),
      }).exportRecoverySecret()
      commitTopicID = deriveBoundTopicID({
        chainID: fromB64U(parent.chainID),
        tag: commitTopic(secret),
      })
      await bob.peer.dispose()
      await bob.peer.drained()
      if (owedToken == null) throw new Error('Missing signed owed entry')
      await bob.recoveryJournal.putIntent(
        encodeOwedIntent({ inFlight: [owedToken], owed: [], awaitingBootstrap: null }),
      )
      const carol = await f.invite({ member: f.creator })
      await carol.peer.resync()
      const info = await f.creator.connection.adapter.chain?.info({
        chainID: parent.chainID,
        nodes: [parent.nodeID],
      })
      const outgoing = info?.nodes?.[0]?.head
      if (outgoing == null) throw new Error('Missing retained parent commit')
      await f.wire.store.trim({ topicID: commitTopicID, before: `${outgoing}~` })
      await bob.restart({ resync: false })
      await expect(bob.peer.recover()).rejects.toThrow('recovery publication reply lost')
      const original = attempts[0]
      const record = await bob.recoveryJournal.get()
      if (original == null || record == null) throw new Error('Missing accepted recovery attempt')
      expect(record.position).toBeNull()
      const rotation = decodeHubStatement(
        decodeSignedHubStatement(original.transition.rotation).statement,
      )
      if (rotation.kind !== 'rotation') throw new Error('Missing delegated rotation')
      const acceptedChild = toB64U(
        deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey }),
      )
      await expect
        .poll(async () => [
          (await f.creator.stores.stores.anchorStore.load())?.proved?.nodeID,
          (await carol.stores.stores.anchorStore.load())?.proved?.nodeID,
        ])
        .toEqual([acceptedChild, acceptedChild])
        .catch((cause) => {
          throw new Error(
            JSON.stringify({
              creatorEpoch: f.creator.crypto.epoch(),
              carolEpoch: carol.crypto.epoch(),
              errors: [...f.creator.errors, ...carol.errors].map(String),
            }),
            { cause },
          )
        })
      crash = false
      try {
        f.wire.advance()
        f.wire.advance()
        await bob.restart({ resync: false })
        await bob.peer.replay()
        expect(attempts[1]).toEqual(original)
        expect(order).toContain('abandon')
        const retainedIntent = await bob.recoveryJournal.getIntent()
        expect(retainedIntent).not.toBeNull()
        if (retainedIntent == null) throw new Error('Missing owed intent')
        expect([
          ...decodeOwedIntent(retainedIntent).owed,
          ...(decodeOwedIntent(retainedIntent).inFlight ?? []),
          ...(decodeOwedIntent(retainedIntent).awaitingBootstrap?.entries ?? []),
        ]).toContain(owedToken)
        order.length = 0
        adoptedChild = undefined
        measuringRecovery = true
        const recovered = await bob.peer.recover()
        await expect
          .poll(async () => {
            const saved = await bob.stores.stores.anchorStore.load()
            return saved?.proved?.nodeID !== parent.nodeID && saved?.proved?.nodeID === adoptedChild
          })
          .toBe(true)
          .catch(async (cause) => {
            throw new Error(
              JSON.stringify({
                recoveryEvents,
                order,
                errors: bob.errors.map(String),
                record: { abandoned: (await bob.recoveryJournal.get())?.abandoned },
                resolver: await bob.access.read((handle) => typeof handle.resolveLedgerEntries),
              }),
              { cause },
            )
          })
        await expect.poll(() => bob.recoveryJournal.get()).toBeNull()
        measuringRecovery = false
        const child = (await bob.stores.stores.anchorStore.load())?.proved
        if (child == null) throw new Error('Missing recovered proof')
        const clearedCursor = clearedCursors.at(-1)
        expect(clearedCursor).toEqual({
          source: f.source.logSource,
          position: null,
          epoch: child.epoch,
          authority: { audience: child.audience, chainID: child.chainID, nodeID: child.nodeID },
        })
        expect(clearedCursor?.authority?.nodeID).not.toBe(parent.nodeID)
        expect(await bob.outbox.getCommitCursor()).toEqual(clearedCursor)
        const confirmIndex = clearedOrder.lastIndexOf('confirm')
        const durableAdoptIndex = clearedOrder.lastIndexOf('durable.adopt')
        const proveIndex = clearedOrder.indexOf('prove', durableAdoptIndex)
        const proofSaveIndex = clearedOrder.indexOf('proof.save', durableAdoptIndex)
        const prepareIndex = clearedOrder.indexOf('prepare.commit', proofSaveIndex)
        const preparedIndex = clearedOrder.indexOf('prepared.commit', prepareIndex)
        const lifecycleIndex = clearedOrder.indexOf('prove', prepareIndex)
        const runtimeListenIndex = clearedOrder.indexOf('control.listen', prepareIndex)
        const buildIndex = clearedOrder.indexOf('prepare.other', runtimeListenIndex)
        const clearIndex = clearedOrder.indexOf('clear', buildIndex)
        for (const index of [
          confirmIndex,
          durableAdoptIndex,
          proveIndex,
          proofSaveIndex,
          prepareIndex,
          preparedIndex,
          lifecycleIndex,
          runtimeListenIndex,
          buildIndex,
          clearIndex,
        ])
          expect(index, JSON.stringify(clearedOrder)).toBeGreaterThanOrEqual(0)
        expect(confirmIndex).toBeLessThan(durableAdoptIndex)
        expect(durableAdoptIndex).toBeLessThan(proveIndex)
        expect(proveIndex).toBeLessThan(proofSaveIndex)
        expect(proofSaveIndex).toBeLessThan(prepareIndex)
        expect(preparedIndex).toBeLessThan(lifecycleIndex)
        expect(proofSaveIndex).toBeLessThan(runtimeListenIndex)
        expect(runtimeListenIndex).toBeLessThan(buildIndex)
        expect(buildIndex).toBeLessThan(clearIndex)
        await bob.peer.resync()
        const resumed = await bob.peer.replay()
        expect([...recovered.reenact, ...(resumed.reenact ?? [])]).toContain(owedToken)
        expect(await bob.recoveryJournal.get()).toBeNull()
        expect(
          decodeOwedIntent((await bob.recoveryJournal.getIntent()) ?? new Uint8Array()),
        ).toEqual({
          owed: [owedToken],
          awaitingBootstrap: null,
        })
        expect((await bob.stores.stores.anchorStore.load())?.proved?.epoch).toBe(bob.crypto.epoch())
      } finally {
        await bob.peer.dispose()
        await bob.peer.drained()
        vi.useRealTimers()
      }
    }
  },
  90000,
)

test.each(['ordinary', 'registry'] as const)(
  'recovery rearms refused commit coverage before runtime activation (%s)',
  async (variant) => {
    for (const rendezvousOnly of [false, true]) {
      const f = await activationScenario({ variant, cleanup })
      await f.creator.peer.resync()
      const secret = await createGroupMLS({
        access: f.creator.access,
        identity: f.creator.identity,
        entrySlot: createLedgerEntrySlot(),
      }).exportRecoverySecret()
      const root = (await f.creator.stores.stores.anchorStore.load())?.proved
      if (root == null) throw new Error('Missing registered root')
      const commitID = deriveBoundTopicID({
        chainID: fromB64U(root.chainID),
        tag: commitTopic(secret),
      })
      const rendezvousID = deriveBoundTopicID({
        chainID: fromB64U(root.chainID),
        tag: rendezvousTopic(secret),
      })
      const order: Array<string> = []
      const preparedCursors: Array<CommitCursor | null> = []
      const clearedCursors: Array<CommitCursor | null> = []
      let outbox: AppOutbox | undefined
      let anchorStore: AnchorStore | undefined
      let measuring = false
      const refused = Promise.withResolvers<void>()
      let clearedOrder: Array<string> = []
      const bob = await f.invite({
        member: f.creator,
        hooks: {
          hub: (hub) => {
            const chain = hub.chain
            if (chain == null) throw new Error('Missing recovery chain')
            return {
              ...hub,
              events: hub.events,
              chain: {
                ...chain,
                prove: async (request) => {
                  if (measuring) order.push('prove')
                  return chain.prove(request)
                },
              },
              subscribe: async (request) => {
                if (request.topicID === commitID && request.retention != null) {
                  if (!measuring)
                    throw HubErrors.create('AUTHORIZATION_DENIED', {
                      message: 'Explicitly refused retained commit subscription',
                    })
                  order.push('rearm')
                }
                const measured = measuring && request.retention == null
                const app =
                  measured && request.topicID !== commitID && request.topicID !== rendezvousID
                if (app) order.push('app')
                try {
                  await hub.subscribe(request)
                } catch (error) {
                  if (app) order.push('app.rejected')
                  throw error
                }
                if (measured && request.topicID === commitID) {
                  order.push('prepare')
                  if (preparedCursors.length === 0) {
                    const cursor = (await outbox?.getCommitCursor()) ?? null
                    preparedCursors.push(cursor)
                    const child = (await anchorStore?.load())?.proved
                    if (child == null)
                      throw new Error('Missing proved recovery child at preparation')
                    expect(cursor).toEqual({
                      source: f.source.logSource,
                      position: null,
                      epoch: child.epoch,
                      authority: {
                        audience: child.audience,
                        chainID: child.chainID,
                        nodeID: child.nodeID,
                      },
                    })
                  }
                }
              },
            }
          },
          mls: (mls) => ({
            ...mls,
            applyRecovery: async (request) => {
              const candidate = await mls.applyRecovery(request)
              if (candidate == null || 'renewalRequired' in candidate) return candidate
              return {
                ...candidate,
                onAccepted: async () => {
                  await candidate.onAccepted()
                  if (measuring) order.push('adopt')
                },
              }
            },
          }),
          params: (params) => {
            const journal = params.recoveryJournal
            const store = params.anchorStore
            if (store == null) throw new Error('Missing recovery proof store')
            outbox = params.appOutbox
            anchorStore = store
            return {
              ...params,
              onSubscribeFailed: () => refused.resolve(),
              anchorStore: {
                ...store,
                save: async (slot) => {
                  await store.save(slot)
                  if (measuring && order.includes('adopt') && slot.proved != null)
                    order.push('proof.save')
                },
              },
              recoveryJournal: {
                ...journal,
                clear: async (publishID) => {
                  if (measuring) {
                    order.push('clear')
                    clearedOrder = [...order]
                    clearedCursors.push(await params.appOutbox.getCommitCursor())
                  }
                  await journal.clear(publishID)
                },
              },
            }
          },
        },
      })
      await refused.promise
      await expect(bob.peer.resync()).rejects.toMatchObject({
        code: 'KM04',
        data: { reason: 'AUTHORIZATION_DENIED' },
      })
      const savedParent = (await bob.stores.stores.anchorStore.load())?.proved
      if (savedParent == null) throw new Error('Missing authenticated parent coverage')
      await bob.outbox.putCommitCursor({
        source: f.source.logSource,
        position: null,
        epoch: savedParent.epoch,
        authority: {
          audience: savedParent.audience,
          chainID: savedParent.chainID,
          nodeID: savedParent.nodeID,
        },
      })
      const parentCursor = await bob.outbox.getCommitCursor()
      if (rendezvousOnly) {
        const token = await signLedgerEntry({
          identity: f.creator.identity,
          entry: {
            type: ROLE_ENTRY_TYPE,
            groupID: 'activation-scenario',
            subject: bob.identity.id,
            value: 'admin',
          },
        })
        const offline = await f.creator.access.read((group) =>
          commitLedgerEntries({
            identity: f.creator.identity,
            group,
            tokens: [token],
            yield: false,
          }),
        )
        await bob.installUnpublishedCommit({
          commit: offline.commitMessage,
          ledgerEntries: [token],
          carriedTokens: offline.carriedTokens,
        })
        await expect(bob.peer.resync()).rejects.toMatchObject({
          code: 'KM05',
          data: { reason: 'NODE_UNKNOWN' },
        })
      }
      const parent = (await bob.stores.stores.anchorStore.load())?.proved
      if (parent == null) throw new Error('Missing installed recovery parent')
      const carol = await f.invite({ member: f.creator })
      await carol.peer.resync()
      const info = await f.creator.connection.adapter.chain?.info({
        chainID: parent.chainID,
        nodes: [parent.nodeID],
      })
      const head = info?.nodes?.[0]?.head
      if (head == null) throw new Error('Missing retained parent commit')
      await f.wire.store.trim({ topicID: commitID, before: `${head}~` })
      if (!rendezvousOnly)
        await expect(bob.peer.resync()).rejects.toMatchObject({
          code: 'KM04',
          data: { reason: 'AUTHORIZATION_DENIED' },
        })
      measuring = true
      try {
        expect(await bob.peer.recover()).toMatchObject({ advanced: true })
        const child = (await bob.stores.stores.anchorStore.load())?.proved
        if (child == null) throw new Error('Missing recovery child')
        const expected = {
          source: f.source.logSource,
          position: null,
          epoch: child.epoch,
          authority: { audience: child.audience, chainID: child.chainID, nodeID: child.nodeID },
        }
        expect(preparedCursors).toEqual([expected])
        expect(clearedCursors).toEqual([expected])
        expect(await bob.outbox.getCommitCursor()).toEqual(expected)
        expect(expected.authority.nodeID).not.toBe(parent.nodeID)
        expect(expected.authority.nodeID).not.toBe(parentCursor?.authority?.nodeID)
        const adoptIndex = clearedOrder.indexOf('adopt')
        const proveIndex = clearedOrder.indexOf('prove', adoptIndex)
        const proofSaveIndex = clearedOrder.indexOf('proof.save', proveIndex)
        const prepareIndex = clearedOrder.indexOf('prepare', proofSaveIndex)
        const rearmIndex = clearedOrder.indexOf('rearm', prepareIndex)
        const lifecycleIndex = clearedOrder.indexOf('prove', rearmIndex)
        const buildIndex = clearedOrder.lastIndexOf('app')
        const clearIndex = clearedOrder.indexOf('clear')
        for (const index of [
          adoptIndex,
          proveIndex,
          proofSaveIndex,
          prepareIndex,
          rearmIndex,
          lifecycleIndex,
          buildIndex,
          clearIndex,
        ])
          expect(index, JSON.stringify(clearedOrder)).toBeGreaterThanOrEqual(0)
        expect(adoptIndex).toBeLessThan(proveIndex)
        expect(proveIndex).toBeLessThan(proofSaveIndex)
        expect(proofSaveIndex).toBeLessThan(prepareIndex)
        expect(proofSaveIndex).toBeLessThan(rearmIndex)
        expect(prepareIndex).toBeLessThan(rearmIndex)
        expect(rearmIndex).toBeLessThan(lifecycleIndex)
        expect(lifecycleIndex).toBeLessThan(buildIndex)
        const requested = clearedOrder.filter((step) => step === 'app').length
        const rejected = clearedOrder.filter((step) => step === 'app.rejected').length
        expect(requested - rejected, JSON.stringify(clearedOrder)).toBe(7)
        expect(buildIndex).toBeLessThan(clearIndex)
        expect(await bob.recoveryJournal.get()).toBeNull()
      } finally {
        measuring = false
        await bob.close()
      }
    }
  },
)

test.each(['ordinary', 'registry'] as const)(
  'blocked startup recovery installs live control listeners (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    const parent = (await bob.stores.stores.anchorStore.load())?.proved
    if (parent == null) throw new Error('Missing recovery parent')
    const secret = await createGroupMLS({
      access: bob.access,
      identity: bob.identity,
      entrySlot: createLedgerEntrySlot(),
    }).exportRecoverySecret()
    const topicID = deriveBoundTopicID({
      chainID: fromB64U(parent.chainID),
      tag: commitTopic(secret),
    })
    await bob.close()
    const carol = await f.invite({ member: f.creator })
    await carol.peer.resync()
    const info = await f.creator.connection.adapter.chain?.info({
      chainID: parent.chainID,
      nodes: [parent.nodeID],
    })
    const head = info?.nodes?.[0]?.head
    if (head == null) throw new Error('Missing retention boundary')
    await f.wire.store.trim({ topicID, before: `${head}~` })
    const settle = async <TResult>(operation: Promise<TResult>): Promise<TResult> => {
      let settled = false
      const completion = operation.finally(() => {
        settled = true
      })
      void completion.catch(() => {})
      await drainUntil({
        done: async () => {
          await vi.advanceTimersByTimeAsync(performance.now() < 1999 ? 1 : 0)
          return settled
        },
        description: 'recovery setup completes before lifecycle retry ticks',
        timeoutMs: 20_000,
      })
      return completion
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      await bob.restart({ resync: false })
      expect(await settle(bob.peer.recover())).toMatchObject({ advanced: true })
      expect(await bob.recoveryJournal.get()).toBeNull()
      const recoveredMLS = createGroupMLS({
        access: bob.access,
        identity: bob.identity,
        entrySlot: createLedgerEntrySlot(),
      })
      const creatorMLS = createGroupMLS({
        access: f.creator.access,
        identity: f.creator.identity,
        entrySlot: createLedgerEntrySlot(),
      })
      await recoveredMLS.bootstrapLedger(await creatorMLS.getLedger())
      expect(await recoveredMLS.isLedgerComplete()).toBe(true)
      await settle(f.creator.peer.resync())
      const epoch = bob.crypto.epoch()
      expect(epoch).toBe(f.creator.crypto.epoch())
      await settle(f.invite({ member: f.creator }))
      await drainUntil({
        done: async () =>
          bob.crypto.epoch() === epoch + 1 &&
          (await bob.stores.stores.anchorStore.load())?.proved?.epoch === epoch + 1,
        description: 'recovered peer receives a live successor without foreground repair',
      })
      expect(bob.crypto.epoch()).toBe(epoch + 1)
    } finally {
      await bob.close()
      vi.useRealTimers()
    }
  },
  60000,
)

test.each(['ordinary', 'registry'] as const)(
  'returning peers prepare and prove every historical walk step (%s)',
  async (variant) => {
    for (const mode of ['startup', 'unchanged', 'accepted replay'] as const) {
      const unchangedAnchor = mode !== 'startup'
      let markFault = false
      const children = new Map<string, string>()
      const walkedNodes: Array<string> = []
      const phases = new Map<string, Array<string>>()
      let recording = false
      let boundCommit = ''
      let boundRendezvous = ''
      let cryptoPort: GroupCrypto | undefined
      let supersededBinds = 0
      const superseded = new Set<string>()
      const note = (node: string, phase: string) => {
        if (!recording || !walkedNodes.includes(node)) return
        const observed = phases.get(node) ?? []
        if (!observed.includes(phase)) observed.push(phase)
        phases.set(node, observed)
      }
      const node = async () => {
        if (cryptoPort == null) throw new Error('Missing returning crypto')
        const anchor = await cryptoPort.hubAnchor()
        if (anchor == null) throw new Error('Missing returning anchor')
        return toB64U(
          deriveNodeID({
            chainID: deriveChainID(anchor.genesisKey),
            publicKey: (await cryptoPort.hubEpochKey()).publicKey,
          }),
        )
      }
      const f = await activationScenario({
        variant,
        cleanup,
        creatorHooks: {
          hub: (hub) => ({
            ...hub,
            chain: hub.chain,
            events: hub.events,
            publish: async (request) => {
              const result = await hub.publish(request)
              if (request.transition != null) {
                const rotation = decodeHubStatement(
                  decodeSignedHubStatement(request.transition.rotation).statement,
                )
                if (rotation.kind !== 'rotation') throw new Error('Missing rotation')
                children.set(
                  toB64U(rotation.parent),
                  toB64U(deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey })),
                )
              }
              return result
            },
          }),
        },
      })
      await f.creator.peer.resync()
      const bob = await f.invite({
        member: f.creator,
        permission: 'admin',
        hooks: {
          crypto: (crypto) => {
            cryptoPort = crypto
            return crypto
          },
          mls: (mls) => ({
            ...mls,
            processCommit: async (request) => {
              const result = await mls.processCommit(request)
              if (result.advanced) note(await node(), 'apply')
              return result
            },
          }),
          hub: (hub) => {
            const chain = hub.chain
            if (chain == null) throw new Error('Missing returning chain')
            return {
              ...hub,
              events: hub.events,
              chain: {
                ...chain,
                prove: async (request) => {
                  const result = await chain.prove(request)
                  if (result.node == null) throw new Error('Missing proved node')
                  note(result.node, 'prove')
                  return result
                },
                bind: async (request) => {
                  if (recording && superseded.has(await node())) supersededBinds++
                  return chain.bind(request)
                },
              },
              publish: async (request) => {
                const result = await hub.publish(request)
                if (request.transition != null) {
                  const rotation = decodeHubStatement(
                    decodeSignedHubStatement(request.transition.rotation).statement,
                  )
                  if (rotation.kind !== 'rotation') throw new Error('Missing replay rotation')
                  const child = toB64U(
                    deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey }),
                  )
                  children.set(toB64U(rotation.parent), child)
                  if (markFault) walkedNodes.push(child)
                }
                return result
              },
              subscribe: async (request) => {
                await hub.subscribe(request)
                if (request.topicID === boundCommit) note(await node(), 'prepare')
              },
              fetchTopic: async (request) => {
                const result = await hub.fetchTopic(request)
                if (
                  request.node != null &&
                  request.topicID !== boundCommit &&
                  request.topicID !== boundRendezvous
                ) {
                  const child = children.get(request.node)
                  if (child != null) note(child, 'drain')
                }
                return result
              },
            }
          },
          params: (params) => {
            const store = params.anchorStore
            const journal = params.journal
            if (store == null || journal == null) throw new Error('Missing returning slot')
            return {
              ...params,
              journal: {
                ...journal,
                markAccepted: async (request) => {
                  if (markFault)
                    throw new Error('returning publication accepted before acknowledgement')
                  await journal.markAccepted(request)
                },
              },
              adoptJournalled: async (bytes) => {
                await params.adoptJournalled(bytes)
                note(await node(), 'apply')
              },
              anchorStore: {
                load: () => store.load(),
                save: async (slot) => {
                  await store.save(slot)
                  if (slot.proved != null) note(slot.proved.nodeID, 'save')
                },
              },
            }
          },
        },
      })
      await bob.peer.resync()
      const witness = await f.invite({ member: f.creator })
      await witness.peer.resync()
      await bob.peer.resync()
      let initialAppAnchor = (await bob.stores.stores.anchorStore.load())?.anchor
      const anchor = await bob.crypto.hubAnchor()
      if (anchor == null) throw new Error('Missing returning anchor')
      const chainID = deriveChainID(anchor.genesisKey)
      const secret = await createGroupMLS({
        access: bob.access,
        identity: bob.identity,
        entrySlot: createLedgerEntrySlot(),
      }).exportRecoverySecret()
      boundCommit = deriveBoundTopicID({ chainID, tag: commitTopic(secret) })
      boundRendezvous = deriveBoundTopicID({ chainID, tag: rendezvousTopic(secret) })
      if (mode === 'accepted replay') {
        markFault = true
        await expect(f.prepareAdmission({ member: bob })).rejects.toThrow(
          'returning publication accepted before acknowledgement',
        )
        expect(bob.journal.slot()?.acceptedAs).toBeUndefined()
        await bob.peer.dispose()
        await bob.peer.drained()
        markFault = false
        await f.creator.peer.resync()
        await witness.peer.resync()
        initialAppAnchor = (await f.creator.stores.stores.anchorStore.load())?.anchor
      }
      await bob.peer.dispose()
      await bob.peer.drained()
      const witnesses: Array<typeof bob> = [witness]
      for (let step = 0; step < 3; step++) {
        await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { step } })
        await expect.poll(async () => (await f.creator.outbox.list()).length).toBe(0)
        if (unchangedAnchor) {
          const token = await signLedgerEntry({
            identity: f.creator.identity,
            entry: {
              type: ROLE_ENTRY_TYPE,
              groupID: 'activation-scenario',
              subject: bob.identity.id,
              value: step % 2 === 0 ? 'admin' : 'member',
            },
          })
          await f.creator.peer.commit({
            build: buildLedgerCommit({
              identity: f.creator.identity,
              access: f.creator.access,
              tokens: [token],
              options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
            }),
          })
        } else {
          const admitted = await f.invite({ member: f.creator })
          await admitted.peer.resync()
          witnesses.push(admitted)
        }
        for (const witness of witnesses) await witness.peer.resync()
        const proof = (await f.creator.stores.stores.anchorStore.load())?.proved
        if (proof == null) throw new Error('Missing walk child')
        walkedNodes.push(proof.nodeID)
      }
      for (const nodeID of walkedNodes) {
        const status = await f.creator.connection.adapter.chain?.info({
          chainID: toB64U(chainID),
          nodes: [nodeID],
        })
        if (status?.nodes?.[0]?.state === 'superseded') superseded.add(nodeID)
      }
      expect(superseded.size).toBeGreaterThan(0)
      recording = true
      await bob.restart()
      recording = false
      const perNodeTrace = [...phases].map(([node, phases]) => ({ node, phases }))
      expect(perNodeTrace).toEqual(
        walkedNodes.map((node) => ({
          node,
          phases: ['drain', 'apply', 'prove', 'save', 'prepare'],
        })),
      )
      expect(supersededBinds).toBe(0)
      if (unchangedAnchor)
        expect((await bob.stores.stores.anchorStore.load())?.anchor).toEqual(initialAppAnchor)
      expect(bob.crypto.epoch()).toBe(f.creator.crypto.epoch())
      await bob.peer.protocol('chat').dispatch('chat/changed', { data: { returned: true } })
    }
  },
  90000,
)

test.each(['ordinary', 'registry'] as const)(
  'a reopened member applies a retained invite commit (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    const processErrors: Array<string> = []
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        mls: (mls) => ({
          ...mls,
          processCommit: async (request) => {
            try {
              return await mls.processCommit(request)
            } catch (error) {
              processErrors.push(String(error))
              throw error
            }
          },
        }),
      },
    })
    await bob.peer.resync()
    await bob.peer.dispose()
    await bob.peer.drained()
    const carol = await f.invite({ member: f.creator })
    await carol.peer.resync()
    await bob.restart({ resync: false })
    const restoredResolver = await bob.access.read((handle) => typeof handle.resolveLedgerEntries)
    const reconciliation = bob.peer.resync()
    await expect(
      reconciliation.catch((cause) => {
        throw new Error(JSON.stringify({ variant, restoredResolver, processErrors }), { cause })
      }),
    ).resolves.toBeUndefined()
    expect(bob.crypto.epoch()).toBe(f.creator.crypto.epoch())
  },
)

test.each(['ordinary', 'registry'] as const)(
  'refused rejoin preserves installed authority and winning catch-up (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    let holdReads = true
    let winningSibling = ''
    let candidateNode = ''
    let candidateProofCalls = 0
    let candidateAdoptions = 0
    let candidateControls = 0
    let appliedWinner = ''
    let cryptoPort: GroupCrypto | undefined
    let rejectCandidate: (() => Promise<void>) | undefined
    const bob = await f.invite({
      member: f.creator,
      permission: 'admin',
      hooks: {
        crypto: (crypto) => {
          cryptoPort = crypto
          return crypto
        },
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing refusal chain')
          const withheld = withholdCommitTraffic(hub)
          return {
            ...hub,
            events: hub.events,
            chain: {
              ...chain,
              prove: async (request) => {
                const proof = decodeHubStatement(decodeSignedHubStatement(request.proof).statement)
                if (proof.kind === 'proof' && toB64U(proof.node) === candidateNode)
                  candidateProofCalls++
                return chain.prove(request)
              },
              control: async (request) => {
                if (candidateNode !== '' && appliedWinner === '') candidateControls++
                return chain.control(request)
              },
            },
            receive: withheld.receive,
            fetchTopic: (request) =>
              holdReads ? withheld.fetchTopic(request) : hub.fetchTopic(request),
            publish: async (request) => {
              if (request.transition?.delegation != null && candidateNode === '') {
                const rotation = decodeHubStatement(
                  decodeSignedHubStatement(request.transition.rotation).statement,
                )
                if (rotation.kind !== 'rotation' || rejectCandidate == null)
                  throw new Error('Missing refusal setup')
                candidateNode = toB64U(
                  deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey }),
                )
                await rejectCandidate()
              }
              return hub.publish(request)
            },
          }
        },
        mls: (mls) => ({
          ...mls,
          applyRecovery: async (request) => {
            const candidate = await mls.applyRecovery(request)
            if (candidate == null || 'renewalRequired' in candidate) return candidate
            return {
              ...candidate,
              onAccepted: async () => {
                candidateAdoptions++
                await candidate.onAccepted()
              },
            }
          },
          processCommit: async (request) => {
            const result = await mls.processCommit(request)
            if (result.advanced && cryptoPort != null) {
              const anchor = await cryptoPort.hubAnchor()
              if (anchor == null) throw new Error('Missing caught-up anchor')
              appliedWinner = toB64U(
                deriveNodeID({
                  chainID: deriveChainID(anchor.genesisKey),
                  publicKey: (await cryptoPort.hubEpochKey()).publicKey,
                }),
              )
            }
            return result
          },
        }),
      },
    })
    await bob.peer.resync()
    const installed = (await bob.stores.stores.anchorStore.load())?.proved
    if (installed == null) throw new Error('Missing refused installed authority')
    const staleSource = await f.creator.snapshot()
    const winner = await f.invite({ member: f.creator })
    await winner.peer.resync()
    winningSibling = (await winner.stores.stores.anchorStore.load())?.proved?.nodeID ?? ''
    expect(winningSibling).not.toBe('')
    await f.creator.close()
    await winner.close()
    const responder = await f.open({
      identity: f.creator.identity,
      snapshot: staleSource,
      hooks: { hub: withholdCommitTraffic },
    })
    await responder.peer.resync()
    rejectCandidate = async () => {
      const chain = bob.connection.adapter.chain
      if (chain == null) throw new Error('Missing hostile adoption chain')
      const info = await chain.info({ chainID: installed.chainID })
      await chain.control({
        statement: encodeSignedHubStatement(
          signHubStatement({
            secretKey: f.controller.secretKey,
            statement: {
              kind: 'controllerAdoption',
              chainID: fromB64U(installed.chainID),
              parent: fromB64U(installed.nodeID),
              child: fromB64U(winningSibling),
              seq: info.controllerSeq + 1,
            },
          }),
        ),
      })
    }
    await expect(bob.peer.recover()).resolves.toMatchObject({ advanced: false })
    expect(candidateNode).not.toBe('')
    expect(candidateProofCalls).toBe(0)
    expect(candidateAdoptions).toBe(0)
    expect(candidateControls).toBe(0)
    expect((await bob.stores.stores.anchorStore.load())?.proved).toEqual(installed)
    await responder.close()
    holdReads = false
    await bob.peer.resync()
    expect(appliedWinner).toBe(winningSibling)
    await f.creator.restart()
    const successor = await f.invite({ member: f.creator })
    await expect
      .poll(
        async () => {
          await successor.peer.resync()
          await f.creator.peer.resync()
          return f.creator.crypto.epoch() === successor.crypto.epoch()
        },
        { timeout: 15_000 },
      )
      .toBe(true)
    expect(candidateProofCalls).toBe(0)
  },
  60000,
)

test.each(['ordinary', 'registry'] as const)(
  'newly admitted devices and Welcome members cannot witness their own admission (%s)',
  async (variant) => {
    const { identity, device, keyPackageBundle: bundle } = await activationDeviceIdentities()
    expect(normalizeDID(device.id)).not.toBe(normalizeDID(identity.id))
    const f = await activationScenario({ variant, cleanup, identity })
    await f.creator.peer.resync()
    const root = (await f.creator.stores.stores.anchorStore.load())?.proved
    if (root == null) throw new Error('Missing non-witness root')
    const admission = await f.prepareAdmission({
      member: f.creator,
      identity: device,
      permission: 'admin',
      keyPackageBundle: bundle,
    })
    await f.creator.peer.dispose()
    await f.creator.peer.drained()
    await f.creator.connection.adapter.dispose()
    const admitted = await admission.admit()
    await admitted.peer.resync()
    await admitted.peer.reconcileAdoptions()
    const chain = admitted.connection.adapter.chain
    if (chain == null) throw new Error('Missing non-witness chain')
    expect(
      (await chain.info({ chainID: root.chainID, nodes: [root.nodeID] })).nodes?.[0]?.state,
    ).toBe('live')
    expect(await f.creator.obligations.list()).toHaveLength(1)
    const memberIDs = await admitted.access.read((group) =>
      group.listMembers().map((member) => normalizeDID(member.id)),
    )
    expect(memberIDs.sort()).toEqual([normalizeDID(identity.id), normalizeDID(device.id)].sort())
    const parent = (await admitted.stores.stores.anchorStore.load())?.proved
    if (parent == null) throw new Error('Missing non-witness parent')
    const welcome = await f.invite({ member: admitted })
    await welcome.peer.resync()
    await admitted.peer.reconcileAdoptions()
    expect(
      (await chain.info({ chainID: parent.chainID, nodes: [parent.nodeID] })).nodes?.[0]?.state,
    ).toBe('live')
    expect(await admitted.obligations.list()).toEqual([])
    expect(await f.creator.obligations.list()).toHaveLength(1)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'Welcome persistence faults resume host admission or public child proof (%s)',
  async (variant) => {
    for (const landed of [false, true]) {
      const f = await activationScenario({ variant, cleanup })
      await f.creator.peer.resync()
      const admission = await f.prepareAdmission({ member: f.creator })
      let persisted: SerializedGroupState | undefined
      let persistenceCalls = 0
      await expect(
        admission.admit({
          persist: async (snapshot) => {
            persistenceCalls++
            if (landed) persisted = snapshot
            throw new Error('Welcome persistence acknowledgement lost')
          },
        }),
      ).rejects.toThrow('Welcome persistence acknowledgement lost')
      const order: Array<string> = []
      const hooks: ActivationHooks = {
        hub: (hub) => ({
          ...hub,
          chain: hub.chain,
          events: hub.events,
          fetchTopic: async (request) => {
            order.push('read')
            return hub.fetchTopic(request)
          },
          subscribe: async (request) => {
            if (request.retention != null) order.push('read')
            return hub.subscribe(request)
          },
        }),
        params: (params) => {
          const store = params.anchorStore
          if (store == null) throw new Error('Missing admitted child slot')
          expect(params.registrationStore).toBeUndefined()
          return {
            ...params,
            anchorStore: {
              load: () => store.load(),
              save: async (slot) => {
                await store.save(slot)
                if (slot.proved != null) order.push('proof.save')
              },
            },
          }
        },
      }
      const joined =
        persisted == null
          ? await admission.admit({
              hooks,
              persist: async (snapshot) => {
                persistenceCalls++
                persisted = snapshot
              },
            })
          : await f.open({ identity: admission.identity, snapshot: persisted, hooks })
      await joined.peer.resync()
      expect(persistenceCalls).toBe(landed ? 1 : 2)
      expect(order.indexOf('proof.save')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('proof.save')).toBeLessThan(order.indexOf('read'))
      expect((await joined.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
        joined.crypto.epoch(),
      )
    }
  },
)

test.each(['ordinary', 'registry'] as const)(
  'an unknown Welcome child retries without a false fork (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    let propagated = false
    const joined = await f.invite({
      member: f.creator,
      hooks: {
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing propagation chain')
          return {
            ...hub,
            events: hub.events,
            chain: {
              ...chain,
              prove: async (request) => {
                if (!propagated)
                  throw HubErrors.create('NODE_UNKNOWN', {
                    message: 'Child not propagated',
                  })
                return chain.prove(request)
              },
            },
          }
        },
      },
    })
    await expect(joined.peer.resync()).rejects.toMatchObject({
      code: 'KM05',
      data: { reason: 'NODE_UNKNOWN' },
    })
    expect((await joined.stores.stores.anchorStore.load())?.proved).toBeNull()
    expect(
      joined.notices.filter(
        (notice) => notice.kind === 'forkDetected' || notice.kind === 'superseded',
      ),
    ).toEqual([])
    propagated = true
    await joined.peer.resync()
    expect((await joined.stores.stores.anchorStore.load())?.proved?.epoch).toBe(
      joined.crypto.epoch(),
    )
    expect((await joined.outbox.getCommitCursor())?.stranded).not.toBe(true)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'held duties refresh statement and controller after a descendant handover (%s)',
  async (variant) => {
    const old = hubKeyPairFromSeed(new Uint8Array(32).fill(63))
    const successor = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const requests: Array<ControllerSignRequest> = []
    const cleared: Array<string> = []
    let holding = false
    let changed = false
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: {
        params: (params) => {
          const duties = params.adoptionObligations
          if (duties == null) throw new Error('Missing refresh duties')
          return {
            ...params,
            adoptionObligations: {
              ...duties,
              clear: async (id) => {
                await duties.clear(id)
                cleared.push(id)
              },
            },
            controllerSigner: {
              controllerKey: async () => ({
                alg: 'Ed25519',
                bytes: (changed ? successor : old).publicKey,
              }),
              signController: async (request) => {
                requests.push(request)
                if (holding && !changed) {
                  entered.resolve()
                  await release.promise
                }
                const key = isDeepStrictEqual(request.controllerKey.bytes, old.publicKey)
                  ? old
                  : successor
                return {
                  alg: 'Ed25519',
                  bytes: signHubStatement({
                    statement: decodeHubStatement(request.statement),
                    secretKey: key.secretKey,
                  }).signature,
                }
              },
            },
          }
        },
      },
    })
    try {
      await f.creator.peer.resync()
      const bob = await f.invite({ member: f.creator })
      await bob.peer.resync()
      await bob.close()
      await expect
        .poll(async () => {
          await f.creator.peer.reconcileAdoptions()
          return (await f.creator.obligations.list()).length
        })
        .toBe(0)
      holding = true
      await f.creator.peer.commit({
        build: buildRemoveCommit({
          identity: f.creator.identity,
          access: f.creator.access,
          memberDID: bob.identity.id,
          prepare: async () => ({
            ledgerEntries: [],
            options: { serializeJournal: ({ result }) => encodeJournal(result.newGroup) },
          }),
        }),
      })
      await entered.promise
      const duty = (await f.creator.obligations.list())[0]
      if (duty == null) throw new Error('Missing held duty')
      const parent = (await f.creator.stores.stores.anchorStore.load())?.proved
      if (parent == null) throw new Error('Missing descendant parent')
      await f.creator.peer.commit({
        build: () =>
          f.creator.access.read(async (group) => {
            const handover = signHubStatement({
              secretKey: old.secretKey,
              statement: {
                kind: 'controllerHandover',
                chainID: fromB64U(parent.chainID),
                epoch: Number(group.epoch),
                index: 1,
                controllerKey: successor.publicKey,
              },
            })
            const result = await commitHubHandover({
              identity: f.creator.identity,
              group,
              handover,
            })
            return withRotationSigner({
              parent: group,
              child: result.newGroup,
              pending: {
                commit: result.commitMessage,
                bodies: [],
                tokens: result.carriedTokens,
                kind: 'ledger',
                journal: encodeJournal(result.newGroup),
                onAccepted: () =>
                  guardedReplace({ access: f.creator.access, next: result.newGroup }),
              },
            })
          }),
      })
      const foregroundSettledWhileSignerHeld = !changed
      expect(foregroundSettledWhileSignerHeld).toBe(true)
      const child = (await f.creator.stores.stores.anchorStore.load())?.proved
      const chain = f.creator.connection.adapter.chain
      if (child == null || chain == null) throw new Error('Missing descendant handover')
      const info = await chain.info({ chainID: parent.chainID })
      await chain.control({
        statement: encodeSignedHubStatement(
          signHubStatement({
            secretKey: old.secretKey,
            statement: {
              kind: 'controllerAdoption',
              chainID: fromB64U(parent.chainID),
              parent: fromB64U(parent.nodeID),
              child: fromB64U(child.nodeID),
              seq: info.controllerSeq + 1,
            },
          }),
        ),
      })
      changed = true
      release.resolve()
      await expect
        .poll(async () => {
          await f.creator.peer.reconcileAdoptions()
          return (await f.creator.obligations.list()).length
        })
        .toBe(0)
      const refreshed = requests.filter((request) => request.publishID === duty.publishID)
      expect(refreshed).toHaveLength(2)
      expect(refreshed[0]?.controllerKey.bytes).toEqual(old.publicKey)
      expect(refreshed[1]?.controllerKey.bytes).toEqual(successor.publicKey)
      expect(refreshed[1]?.statement).not.toEqual(refreshed[0]?.statement)
      const settledDuties = cleared.filter((id) => id === duty.publishID)
      expect(settledDuties).toHaveLength(1)
    } finally {
      release.resolve()
    }
  },
  60000,
)

test.each(['ordinary', 'registry'] as const)(
  'a replacement peer activates on the same host-owned adapter (%s)',
  async (variant) => {
    const f = await setup(variant)
    const replacement = await f.restart(true)
    await expect(replacement.reconcileAdoptions()).resolves.toMatchObject({ state: 'ready' })
    await replacement.resync()
    await expect(replacement.reconcileAdoptions()).resolves.toMatchObject({ state: 'ready' })
  },
)

test.each(['ordinary', 'registry'] as const)(
  'an earlier live peer receives after a later shared-adapter peer disposes (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    const writer = await f.invite({ member: f.creator })
    await writer.peer.resync()
    await f.creator.peer.resync()
    const snapshot = await f.creator.access.read((handle) => serializeGroupState(handle))
    const later = await f.open({
      identity: f.creator.identity,
      snapshot,
      connection: f.creator.connection,
    })
    await later.peer.resync()
    await later.peer.dispose()
    await later.peer.drained()
    await f.creator.connection.disconnect()
    await f.creator.connection.adapter.retryNow()
    await writer.peer.protocol('chat').dispatch('chat/posted', { data: { survivingOwner: true } })
    await f.creator.peer.resync()
    await expect.poll(() => f.creator.plaintexts).toContainEqual({ survivingOwner: true })
  },
)
