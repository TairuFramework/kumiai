import { isDeepStrictEqual } from 'node:util'
import type { MultiKeyIdentity } from '@kokuin/token'
import type { HubRegistry } from '@kumiai/device'
import {
  decodeHubStatement,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { AuthorizeHook } from '@kumiai/hub-server'
import type { GroupHandle, Invite, KeyPackageBundle, SerializedGroupState } from '@kumiai/mls'
import {
  createGroup,
  createInvite,
  createKeyPackageBundle,
  ledgerEntryDigest,
  mergeReceiveState,
  processWelcome,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import type { CreateHubAnchoredGroupParams, GroupMLSParams, HandleAccess } from '@kumiai/mls-rpc'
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
import { createMemoryGroupStateWorld, type MemoryScope } from '@kumiai/mls-rpc-testing'
import type {
  AdoptionRecord,
  ControllerSignRequest,
  GroupCrypto,
  GroupMLS,
  GroupPeerParams,
  PendingAppFrame,
  SecurityNotice,
} from '@kumiai/rpc'
import { createGroupPeer } from '@kumiai/rpc'
import type { MemoryPeerStores } from '@kumiai/rpc-testing'
import { createMemoryPeerStoresFixture, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { fromB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { vi } from 'vitest'

import {
  chat,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  decodeJournal,
  encodeJournal,
} from '../app-lane-e2e.js'
import type { SourceAssociation } from './activation-host.js'
import { createActivationHost } from './activation-host.js'
import { fixtureOptions } from './capability-tokens.js'
import { fixtureResolveControllerChain } from './controller-head.js'
import { wireFixture } from './delegated-recovery.js'
import { deviceIdentity } from './device.js'
import { timedBinding } from './lifecycle.js'

export type ActivationMetadata = {
  read(key: string): Promise<Uint8Array | null>
  write(params: { key: string; value: Uint8Array }): Promise<void>
}

export type ActivationVariant = 'ordinary' | 'registry'
type PeerParams = Extract<GroupPeerParams<{ chat: typeof chat }>, { mls: GroupMLS }>
type ConfiguredPeerParams = Omit<PeerParams, 'protocols'> & {
  protocols: Record<string, typeof chat>
}
export type ActivationHooks = {
  createMLS?: (params: GroupMLSParams<MemoryScope>) => GroupMLS
  hub?: (hub: PeerParams['hub']) => PeerParams['hub']
  crypto?: (crypto: GroupCrypto) => GroupCrypto
  mls?: (mls: GroupMLS) => GroupMLS
  params?: (params: PeerParams) => ConfiguredPeerParams
}

async function openReceiveLane(
  connection: ReturnType<ReturnType<typeof wireFixture>['connect']>,
): Promise<void> {
  await connection.adapter.info?.()
  await vi.waitUntil(connection.isReceiving, { timeout: 20_000, interval: 1 })
}

function spreadableHub(adapter: PeerParams['hub']): PeerParams['hub'] {
  return {
    ...adapter,
    chain: adapter.chain,
    connectionGate: adapter.connectionGate,
    events: adapter.events,
  }
}

type ActivationPeerStores = {
  stores: MemoryPeerStores
  reopen(): Promise<MemoryPeerStores>
}

export async function activationDeviceIdentities() {
  const identity = await deviceIdentity()
  const device = await deviceIdentity()
  const atTime = Math.floor(Date.now() / 1000)
  const keyPackageBundle = await createKeyPackageBundle(
    fixtureOptions({
      identity: device,
      now: Date.now,
      controller: await timedBinding({ identity: device, iat: atTime, exp: atTime + 3600 }),
    }),
  )
  return { identity, device, keyPackageBundle }
}

export async function activationScenario(params: {
  clock?: () => number
  variant: ActivationVariant
  hubRegistry?: HubRegistry
  identity?: MultiKeyIdentity
  cleanup: Array<() => Promise<unknown>>
  creatorHooks?: ActivationHooks
  approveController?: boolean
  durablePending?: boolean
  unanchored?: boolean
  ackFlushMs?: number
  authorize?: AuthorizeHook
  pinHubIdentity?: boolean
  associateSource?: (associate: () => Promise<SourceAssociation>) => Promise<SourceAssociation>
  metadata?: ActivationMetadata
  create?: (params: CreateHubAnchoredGroupParams) => Promise<void>
}) {
  const wire = wireFixture(params.cleanup, {
    clock: params.clock,
    authorize: params.authorize,
    registry: params.hubRegistry,
    ackFlushMs: params.ackFlushMs,
  })
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(63))
  const creatorIdentity = params.identity ?? (await deviceIdentity())
  const creatorStores = createMemoryPeerStoresFixture()
  const metadata = new Map<string, Uint8Array>()
  const host = createActivationHost(
    params.metadata ?? {
      read: async (key) => metadata.get(key)?.slice() ?? null,
      write: async ({ key, value }) => {
        metadata.set(key, value.slice())
      },
    },
  )
  const logSource = `hub:${await wire.store.storeID()}`
  const associate = () =>
    host.source({
      groupID: 'activation-scenario',
      anchored: !params.unanchored,
      requested: { logSource },
    })
  const source = await (params.associateSource?.(associate) ?? associate())
  let original: SerializedGroupState | undefined
  if (params.unanchored) {
    const created = await createGroup({
      identity: creatorIdentity,
      groupID: 'activation-scenario',
      now: Date.now,
    })
    original = structuredClone(serializeGroupState(created.group))
  } else
    await (params.create ?? createHubAnchoredGroup)({
      identity: creatorIdentity,
      groupID: 'activation-scenario',
      now: Date.now,
      registrationStore: creatorStores.stores.registrationStore,
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519', bytes: controller.publicKey }),
        signController: async () => null,
      },
      persist: async ({ group }) => {
        original = structuredClone(serializeGroupState(group))
      },
    })
  if (original == null) throw new Error('Creator did not persist MLS state')
  const genesis = await creatorStores.stores.registrationStore.get()
  const open = async (input: {
    identity: MultiKeyIdentity
    snapshot: SerializedGroupState
    stores?: ActivationPeerStores
    hooks?: ActivationHooks
    creator?: boolean
    wire?: typeof wire
    connection?: ReturnType<typeof wire.connect>
    source?: SourceAssociation
  }) => {
    const openWire = input.wire ?? wire
    const openSource = input.source ?? source
    const stores = input.stores ?? createMemoryPeerStoresFixture()
    let ports = await stores.reopen()
    let snapshot = structuredClone(input.snapshot)
    const entrySlot = createLedgerEntrySlot()
    let group = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: snapshot,
      resolveLedgerEntries: entrySlot.resolve,
    })
    let world = createMemoryGroupStateWorld()
    let registry = new GroupHandleRegistry({ scopes: world.scopes, runtime: createRuntime() })
    const seed = async () => {
      if (params.variant === 'registry')
        await registry.seed({ groupID: group.groupID, handle: group, scope: world.scopes.base })
    }
    await seed()
    const makeAccess = (): HandleAccess<MemoryScope> =>
      params.variant === 'ordinary'
        ? {
            ...simpleHandleAccess({
              handle: () => group,
              adopt: async (next) => {
                group = next
              },
              persist: async (next) => {
                snapshot = structuredClone(serializeGroupState(next))
              },
            }),
            withPrecondition: undefined,
          }
        : createRegistryHandleAccess({
            registry,
            entrySlot,
            groupID: group.groupID,
            initialEpoch: Number(group.epoch),
            scope: world.scopes.base,
          })
    let access = makeAccess()
    const expectation = params.pinHubIdentity
      ? { hubStoreID: await wire.store.storeID() }
      : undefined
    let connection = input.connection ?? openWire.connect(input.identity, expectation)
    await openReceiveLane(connection)
    const duties = new Map<string, AdoptionRecord>()
    const obligations = {
      list: async () => structuredClone([...duties.values()]),
      put: async (record: AdoptionRecord) => {
        const prior = duties.get(record.publishID)
        if (prior != null && !isDeepStrictEqual(prior, record)) throw new Error('Conflicting duty')
        duties.set(record.publishID, structuredClone(record))
      },
      clear: async (publishID: string) => {
        duties.delete(publishID)
      },
    }
    const journal = createMemoryCommitJournal()
    const recoveryJournal = createMemoryRecoveryJournal()
    const outbox = createMemoryAppOutbox()
    const notices: Array<SecurityNotice> = []
    const errors: Array<unknown> = []
    const plaintexts: Array<unknown> = []
    const pendingRecords = new Map<string, PendingAppFrame>()
    const pending = {
      list: async (): Promise<Array<PendingAppFrame>> =>
        params.variant === 'ordinary'
          ? structuredClone([...pendingRecords.values()])
          : (await world.scopes.store(world.scopes.base)).listOpened(group.groupID),
      complete: async (id: string): Promise<void> => {
        if (params.variant === 'ordinary') pendingRecords.delete(id)
        else await (await world.scopes.store(world.scopes.base)).completeOpened(group.groupID, id)
      },
    }
    const construct = () => {
      const crypto =
        params.variant === 'ordinary'
          ? createGroupCrypto({
              access,
              ...(params.durablePending
                ? {
                    pending: {
                      ...pending,
                      persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
                        snapshot = mergeReceiveState(snapshot, state)
                        pendingRecords.set(record.frame.id, structuredClone(record))
                      },
                    },
                  }
                : {}),
            })
          : createRegistryGroupCrypto({
              registry,
              ...(params.durablePending
                ? { pending: { ...pending, scope: world.scopes.base } }
                : {}),
              groupID: group.groupID,
              initialEpoch: Number(group.epoch),
              runtime: createRuntime(),
            })
      const peerParams: PeerParams = {
        ...openSource,
        ...ports,
        runtime: createRuntime({ now: () => openWire.now() * 1000 }),
        recovery: { getDelayMs: () => 0 },
        registrationStore: input.creator ? ports.registrationStore : undefined,
        hub: input.hooks?.hub?.(spreadableHub(connection.adapter)) ?? connection.adapter,
        crypto: input.hooks?.crypto?.(crypto) ?? crypto,
        mls: (input.hooks?.createMLS ?? createGroupMLS)({
          access,
          identity: input.identity,
          yield: false,
          entrySlot,
          runtime: createRuntime({ now: () => openWire.now() * 1000 }),
        }),
        localDID: input.identity.id,
        adoptionObligations: obligations,
        ...(params.approveController
          ? {
              controllerSigner: {
                controllerKey: async () => ({
                  alg: 'Ed25519' as const,
                  bytes: controller.publicKey,
                }),
                signController: async (request: ControllerSignRequest) => ({
                  alg: 'Ed25519' as const,
                  bytes: signHubStatement({
                    statement: decodeHubStatement(request.statement),
                    secretKey: controller.secretKey,
                  }).signature,
                }),
              },
            }
          : {}),
        journal,
        recoveryJournal,
        appOutbox: outbox,
        appOutboxLimit: 128,
        protocols: { chat },
        handlers: {
          chat: {
            'chat/changed': (ctx) => {
              plaintexts.push(ctx.data)
            },
            'chat/posted': (ctx) => {
              plaintexts.push(ctx.data)
            },
            'chat/double': () => ({}),
          },
        },
        onSecurityNotice: (notice) => {
          notices.push(structuredClone(notice))
        },
        onError: ({ error }) => {
          errors.push(error)
        },
        adoptJournalled: async (bytes) => {
          const restored = await restoreGroupState({
            resolveControllerChain: fixtureResolveControllerChain,
            serialized: decodeJournal(bytes),
            resolveLedgerEntries: entrySlot.resolve,
          })
          if (restored.epoch > (await access.read((handle) => handle.epoch)))
            await guardedReplace({ access, next: restored })
        },
      }
      if (input.hooks?.mls != null) peerParams.mls = input.hooks.mls(peerParams.mls)
      return {
        peer: createGroupPeer<Record<string, typeof chat>>(
          input.hooks?.params?.(peerParams) ?? peerParams,
        ),
        crypto,
      }
    }
    let current = construct()
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      await current.peer.dispose()
      await current.peer.drained()
      snapshot = await access.read((handle) => structuredClone(serializeGroupState(handle)))
      await registry.dispose()
      if (input.connection == null) await connection.adapter.dispose()
    }
    params.cleanup.push(close)
    return {
      identity: input.identity,
      get peer() {
        return current.peer
      },
      get crypto() {
        return current.crypto
      },
      get access() {
        return access
      },
      get connection() {
        return connection
      },
      stores,
      journal,
      recoveryJournal,
      obligations,
      outbox,
      notices,
      errors,
      plaintexts,
      pending,
      close,
      installUnpublishedCommit: async (input: {
        commit: Uint8Array
        ledgerEntries: Array<string>
        carriedTokens: Array<string>
      }) => {
        const entries = new Map(
          input.ledgerEntries.map((token) => [ledgerEntryDigest(token), token]),
        )
        await access.mutate(async (handle, persist) => {
          entrySlot.install(async (ids) => ids.flatMap((id) => entries.get(id) ?? []))
          try {
            await handle.processMessage({
              message: input.commit,
              resolveCarriedTokens: async () => input.carriedTokens,
              persist,
            })
          } finally {
            entrySlot.install(undefined)
          }
        })
      },
      snapshot: async () => access.read((handle) => structuredClone(serializeGroupState(handle))),
      restart: async (options?: { resync?: boolean; snapshot?: SerializedGroupState }) => {
        await close()
        snapshot = options?.snapshot ?? snapshot
        ports = await stores.reopen()
        if (params.variant === 'registry') {
          if (options?.snapshot != null) world = createMemoryGroupStateWorld()
          registry = new GroupHandleRegistry({ scopes: world.scopes, runtime: createRuntime() })
          group = await restoreGroupState({
            resolveControllerChain: fixtureResolveControllerChain,
            serialized: snapshot,
            resolveLedgerEntries: entrySlot.resolve,
          })
          if (options?.snapshot != null) await seed()
        } else
          group = await restoreGroupState({
            resolveControllerChain: fixtureResolveControllerChain,
            serialized: structuredClone(snapshot),
            resolveLedgerEntries: entrySlot.resolve,
          })
        access = makeAccess()
        connection = openWire.connect(input.identity, expectation)
        await openReceiveLane(connection)
        closed = false
        current = construct()
        if (options?.resync !== false) await current.peer.resync()
        return current.peer
      },
    }
  }
  const creator = await open({
    identity: creatorIdentity,
    snapshot: original,
    stores: creatorStores,
    creator: true,
    hooks: params.creatorHooks,
  })
  type AdmissionParams = {
    member: typeof creator
    identity?: MultiKeyIdentity
    permission?: 'admin' | 'member'
    keyPackageBundle?: KeyPackageBundle
    hooks?: ActivationHooks
  }
  const prepareAdmission = async (input: AdmissionParams) => {
    const identity = input.identity ?? (await deviceIdentity())
    const bundle =
      input.keyPackageBundle ?? (await createKeyPackageBundle({ identity, now: Date.now }))
    let admission: { invite: Invite; welcome: Uint8Array } | undefined
    await input.member.peer.commit({
      build: buildInviteCommit({
        identity: input.member.identity,
        access: input.member.access,
        now: Date.now,
        prepare: async ({ group }: { group: GroupHandle }) => {
          const { invite } = await createInvite({
            group,
            identity: input.member.identity,
            recipientDID: identity.id,
            permission: input.permission ?? 'member',
          })
          return {
            invite,
            keyPackage: bundle.publicPackage,
            options: {
              serializeJournal: ({ result }) => encodeJournal(result.newGroup),
              adopt: async ({ result }) => {
                await guardedReplace({ access: input.member.access, next: result.newGroup })
                admission = { invite, welcome: result.welcomeMessage.slice() }
              },
            },
          }
        },
      }),
    })
    if (admission == null) throw new Error('No accepted Welcome')
    const accepted = admission
    return {
      identity,
      admit: async (options?: {
        hooks?: ActivationHooks
        persist?: (snapshot: SerializedGroupState) => Promise<void>
      }) => {
        const admitted = await processWelcome({
          identity,
          invite: accepted.invite,
          welcome: accepted.welcome,
          keyPackageBundle: bundle,
          options: { resolveControllerChain: fixtureResolveControllerChain },
        })
        const snapshot = serializeGroupState(admitted.group)
        await options?.persist?.(structuredClone(snapshot))
        return open({ identity, snapshot, hooks: options?.hooks ?? input.hooks })
      },
    }
  }
  const invite = async (input: AdmissionParams) => (await prepareAdmission(input)).admit()
  return {
    wire,
    controller,
    creator,
    invite,
    prepareAdmission,
    open,
    original,
    genesis,
    source,
    host,
  }
}

export function withholdCommitTraffic(hub: PeerParams['hub']): PeerParams['hub'] {
  return {
    ...hub,
    chain: hub.chain,
    connectionGate: hub.connectionGate,
    events: hub.events,
    info: hub.info?.bind(hub),
    fetchTopic: async (request) => {
      const result = await hub.fetchTopic(request)
      return { ...result, messages: [] }
    },
    receive: (request) => {
      const subscription = hub.receive(request)
      return {
        ...subscription,
        [Symbol.asyncIterator]() {
          const iterator = subscription[Symbol.asyncIterator]()
          return {
            next: async () => {
              while (true) {
                const result = await iterator.next()
                if (result.done || result.value.transition == null) return result
              }
            },
            return: iterator.return?.bind(iterator),
          }
        },
      }
    },
  }
}
export function withholdLiveCommitTraffic(hub: PeerParams['hub']): PeerParams['hub'] {
  return {
    ...hub,
    chain: hub.chain,
    connectionGate: hub.connectionGate,
    events: hub.events,
    receive: (request) => {
      const subscription = hub.receive(request)
      return {
        ...subscription,
        [Symbol.asyncIterator]() {
          const iterator = subscription[Symbol.asyncIterator]()
          return {
            next: async () => {
              while (true) {
                const result = await iterator.next()
                if (result.done || result.value.transition == null) return result
              }
            },
            return: iterator.return?.bind(iterator),
          }
        },
      }
    },
  }
}
export async function hostileAncestorAdoption(params: {
  variant: ActivationVariant
  cleanup: Array<() => Promise<unknown>>
  creatorHooks?: ActivationHooks
  supersededInstalled?: boolean
  pinHubIdentity?: boolean
}) {
  let approveInitial = true
  const rootSettled = Promise.withResolvers<void>()
  const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(63))
  const f = await activationScenario({
    ...params,
    creatorHooks: {
      ...params.creatorHooks,
      params: (input) => {
        const selected = params.creatorHooks?.params?.(input) ?? input
        const duties = selected.adoptionObligations
        if (duties == null) throw new Error('Missing obligations')
        return {
          ...selected,
          adoptionObligations: {
            ...duties,
            clear: async (publishID) => {
              await duties.clear(publishID)
              rootSettled.resolve()
            },
          },
          controllerSigner: {
            controllerKey: async () => ({ alg: 'Ed25519', bytes: controller.publicKey }),
            signController: async (request) =>
              approveInitial
                ? {
                    alg: 'Ed25519',
                    bytes: signHubStatement({
                      statement: decodeHubStatement(request.statement),
                      secretKey: controller.secretKey,
                    }).signature,
                  }
                : null,
          },
        }
      },
    },
  })
  await f.creator.peer.resync()
  const bob = await f.invite({ member: f.creator, permission: 'admin' })
  await bob.peer.resync()
  await rootSettled.promise
  approveInitial = false
  const bobSnapshot = await bob.snapshot()
  await bob.close()
  const carol = await f.invite({ member: f.creator })
  await carol.peer.resync()
  const savedInstalled = await f.creator.snapshot()
  if (params.supersededInstalled) {
    const dave = await f.invite({ member: f.creator })
    await dave.peer.resync()
    await carol.peer.resync()
    await dave.close()
  }
  await carol.close()
  const heldRoot = await f.open({
    identity: bob.identity,
    snapshot: bobSnapshot,
    hooks: {
      hub: withholdCommitTraffic,
    },
  })
  await heldRoot.peer.resync()
  let installedPeer = f.creator
  if (params.supersededInstalled) {
    await f.creator.close()
    installedPeer = await f.open({
      identity: f.creator.identity,
      snapshot: savedInstalled,
      hooks: {
        ...params.creatorHooks,
        hub: (hub) =>
          params.creatorHooks?.hub?.(withholdCommitTraffic(hub)) ?? withholdCommitTraffic(hub),
      },
    })
    await installedPeer.peer.resync()
  }
  const root = (await heldRoot.stores.stores.anchorStore.load())?.proved
  const installed = (await installedPeer.stores.stores.anchorStore.load())?.proved
  if (root == null || installed == null) throw new Error('Missing fork positions')
  const sibling = await f.invite({ member: heldRoot })
  await sibling.peer.resync()
  const winner = (await sibling.stores.stores.anchorStore.load())?.proved
  if (winner == null) throw new Error('Missing sibling proof')
  const adopt = async () => {
    const chain = installedPeer.connection.adapter.chain
    if (chain == null) throw new Error('Missing chain capability')
    const info = await chain.info({ chainID: root.chainID })
    await chain.control({
      statement: encodeSignedHubStatement(
        signHubStatement({
          secretKey: f.controller.secretKey,
          statement: {
            kind: 'controllerAdoption',
            chainID: fromB64U(root.chainID),
            parent: fromB64U(root.nodeID),
            child: fromB64U(winner.nodeID),
            seq: info.controllerSeq + 1,
          },
        }),
      ),
    })
  }
  return {
    ...f,
    creator: installedPeer,
    bob,
    carol,
    heldRoot,
    sibling,
    root,
    installed,
    winner,
    adopt,
  }
}
