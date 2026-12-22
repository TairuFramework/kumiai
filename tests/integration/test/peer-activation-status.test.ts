import { randomIdentity } from '@kokuin/token'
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
import { HUB_ERROR_CODES, hubErrorFromCode } from '@kumiai/hub-protocol'
import type { MailboxHubEvent } from '@kumiai/hub-tunnel'
import {
  commitLedgerEntries,
  createGroup,
  ROLE_ENTRY_TYPE,
  restoreGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import type { GroupCrypto } from '@kumiai/rpc'
import {
  type ControllerSignRequest,
  commitTopic,
  createGroupPeer,
  HubActivationError,
  protocolTopic,
  RollbackSuspectedError,
} from '@kumiai/rpc'
import { fromB64U, toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { chat } from './app-lane-e2e.js'
import {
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

test('anchored crypto without an MLS lane fails before topic use', async () => {
  const identity = await deviceIdentity()
  const { group } = await createGroup({
    identity,
    groupID: 'crypto-only-anchor',
    now: Date.now,
    hub: {
      genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(31)).publicKey,
      initialControllerKey: null,
    },
  })
  const connection = wireFixture(cleanup).connect(identity)
  const topicCalls: Array<string> = []
  const peer = createGroupPeer({
    hub: {
      ...connection.adapter,
      get connectionGate() {
        return connection.adapter.connectionGate
      },
      get events() {
        return connection.adapter.events
      },
      subscribe: async (params) => {
        topicCalls.push(params.topicID)
        return connection.adapter.subscribe(params)
      },
    },
    logSource: 'loopback:crypto-only-anchor',
    crypto: createGroupCrypto({
      access: simpleHandleAccess({ handle: () => group, adopt: async () => {} }),
    }),
    localDID: identity.id,
    protocols: {},
    handlers: {},
  })
  cleanup.push(async () => {
    await peer.dispose()
    await peer.drained()
  })
  await expect(peer.resync()).rejects.toBeInstanceOf(HubActivationError)
  expect(topicCalls).toEqual([])
})

test.each(['ordinary', 'registry'] as const)(
  'unanchored peers preserve wire bytes and avoid all chain work (%s)',
  async (variant) => {
    const wireBytes: Array<Uint8Array> = []
    const baselineWireBytes: Array<Uint8Array> = []
    const chainCalls: Array<string> = []
    const storeCalls: Array<string> = []
    let inferredGap = false
    const plain = await activationScenario({
      variant,
      cleanup,
      unanchored: true,
      authorize: () => true,
      creatorHooks: {
        params: (params) => {
          const registration = params.registrationStore
          const obligations = params.adoptionObligations
          if (registration == null || obligations == null)
            throw new Error('Missing unanchored observation stores')
          return {
            ...params,
            appOutbox: {
              ...params.appOutbox,
              putCommitCursor: async (cursor) => {
                if (cursor?.stranded) inferredGap = true
                await params.appOutbox.putCommitCursor(cursor)
              },
            },
            registrationStore: {
              get: async () => {
                storeCalls.push('registration.get')
                return registration.get()
              },
              put: async (bytes) => {
                storeCalls.push('registration.put')
                await registration.put(bytes)
              },
              clear: async () => {
                storeCalls.push('registration.clear')
                await registration.clear()
              },
            },
            adoptionObligations: {
              list: async () => {
                storeCalls.push('obligations.list')
                return obligations.list()
              },
              put: async (record) => {
                storeCalls.push('obligations.put')
                await obligations.put(record)
              },
              clear: async (id) => {
                storeCalls.push('obligations.clear')
                await obligations.clear(id)
              },
            },
            controllerSigner: {
              controllerKey: async () => {
                storeCalls.push('controllerKey')
                throw new Error('Unanchored controller work')
              },
              signController: async () => {
                storeCalls.push('signController')
                throw new Error('Unanchored controller work')
              },
            },
          }
        },
        crypto: (crypto) => ({
          ...crypto,
          wrap: async (request) => {
            const bytes = await crypto.wrap(request)
            baselineWireBytes.push(bytes.slice())
            return bytes
          },
          hubEpochKey: async () => {
            chainCalls.push('hubEpochKey')
            return crypto.hubEpochKey()
          },
          signHubProof: async (request) => {
            chainCalls.push('signHubProof')
            return crypto.signHubProof(request)
          },
        }),
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing authenticated chain')
          return {
            ...hub,
            chain: {
              ...chain,
              info: async (request) => {
                chainCalls.push('info')
                return chain.info(request)
              },
              register: async (request) => {
                chainCalls.push('register')
                return chain.register(request)
              },
              prove: async (request) => {
                chainCalls.push('prove')
                return chain.prove(request)
              },
              bind: async (request) => {
                chainCalls.push('bind')
                return chain.bind(request)
              },
              control: async (request) => {
                chainCalls.push('control')
                return chain.control(request)
              },
            },
            publish: async (request) => {
              wireBytes.push(request.payload.slice())
              expect(request.node).toBeUndefined()
              expect(request.transition).toBeUndefined()
              return hub.publish(request)
            },
          }
        },
      },
    })
    await plain.creator.peer.resync()
    await plain.creator.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { unanchored: true } })
    expect(wireBytes).toHaveLength(1)
    expect(wireBytes).toEqual(baselineWireBytes)
    expect(chainCalls).toEqual([])
    const slot = await plain.creator.stores.stores.anchorStore.load()
    if (slot == null) throw new Error('Missing unanchored slot')
    expect(slot.proved).toBeNull()
    await expect(plain.creator.peer.reconcileAdoptions()).resolves.toEqual({
      state: 'ready',
      pending: 0,
    })
    const unanchoredMember = await plain.invite({ member: plain.creator, permission: 'admin' })
    await unanchoredMember.peer.resync()
    const recoverySecret = await createGroupMLS({
      access: plain.creator.access,
      identity: plain.creator.identity,
      entrySlot: createLedgerEntrySlot(),
    }).exportRecoverySecret()
    const rawCommit = commitTopic(recoverySecret)
    await plain.creator.peer.dispose()
    await plain.creator.peer.drained()
    const late = await plain.invite({ member: unanchoredMember })
    await late.peer.resync()
    const retained = await unanchoredMember.connection.adapter.fetchTopic({
      subscriberDID: unanchoredMember.identity.id,
      topicID: rawCommit,
    })
    if (retained.head == null) throw new Error('Missing unanchored retention boundary')
    await plain.wire.store.trim({ topicID: rawCommit, before: `${retained.head}~` })
    await plain.creator.restart()
    expect(inferredGap).toBe(true)
    await expect(plain.creator.peer.recover()).resolves.toMatchObject({ advanced: true })
    await unanchoredMember.peer.resync()
    await plain.creator.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { afterRestart: true } })
    await expect
      .poll(() =>
        unanchoredMember.plaintexts.some(
          (value) => JSON.stringify(value) === JSON.stringify({ afterRestart: true }),
        ),
      )
      .toBe(true)
    expect(storeCalls).toEqual([])
    expect(chainCalls).toEqual([])
    expect((await plain.creator.stores.stores.anchorStore.load())?.proved).toBeNull()
    await plain.creator.peer.dispose()
    await plain.creator.peer.drained()
    const plainConnection = plain.wire.connect(plain.creator.identity)
    const plainCryptoPeer = createGroupPeer({
      hub: plainConnection.adapter,
      logSource: plain.source.logSource,
      crypto: plain.creator.crypto,
      localDID: plain.creator.identity.id,
      protocols: { chat },
      handlers: {
        chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
      },
    })
    cleanup.push(async () => {
      await plainCryptoPeer.dispose()
      await plainCryptoPeer.drained()
    })
    await plainCryptoPeer.resync()
    await plainCryptoPeer.protocol('chat').dispatch('chat/changed', { data: { cryptoOnly: true } })
    await expect(plainCryptoPeer.reconcileAdoptions()).resolves.toEqual({
      state: 'ready',
      pending: 0,
    })
    expect(chainCalls).toEqual([])
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.dispose()
    await f.creator.peer.drained()
    const connection = f.wire.connect(f.creator.identity)
    const hubCalls: Array<string> = []
    const captureCalls: Array<string> = []
    const runtimeCalls: Array<string> = []
    const peer = createGroupPeer({
      ...f.source,
      runtime: createRuntime({
        getRandomID: () => {
          runtimeCalls.push('getRandomID')
          return 'configuration-must-not-generate'
        },
      }),
      hub: {
        ...connection.adapter,
        get connectionGate() {
          return connection.adapter.connectionGate
        },
        get chain() {
          return connection.adapter.chain
        },
        get events() {
          return connection.adapter.events
        },
        receive: (params) => {
          hubCalls.push('receive')
          return connection.adapter.receive(params)
        },
        subscribe: (params) => {
          hubCalls.push('subscribe')
          return connection.adapter.subscribe(params)
        },
        fetchTopic: async (params) => {
          hubCalls.push('fetchTopic')
          return connection.adapter.fetchTopic(params)
        },
        publish: async (params) => {
          hubCalls.push('publish')
          return connection.adapter.publish(params)
        },
      },
      crypto: {
        ...f.creator.crypto,
        exportSecret: async (params) => {
          captureCalls.push('exportSecret')
          return f.creator.crypto.exportSecret(params)
        },
      },
      localDID: f.creator.identity.id,
      protocols: {},
      handlers: {},
    })
    cleanup.push(async () => {
      await peer.dispose()
      await peer.drained()
    })
    await expect(peer.resync()).rejects.toBeInstanceOf(HubActivationError)
    expect(captureCalls).toEqual([])
    expect(runtimeCalls).toEqual([])
    expect(hubCalls).toEqual([])
    const other = await activationScenario({ variant, cleanup })
    await other.creator.peer.resync()
    const anchored = await activationScenario({ variant, cleanup })
    await anchored.creator.peer.resync()
    const otherSlot = await other.creator.stores.stores.anchorStore.load()
    if (otherSlot?.proved == null) throw new Error('Missing distinct group authority')
    const otherGroupSourceKey = {
      source: other.source.logSource,
      topicID: deriveBoundTopicID({
        chainID: fromB64U(otherSlot.proved.chainID),
        tag: protocolTopic({ ...otherSlot.anchor, protocol: 'chat' }),
      }),
      authority: {
        audience: otherSlot.proved.audience,
        chainID: otherSlot.proved.chainID,
        nodeID: otherSlot.proved.nodeID,
      },
    }
    const cursorStore = anchored.creator.stores.stores.appCursorStore
    await other.creator.stores.stores.appCursorStore.save({
      ...otherGroupSourceKey,
      position: '000000000001',
    })
    expect(await cursorStore.load(otherGroupSourceKey)).toBeNull()
    const ownSlot = await anchored.creator.stores.stores.anchorStore.load()
    if (ownSlot?.proved == null) throw new Error('Missing isolated installed authority')
    const ownKey = {
      source: anchored.source.logSource,
      topicID: deriveBoundTopicID({
        chainID: fromB64U(ownSlot.proved.chainID),
        tag: protocolTopic({ ...ownSlot.anchor, protocol: 'chat' }),
      }),
      authority: {
        audience: ownSlot.proved.audience,
        chainID: ownSlot.proved.chainID,
        nodeID: ownSlot.proved.nodeID,
      },
    }
    await cursorStore.save({ ...ownKey, position: '000000000002' })
    expect(await cursorStore.load(otherGroupSourceKey)).toBeNull()
    expect(await cursorStore.load({ ...ownKey, source: other.source.logSource })).toBeNull()
    expect(
      await cursorStore.load({ ...ownKey, authority: otherGroupSourceKey.authority }),
    ).toBeNull()
    expect(await cursorStore.load(ownKey)).toBe('000000000002')
  },
  60000,
)

test.each(['ordinary', 'registry'] as const)(
  'unregistered creators without public records remain blocked (%s)',
  async (variant) => {
    const rawTopicCalls: Array<string> = []
    let regeneratedGenesis = false
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: {
        params: (params) => ({
          ...params,
          registrationStore: undefined,
        }),
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing chain capability')
          return {
            ...hub,
            chain: {
              ...chain,
              register: async (params) => {
                regeneratedGenesis = true
                return chain.register(params)
              },
            },
            subscribe: async (params) => {
              rawTopicCalls.push(params.topicID)
              return hub.subscribe(params)
            },
            fetchTopic: async (params) => {
              rawTopicCalls.push(params.topicID)
              return hub.fetchTopic(params)
            },
          }
        },
      },
    })
    const error = await f.creator.peer.resync().catch((error: unknown) => error)
    if (!(error instanceof Error) || !('code' in error))
      throw new Error('Missing unknown-node refusal')
    expect(error.code).toBe('HUB_NODE_UNKNOWN')
    expect(regeneratedGenesis).toBe(false)
    expect(rawTopicCalls).toEqual([])
    await f.creator.close()
    for (const installedAhead of [false, true]) {
      const unrelatedRequests: Array<number> = []
      let observe = false
      const unresolved = await activationScenario({
        variant,
        cleanup,
        creatorHooks: {
          hub: (hub) => {
            const chain = hub.chain
            if (chain == null) throw new Error('Missing unknown-sibling capability')
            return {
              ...hub,
              events: hub.events,
              chain: {
                ...chain,
                info: async (request) => {
                  if (observe && request.nodes?.length === 2)
                    unrelatedRequests.push(performance.now())
                  return chain.info(request)
                },
              },
            }
          },
        },
      })
      await unresolved.creator.peer.resync()
      const offlineRoot = await restoreGroupState({ serialized: unresolved.original })
      const token = await signLedgerEntry({
        identity: unresolved.creator.identity,
        entry: {
          type: ROLE_ENTRY_TYPE,
          groupID: offlineRoot.groupID,
          subject: unresolved.creator.identity.id,
          value: 'admin',
        },
      })
      const offlineFirst = await commitLedgerEntries({
        identity: unresolved.creator.identity,
        group: offlineRoot,
        tokens: [token],
        yield: false,
      })
      const offlineParent = await commitLedgerEntries({
        identity: unresolved.creator.identity,
        group: offlineFirst.newGroup,
        tokens: [token],
        yield: false,
      })
      const offlineChild = await commitLedgerEntries({
        identity: unresolved.creator.identity,
        group: offlineParent.newGroup,
        tokens: [token],
        yield: false,
      })
      const nodeOf = async (group: typeof offlineRoot) => {
        const crypto = createGroupCrypto({
          access: simpleHandleAccess({ handle: () => group, adopt: async () => {} }),
        })
        const anchor = await crypto.hubAnchor()
        if (anchor == null) throw new Error('Missing unpublished sibling anchor')
        return toB64U(
          deriveNodeID({
            chainID: deriveChainID(anchor.genesisKey),
            publicKey: (await crypto.hubEpochKey()).publicKey,
          }),
        )
      }
      for (let index = 0; index < (installedAhead ? 4 : 1); index++) {
        const member = await unresolved.invite({ member: unresolved.creator })
        await member.peer.resync()
        await member.close()
      }
      const installed = (await unresolved.creator.stores.stores.anchorStore.load())?.proved
      if (installed == null) throw new Error('Missing independent installed proof')
      const duty = {
        publishID: `unpublished-sibling-${installedAhead}`,
        audience: installed.audience,
        parentNodeID: await nodeOf(offlineParent.newGroup),
        childNodeID: await nodeOf(offlineChild.newGroup),
        parentEpoch: Number(offlineParent.newGroup.epoch),
        signerKey: { alg: 'Ed25519' as const, bytes: unresolved.controller.publicKey },
        signerIndex: 0,
        handover: null,
      }
      expect(installed.nodeID).not.toBe(duty.parentNodeID)
      expect(installed.nodeID).not.toBe(duty.childNodeID)
      expect(
        installedAhead
          ? installed.epoch > duty.parentEpoch + 1
          : installed.epoch < duty.parentEpoch,
      ).toBe(true)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
      try {
        await unresolved.creator.obligations.put(duty)
        observe = true
        await expect(unresolved.creator.peer.reconcileAdoptions()).resolves.toMatchObject({
          state: 'ready',
        })
        expect(await unresolved.creator.obligations.list()).toContainEqual(duty)
        const before = unrelatedRequests.length
        await vi.advanceTimersByTimeAsync(60000)
        await drainUntil({
          done: () => unrelatedRequests.length > before,
          description: 'unrelated unknown sibling retry',
        })
        expect(await unresolved.creator.obligations.list()).toContainEqual(duty)
        expect((await unresolved.creator.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
          installed.nodeID,
        )
        expect(
          unresolved.creator.notices.filter(
            (notice) =>
              notice.kind === 'rollbackSuspected' ||
              notice.kind === 'superseded' ||
              notice.kind === 'forkDetected',
          ),
        ).toEqual([])
      } finally {
        observe = false
        await unresolved.creator.peer.dispose()
        await unresolved.creator.peer.drained()
        vi.useRealTimers()
      }
      await unresolved.creator.close()
    }
    for (const capability of ['no-info', 'no-gate', 'conflicting-expectation'] as const) {
      const configTopicCalls: Array<string> = []
      let paramsStoreID = ''
      const invalid = await activationScenario({
        variant,
        cleanup,
        creatorHooks: {
          hub: (hub) => ({
            ...hub,
            chain: hub.chain,
            info: capability === 'no-info' ? undefined : hub.info?.bind(hub),
            connectionGate:
              capability === 'no-gate'
                ? undefined
                : {
                    get expectedStoreID() {
                      return capability === 'conflicting-expectation'
                        ? 'conflicting'
                        : paramsStoreID
                    },
                    ready: async () => {
                      throw new Error('Invalid configuration must never open the gate')
                    },
                    drained: async () => {},
                  },
            subscribe: async (params) => {
              configTopicCalls.push(params.topicID)
              return hub.subscribe(params)
            },
            fetchTopic: async (params) => {
              configTopicCalls.push(params.topicID)
              return hub.fetchTopic(params)
            },
            receive: (params) => {
              configTopicCalls.push('receive')
              return hub.receive(params)
            },
          }),
          params: (params) => {
            paramsStoreID = params.logSource.slice(4)
            return { ...params, hubStoreID: paramsStoreID }
          },
        },
      })
      await expect(invalid.creator.peer.resync()).rejects.toMatchObject({ phase: 'configuration' })
      expect(configTopicCalls).toEqual([])
      await invalid.creator.close()
    }
  },
)

test.each(['ordinary', 'registry'] as const)(
  'host notices use commit topic and signers route by genesis key (%s)',
  async (variant) => {
    const requests: Array<ControllerSignRequest> = []
    const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(63))
    const genesisRoutes: Array<Uint8Array> = []
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: {
        params: (params) => ({
          ...params,
          controllerSigner: {
            controllerKey: async ({ genesisKey }) => {
              genesisRoutes.push(genesisKey.bytes.slice())
              expect(genesisKey.alg).toBe('Ed25519')
              return { alg: 'Ed25519', bytes: controller.publicKey }
            },
            signController: async (request) => {
              requests.push(request)
              genesisRoutes.push(request.genesisKey.bytes.slice())
              return null
            },
          },
        }),
      },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    await expect.poll(() => requests.length).toBe(1)
    const anchor = await f.creator.crypto.hubAnchor()
    if (anchor == null) throw new Error('Missing anchor')
    const secret = await createGroupMLS({
      access: f.creator.access,
      identity: f.creator.identity,
      entrySlot: createLedgerEntrySlot(),
    }).exportRecoverySecret()
    const commitTopicID = deriveBoundTopicID({
      chainID: deriveChainID(anchor.genesisKey),
      tag: commitTopic(secret),
    })
    const mlsGroupID = await f.creator.access.read((handle) => handle.groupID)
    expect(commitTopicID).not.toBe(mlsGroupID)
    const contexts = new Map([[toB64U(deriveChainID(anchor.genesisKey)), mlsGroupID]])
    await expect
      .poll(() => f.creator.notices.some((notice) => notice.kind === 'controllerAdoptionPending'))
      .toBe(true)
    for (const notice of f.creator.notices) {
      expect(notice.groupID).toBe(commitTopicID)
      expect(contexts.get(notice.chainID)).toBe(mlsGroupID)
      expect(Object.keys(notice)).not.toContain('secretKey')
      expect(Object.keys(notice)).not.toContain('signerKey')
    }
    expect(genesisRoutes.length).toBeGreaterThan(0)
    for (const route of genesisRoutes) expect(route).toEqual(anchor.genesisKey)
    expect(requests[0]).toMatchObject({
      groupID: commitTopicID,
      genesisKey: { alg: 'Ed25519', bytes: anchor.genesisKey },
      controllerKey: { alg: 'Ed25519', bytes: controller.publicKey },
    })
  },
)

test.each(['ordinary', 'registry'] as const)(
  'connected loss triggers never move commit coverage (%s)',
  async (variant) => {
    for (const afterAdoption of [false, true]) {
      for (const trigger of ['send', 'bind'] as const) {
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let cryptoPort: GroupCrypto | undefined
        let localDID = ''
        let delivered = false
        let bindRefusals = 0
        let adoptBeforeBind: (() => Promise<void>) | undefined
        const f = await hostileAncestorAdoption({
          variant,
          cleanup,
          creatorHooks: {
            crypto: (crypto) => {
              cryptoPort = crypto
              return crypto
            },
            params: (params) => {
              localDID = params.localDID
              return params
            },
            hub: (hub) => {
              const chain = hub.chain
              if (chain == null) throw new Error('Missing connected loss chain')
              return {
                ...hub,
                events: hub.events,
                chain: {
                  ...chain,
                  bind: async (request) => {
                    const before = adoptBeforeBind
                    adoptBeforeBind = undefined
                    await before?.()
                    try {
                      return await chain.bind(request)
                    } catch (error) {
                      if (
                        error instanceof Error &&
                        'code' in error &&
                        (error.code === 'HUB_SUPERSEDED' || error.code === 'HUB_STALE_EPOCH')
                      )
                        bindRefusals++
                      throw error
                    }
                  },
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
                          if (
                            !result.done &&
                            result.value.transition != null &&
                            result.value.senderDID !== localDID &&
                            cryptoPort != null
                          ) {
                            const rotation = decodeHubStatement(
                              decodeSignedHubStatement(result.value.transition.rotation).statement,
                            )
                            if (
                              rotation.kind === 'rotation' &&
                              rotation.epoch <= cryptoPort.epoch()
                            ) {
                              entered.resolve()
                              await release.promise
                              delivered = true
                            }
                          }
                          return result
                        },
                        return: iterator.return?.bind(iterator),
                      }
                    },
                  }
                },
              }
            },
          },
        })
        cleanup.push(async () => {
          release.resolve()
        })
        await f.heldRoot.close()
        await f.sibling.close()
        await entered.promise
        const cached = f.creator.peer.protocol('chat')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        try {
          await f.creator.peer.resync()
          const commitCursorBefore = await f.creator.outbox.getCommitCursor()
          if (!afterAdoption) {
            release.resolve()
            await drainUntil({
              done: () => delivered,
              description: 'off-node delivery before adoption',
            })
            expect(await f.creator.outbox.getCommitCursor()).toEqual(commitCursorBefore)
          }
          if (trigger === 'send') await f.adopt()
          else adoptBeforeBind = f.adopt
          if (trigger === 'send')
            await expect(
              cached.dispatch('chat/changed', { data: { afterLoss: true } }),
            ).rejects.toMatchObject({ code: 'HUB_SUPERSEDED' })
          else {
            await expect(
              (async () => {
                const client = await cached.to(randomIdentity().id)
                await client.request('chat/double', { param: {} })
              })(),
            ).rejects.toMatchObject({ code: 'HUB_STALE_EPOCH' })
            expect(bindRefusals).toBeGreaterThan(0)
          }
          if (afterAdoption) {
            release.resolve()
            await drainUntil({
              done: () => delivered,
              description: 'off-node delivery after adoption',
            })
          }
          await expect
            .poll(() => f.creator.notices.filter((notice) => notice.kind === 'superseded').length)
            .toBe(1)
          const commitCursorAfterOffNode = await f.creator.outbox.getCommitCursor()
          const supersededNotices = f.creator.notices.filter(
            (notice) => notice.kind === 'superseded',
          )
          expect(commitCursorAfterOffNode).toEqual(commitCursorBefore)
          expect(supersededNotices).toHaveLength(1)
        } finally {
          release.resolve()
          await f.creator.peer.dispose()
          await f.creator.peer.drained()
          vi.useRealTimers()
        }
      }
    }
  },
  90000,
)

test.each(['ordinary', 'registry'] as const)(
  'silent ancestor adoption is detected after healthy hourly checks (%s)',
  async (variant) => {
    for (const supersededInstalled of [false, true]) {
      for (const transient of [false, true]) {
        let failNext = false
        let holdAction = false
        const actionEntered = Promise.withResolvers<void>()
        const actionReleased = Promise.withResolvers<void>()
        let installedNode = ''
        let recording = false
        let active = 0
        let checks = 0
        let watcherTick = false
        const boundedActionReads: Array<number> = []
        let lossDetectedAt: number | undefined
        const f = await hostileAncestorAdoption({
          variant,
          cleanup,
          supersededInstalled,
          creatorHooks: {
            hub: (hub) => {
              const chain = hub.chain
              if (chain == null) throw new Error('Missing chain capability')
              return {
                ...hub,
                events: hub.events,
                chain: {
                  ...chain,
                  info: async (request) => {
                    active++
                    const installedRead =
                      recording && request.nodes?.length === 1 && request.nodes[0] === installedNode
                    const tick = installedRead && watcherTick
                    if (installedRead && !tick) boundedActionReads.push(performance.now())
                    try {
                      if (failNext && tick) {
                        failNext = false
                        throw new Error('Transient authenticated status lookup failure')
                      }
                      const result = await chain.info(request)
                      if (tick) {
                        checks++
                        if (result.nodes?.[0]?.state === 'dead') {
                          holdAction = false
                          actionReleased.resolve()
                        }
                      }
                      return result
                    } finally {
                      active--
                    }
                  },
                },
              }
            },
            params: (params) => {
              const obligations = params.adoptionObligations
              if (obligations == null) throw new Error('Missing bounded-action observation store')
              return {
                ...params,
                adoptionObligations: {
                  ...obligations,
                  list: async () => {
                    if (holdAction) {
                      actionEntered.resolve()
                      await actionReleased.promise
                    }
                    return obligations.list()
                  },
                },
                onSecurityNotice: async (notice) => {
                  await params.onSecurityNotice?.(notice)
                  if (recording && notice.kind === 'superseded') lossDetectedAt = performance.now()
                },
              }
            },
          },
        })
        await f.heldRoot.close()
        await f.sibling.close()
        installedNode = f.installed.nodeID
        const status = await f.creator.connection.adapter.chain?.info({
          chainID: f.installed.chainID,
          nodes: [installedNode],
        })
        expect(status?.nodes?.[0]?.state).toBe(supersededInstalled ? 'superseded' : 'live')
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
        let heldAction: Promise<unknown> | undefined
        try {
          await f.creator.peer.resync()
          await drainUntil({
            done: () => active === 0,
            description: 'initial installed lookup completion',
          })
          holdAction = true
          heldAction = f.creator.peer.reconcileAdoptions()
          void heldAction.catch(() => {})
          await actionEntered.promise
          recording = true
          const advanceWatcherClock = async (delay: number) => {
            watcherTick = true
            try {
              vi.advanceTimersByTime(delay)
            } finally {
              watcherTick = false
            }
            await vi.advanceTimersByTimeAsync(0)
            await drainUntil({
              done: () => active === 0,
              description: 'watcher tick and bounded action completion',
            })
          }
          let healthyHourlyChecks = 0
          for (const delay of [
            2000, 4000, 8000, 16000, 60000, 120000, 240000, 480000, 960000, 1920000, 3600000,
            3600000,
          ]) {
            const before = checks
            await advanceWatcherClock(delay - 1)
            await drainUntil({
              done: () => active === 0,
              description: 'status work before scheduled check',
            })
            expect(
              checks,
              `unexpected lookup before ${delay}ms cadence for ${supersededInstalled ? 'superseded' : 'live'} installed node`,
            ).toBe(before)
            await advanceWatcherClock(1)
            await drainUntil({
              done: () => checks > before && active === 0,
              description: 'scheduled installed status check',
            })
            if (delay === 3600000) healthyHourlyChecks++
          }
          expect(healthyHourlyChecks).toBe(2)
          const nextScheduledCheck = performance.now() + (transient ? 7200000 : 3600000)
          await f.adopt()
          failNext = transient
          await advanceWatcherClock(3600000)
          if (transient) {
            await drainUntil({
              done: () => !failNext && active === 0,
              description: 'transient lookup completion',
            })
            expect(lossDetectedAt).toBeUndefined()
            await advanceWatcherClock(3600000)
          }
          await drainUntil({
            done: () => lossDetectedAt != null,
            description: 'silent ancestor adoption notice',
          })
          expect(lossDetectedAt).toBe(nextScheduledCheck)
        } finally {
          recording = false
          holdAction = false
          actionReleased.resolve()
          await heldAction
          await f.creator.peer.dispose()
          await f.creator.peer.drained()
          vi.useRealTimers()
        }
      }
    }
  },
  90000,
)

test.each(['ordinary', 'registry'] as const)(
  'watcher replacement invalidates every held result (%s)',
  async (variant) => {
    const settle = async <TResult>(work: Promise<TResult>): Promise<TResult> => {
      if (!vi.isFakeTimers()) return work
      let settled = false
      const completion = work.finally(() => {
        settled = true
      })
      void completion.catch(() => {})
      await drainUntil({
        done: async () => {
          await vi.advanceTimersByTimeAsync(1)
          return settled
        },
        description: 'watcher replacement operation',
      })
      return completion
    }
    for (const replacement of ['dispose', 'reconnect', 'handle'] as const) {
      const controller = hubKeyPairFromSeed(new Uint8Array(32).fill(63))
      const entered = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const readStatus = Promise.withResolvers<void>()
      const classified = Promise.withResolvers<void>()
      const heldStates: Array<string | null> = []
      let hold = false
      let heldClaimed = false
      let watcherActive = 0
      let withholdLive = false
      let recording = false
      let active = 0
      let maxConcurrentLookups = 0
      let lookups = 0
      let ticking = false
      let watcherLookups = 0
      const f = await activationScenario({
        variant,
        cleanup,
        creatorHooks: {
          hub: (hub) => {
            const chain = hub.chain
            if (chain == null) throw new Error('Missing watcher chain')
            return {
              ...hub,
              events: hub.events,
              receive: (request) => {
                const subscription = hub.receive(request)
                return {
                  ...subscription,
                  async *[Symbol.asyncIterator]() {
                    for await (const message of subscription) {
                      if (withholdLive && message.transition != null) continue
                      yield message
                    }
                  },
                }
              },
              chain: {
                ...chain,
                info: async (request) => {
                  const observed = recording && request.nodes?.length === 1
                  const held = observed && hold && !heldClaimed
                  if (held) heldClaimed = true
                  const watcherRequest = observed && (held || ticking)
                  if (observed) {
                    active++
                    lookups++
                    if (ticking) watcherLookups++
                  }
                  if (watcherRequest) {
                    watcherActive++
                    maxConcurrentLookups = Math.max(maxConcurrentLookups, watcherActive)
                  }
                  try {
                    if (held) {
                      entered.resolve()
                      await readStatus.promise
                    }
                    const result = await chain.info(request)
                    if (held) {
                      heldStates.push(result.nodes?.[0]?.state ?? null)
                      classified.resolve()
                      await released.promise
                    }
                    return result
                  } finally {
                    if (observed) active--
                    if (watcherRequest) watcherActive--
                  }
                },
              },
            }
          },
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
      await settle(f.creator.peer.resync())
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        await settle(f.creator.peer.resync())
        recording = true
        await vi.advanceTimersByTimeAsync(7200000)
        await drainUntil({ done: () => active === 0, description: 'root watcher remains idle' })
        const rootPeriodicChecks = lookups
        expect(rootPeriodicChecks).toBe(0)
        recording = false
        vi.useRealTimers()
        const bob = await f.invite({ member: f.creator, permission: 'admin' })
        await bob.peer.resync()
        await expect.poll(async () => (await f.creator.obligations.list()).length).toBe(0)
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await settle(f.creator.peer.resync())
        hold = true
        recording = true
        await vi.advanceTimersByTimeAsync(2000)
        await drainUntil({ done: () => active > 0, description: 'held installed watcher lookup' })
        await settle(entered.promise)
        const parent = (await f.creator.stores.stores.anchorStore.load())?.proved
        if (parent == null) throw new Error('Missing watched parent')
        let replacementNode: string | undefined
        if (replacement !== 'handle') {
          withholdLive = true
          const successor = await settle(f.invite({ member: bob }))
          await settle(successor.peer.resync())
          replacementNode = (await successor.stores.stores.anchorStore.load())?.proved?.nodeID
          await settle(successor.close())
        }
        const priorNotices = f.creator.notices.length
        let replacementWork: Promise<unknown> | undefined
        let drainedSettledWhileHeld = false
        if (replacement === 'dispose') {
          await settle(f.creator.peer.dispose())
          replacementWork = f.creator.peer.drained().then(() => {
            drainedSettledWhileHeld = true
          })
          await Promise.resolve()
          expect(drainedSettledWhileHeld).toBe(false)
        } else if (replacement === 'reconnect') {
          replacementWork = f.creator.connection.disconnect()
          await settle(replacementWork ?? Promise.resolve())
          f.creator.peer.reauthorize()
          f.creator.peer.reauthorize()
        } else {
          const epoch = f.creator.crypto.epoch()
          replacementWork = f.invite({ member: bob })
          void replacementWork.catch(() => {})
          await drainUntil({
            done: () => f.creator.crypto.epoch() === epoch + 1,
            description: 'durable handle replacement before releasing the retired lookup',
          })
          await drainUntil({
            done: async () => {
              try {
                await settle(f.creator.peer.protocol('chat').dispatch('chat/changed', { data: {} }))
                return false
              } catch {
                return true
              }
            },
            description: 'replacement lifecycle closes publication before held status release',
          })
        }
        if (replacement === 'handle') {
          const key = await f.creator.crypto.hubEpochKey()
          replacementNode = toB64U(
            deriveNodeID({
              chainID: fromB64U(parent.chainID),
              publicKey: key.publicKey,
            }),
          )
        }
        if (replacementNode == null) throw new Error('Missing replacement child')
        const hostileController = f.creator.connection.adapter.chain
        if (hostileController == null) throw new Error('Missing hostile controller capability')
        const beforeAdoption = await hostileController.info({ chainID: parent.chainID })
        await hostileController.control({
          statement: encodeSignedHubStatement(
            signHubStatement({
              secretKey: f.controller.secretKey,
              statement: {
                kind: 'controllerAdoption',
                chainID: fromB64U(parent.chainID),
                parent: fromB64U(parent.nodeID),
                child: fromB64U(replacementNode),
                seq: beforeAdoption.controllerSeq + 1,
              },
            }),
          ),
        })
        readStatus.resolve()
        await settle(classified.promise)
        expect(heldStates).toEqual(['superseded'])
        hold = false
        withholdLive = false
        released.resolve()
        await vi.advanceTimersByTimeAsync(2)
        await settle(replacementWork ?? Promise.resolve())
        await drainUntil({ done: () => active === 0, description: 'retired lookup completion' })
        const staleEffects = f.creator.notices
          .slice(priorNotices)
          .filter((notice) =>
            ['superseded', 'forkDetected', 'rollbackSuspected'].includes(notice.kind),
          )
        expect(maxConcurrentLookups).toBe(1)
        expect(staleEffects).toEqual([])
        await settle(bob.close())
        if (replacement === 'dispose') {
          expect(drainedSettledWhileHeld).toBe(true)
          const before = lookups
          await vi.advanceTimersByTimeAsync(7200000)
          expect(lookups).toBe(before)
          await settle(f.creator.restart())
        } else await settle(f.creator.peer.resync())
        await settle(
          f.creator.peer.protocol('chat').dispatch('chat/changed', {
            data: { replacement },
          }),
        )
        for (const delay of [2000, 4000, 8000]) {
          const before = watcherLookups
          ticking = true
          try {
            vi.advanceTimersByTime(delay)
          } finally {
            ticking = false
          }
          await vi.advanceTimersByTimeAsync(0)
          await drainUntil({
            done: () => active === 0,
            description: 'single replacement watcher tick completes',
          })
          expect(watcherLookups - before, `${replacement}: ${delay}`).toBe(1)
        }
      } finally {
        hold = false
        readStatus.resolve()
        released.resolve()
        recording = false
        await settle(f.creator.peer.dispose())
        await settle(f.creator.peer.drained())
        vi.useRealTimers()
      }
    }
  },
  90000,
)

async function verifyRetiredDeadWatcher({
  variant,
  replaceHub,
}: {
  variant: 'ordinary' | 'registry'
  replaceHub: boolean
}) {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const heldStates: Array<string | null> = []
  const connected: Array<() => void> = []
  let hold = false
  let active = 0
  let disconnected = false
  let suppressConnected = false
  let recording = false
  let proofCalls = 0
  let slotLoads = 0
  const f = await hostileAncestorAdoption({
    variant,
    cleanup,
    pinHubIdentity: replaceHub,
    creatorHooks: {
      hub: (hub) => {
        const chain = hub.chain
        const events = hub.events
        if (chain == null || events == null) throw new Error('Missing authenticated watcher hub')
        const forwarded = new EventEmitter<{ status: MailboxHubEvent }>()
        const off = events.on('status', (event) => {
          if (event.type === 'connected' && suppressConnected) {
            connected.push(() => forwarded.fire('status', event))
            return
          }
          forwarded.fire('status', event)
          if (event.type === 'disconnected' || event.type === 'reconnecting') disconnected = true
        })
        cleanup.push(async () => off())
        return {
          ...hub,
          events: forwarded,
          chain: {
            ...chain,
            info: async (request) => {
              active++
              try {
                const result = await chain.info(request)
                if (hold && request.nodes?.length === 1) {
                  heldStates.push(result.nodes?.[0]?.state ?? null)
                  entered.resolve()
                  await released.promise
                }
                return result
              } finally {
                active--
              }
            },
            prove: async (request) => {
              if (recording) proofCalls++
              return chain.prove(request)
            },
          },
        }
      },
      params: (params) => {
        const store = params.anchorStore
        if (store == null) throw new Error('Missing watcher observation store')
        return {
          ...params,
          anchorStore: {
            ...store,
            load: async () => {
              if (recording) slotLoads++
              return store.load()
            },
          },
        }
      },
    },
  })
  await f.heldRoot.close()
  await f.sibling.close()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await f.creator.peer.resync()
    await f.adopt()
    hold = true
    await vi.advanceTimersByTimeAsync(2000)
    await entered.promise
    expect(heldStates).toEqual(['dead'])
    suppressConnected = true
    if (replaceHub) {
      const previous = f.wire.identity.id
      await f.wire.replaceServer()
      expect(f.wire.identity.id).not.toBe(previous)
    } else await f.creator.connection.disconnect()
    if (replaceHub) {
      let gateSettled = false
      const gate = f.creator.connection.adapter.connectionGate?.ready().finally(() => {
        gateSettled = true
      })
      void gate?.catch(() => {})
      await drainUntil({
        done: async () => {
          await vi.advanceTimersByTimeAsync(1)
          return gateSettled
        },
        description: 'replacement hub identity is refused by the public connection gate',
      })
      await expect(gate).rejects.toMatchObject({ name: 'HubIdentityChangedError' })
    }
    await drainUntil({
      done: () => disconnected,
      description: 'public disconnect invalidates watcher',
    })
    await expect(
      f.creator.peer.protocol('chat').dispatch('chat/changed', { data: {} }),
    ).rejects.toBeDefined()
    recording = true
    hold = false
    released.resolve()
    await drainUntil({
      done: () => active === 0 || slotLoads > 0 || proofCalls > 0,
      description: 'retired authenticated dead result completes without starting a stale action',
    })
    await vi.advanceTimersByTimeAsync(2)
    expect(slotLoads).toBe(0)
    expect(proofCalls).toBe(0)
    expect(active).toBe(0)
    expect(f.creator.notices).toEqual([])
    await expect(
      f.creator.peer.protocol('chat').dispatch('chat/changed', { data: {} }),
    ).rejects.toBeDefined()
    if (replaceHub) {
      await f.creator.peer.dispose()
      await f.creator.peer.drained()
      await vi.advanceTimersByTimeAsync(7200000)
      expect(slotLoads).toBe(0)
      expect(proofCalls).toBe(0)
      expect(f.creator.notices).toEqual([])
    } else {
      recording = false
      suppressConnected = false
      for (const notify of connected.splice(0)) notify()
      f.creator.peer.reauthorize()
      f.creator.peer.reauthorize()
      await drainUntil({
        done: () => f.creator.notices.some((notice) => notice.kind === 'superseded'),
        description: 'replacement lifecycle independently classifies actual dead node',
      })
      expect(f.creator.notices.filter((notice) => notice.kind === 'superseded')).toHaveLength(1)
      await expect(
        f.creator.peer.protocol('chat').dispatch('chat/changed', { data: {} }),
      ).rejects.toBeDefined()
    }
  } finally {
    hold = false
    released.resolve()
    await f.creator.peer.dispose()
    await f.creator.connection.adapter.dispose()
    await f.creator.close()
    vi.useRealTimers()
  }
}

test.each(['ordinary', 'registry'] as const)(
  'a retired dead watcher cannot reopen a disconnected lifecycle (%s)',
  async (variant) => verifyRetiredDeadWatcher({ variant, replaceHub: false }),
)

test.each(['ordinary', 'registry'] as const)(
  'sibling identity and adoption status override position order (%s)',
  async (variant) => {
    for (const loserFirst of [true, false]) {
      const f = await activationScenario({
        variant,
        cleanup,
        creatorHooks: { hub: withholdCommitTraffic },
      })
      await f.creator.peer.resync()
      const bob = await f.invite({
        member: f.creator,
        permission: 'admin',
        hooks: { hub: withholdCommitTraffic },
      })
      await bob.peer.resync()
      const parentSnapshot = await bob.snapshot()
      const parent = (await bob.stores.stores.anchorStore.load())?.proved
      if (parent == null) throw new Error('Missing sibling parent')
      const winner = async () => {
        const member = await f.invite({ member: f.creator })
        await member.peer.resync()
        return member
      }
      const loser = async () => {
        const member = await f.invite({ member: bob })
        await member.peer.resync()
        return member
      }
      const first = await (loserFirst ? loser() : winner())
      const second = await (loserFirst ? winner() : loser())
      const winningMember = loserFirst ? second : first
      const losingMember = loserFirst ? first : second
      const winning = (await winningMember.stores.stores.anchorStore.load())?.proved
      const losing = (await losingMember.stores.stores.anchorStore.load())?.proved
      if (winning == null || losing == null) throw new Error('Missing sibling children')
      await bob.close()
      await first.close()
      await second.close()
      const chain = f.creator.connection.adapter.chain
      if (chain == null) throw new Error('Missing sibling chain')
      const before = await chain.info({ chainID: parent.chainID })
      await chain.control({
        statement: encodeSignedHubStatement(
          signHubStatement({
            secretKey: f.controller.secretKey,
            statement: {
              kind: 'controllerAdoption',
              chainID: fromB64U(parent.chainID),
              parent: fromB64U(parent.nodeID),
              child: fromB64U(winning.nodeID),
              seq: before.controllerSeq + 1,
            },
          }),
        ),
      })
      const falseStrands: Array<unknown> = []
      const falseConfirmations: Array<unknown> = []
      const sequenceDerivedVerdicts: Array<unknown> = []
      const positions = new Map<string, string>()
      for (const fault of [
        'missing',
        'failed',
        'topic',
        'envelope',
        'parent',
        'child',
        'none',
      ] as const) {
        let hold = true
        let applied = 0
        const returning = await f.open({
          identity: bob.identity,
          snapshot: parentSnapshot,
          hooks: {
            hub: (hub) => {
              const capability = hub.chain
              if (capability == null) throw new Error('Missing classification chain')
              const withheld = withholdCommitTraffic(hub)
              return {
                ...hub,
                events: hub.events,
                receive: withheld.receive,
                chain: {
                  ...capability,
                  info: async (request) => {
                    const result = await capability.info(request)
                    if (request.nodes?.length !== 2 || hold) return result
                    if (fault === 'failed') throw new Error('Held candidate status unavailable')
                    if (fault === 'missing') return { ...result, nodes: [] }
                    return result
                  },
                },
                fetchTopic: async (request) => {
                  const result = await hub.fetchTopic(request)
                  if (hold) return { ...result, messages: [] }
                  const messages = result.messages.map((message) => {
                    if (message.transition == null) return message
                    const rotation = decodeHubStatement(
                      decodeSignedHubStatement(message.transition.rotation).statement,
                    )
                    if (rotation.kind !== 'rotation')
                      throw new Error('Missing classification rotation')
                    const child = toB64U(
                      deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey }),
                    )
                    positions.set(child, message.sequenceID)
                    if (fault === 'topic') return { ...message, topicID: 'hostile-other-topic' }
                    if (fault === 'envelope') return { ...message, nodeID: losing.nodeID }
                    if (fault === 'parent' || fault === 'child')
                      return {
                        ...message,
                        transition: {
                          ...message.transition,
                          rotation: encodeSignedHubStatement(
                            signHubStatement({
                              secretKey: f.controller.secretKey,
                              statement: {
                                ...rotation,
                                ...(fault === 'parent'
                                  ? { parent: fromB64U(losing.nodeID) }
                                  : { childKey: f.controller.publicKey }),
                              },
                            }),
                          ),
                        },
                      }
                    return message
                  })
                  return { ...result, messages }
                },
              }
            },
            mls: (mls) => ({
              ...mls,
              processCommit: async (request) => {
                const result = await mls.processCommit(request)
                if (result.advanced) applied++
                return result
              },
              sealRecoveryVerdict: async (request) => {
                falseConfirmations.push(request.verdict)
                return mls.sealRecoveryVerdict(request)
              },
            }),
            params: (params) => ({
              ...params,
              onRecovery: (event) => {
                sequenceDerivedVerdicts.push(event)
              },
            }),
          },
        })
        await returning.peer.resync()
        hold = false
        await returning.peer.resync()
        if ((await returning.outbox.getCommitCursor())?.stranded) falseStrands.push(fault)
        falseStrands.push(
          ...returning.notices.filter(
            (notice) => notice.kind === 'forkDetected' || notice.kind === 'superseded',
          ),
        )
        if (fault === 'none') {
          expect(applied).toBe(1)
          expect((await returning.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
            winning.nodeID,
          )
        } else {
          expect(applied).toBe(0)
          expect((await returning.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
            parent.nodeID,
          )
          if (fault !== 'child')
            await expect.poll(() => returning.errors.length, { message: fault }).toBeGreaterThan(0)
        }
        await returning.close()
      }
      expect(positions.size).toBe(2)
      const loserPosition = positions.get(losing.nodeID)
      const winnerPosition = positions.get(winning.nodeID)
      if (loserPosition == null || winnerPosition == null)
        throw new Error('Missing sibling positions')
      expect(loserPosition < winnerPosition).toBe(loserFirst)
      expect(falseStrands).toEqual([])
      expect(falseConfirmations).toEqual([])
      expect(sequenceDerivedVerdicts).toEqual([])
      const successor = await f.invite({ member: f.creator })
      await successor.peer.resync()
      const nextProof = (await successor.stores.stores.anchorStore.load())?.proved
      if (nextProof == null) throw new Error('Missing superseded catch-up successor')
      const returning = await f.open({ identity: bob.identity, snapshot: parentSnapshot })
      await returning.peer.resync()
      expect((await returning.stores.stores.anchorStore.load())?.proved?.nodeID).toBe(
        nextProof.nodeID,
      )
      expect((await returning.outbox.getCommitCursor())?.stranded).not.toBe(true)
      expect(
        returning.notices.filter(
          (notice) => notice.kind === 'forkDetected' || notice.kind === 'superseded',
        ),
      ).toEqual([])
    }
  },
  90000,
)

test.each(['ordinary', 'registry'] as const)(
  'matching saved possession treats a missing chain as rollback before reproof (%s)',
  async (variant) => {
    let missing = false
    let proveCalls = 0
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: {
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing rollback chain')
          return {
            ...hub,
            events: hub.events,
            chain: {
              ...chain,
              info: async (request) => {
                if (missing)
                  throw hubErrorFromCode({
                    code: HUB_ERROR_CODES.nodeUnknown,
                    message: 'Authenticated chain loss',
                  })
                return chain.info(request)
              },
              prove: async (request) => {
                if (missing) proveCalls++
                return chain.prove(request)
              },
            },
          }
        },
      },
    })
    await f.creator.peer.resync()
    const saved = (await f.creator.stores.stores.anchorStore.load())?.proved
    expect(saved).not.toBeNull()
    missing = true
    await expect(f.creator.restart()).rejects.toBeInstanceOf(RollbackSuspectedError)
    expect(proveCalls).toBe(0)
    expect((await f.creator.stores.stores.anchorStore.load())?.proved).toEqual(saved)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'a replaced hub identity cannot consume a held installed lookup (%s)',
  async (variant) => verifyRetiredDeadWatcher({ variant, replaceHub: true }),
)

test.each(['ordinary', 'registry'] as const)(
  'a superseded watcher tick schedules winning catch-up without an action retry (%s)',
  async (variant) => {
    let holdReads = true
    let sawSuperseded = false
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing superseded tick chain')
          const withheld = withholdCommitTraffic(hub)
          return {
            ...hub,
            events: hub.events,
            receive: withheld.receive,
            fetchTopic: (request) =>
              holdReads ? withheld.fetchTopic(request) : hub.fetchTopic(request),
            chain: {
              ...chain,
              info: async (request) => {
                const result = await chain.info(request)
                if (request.nodes?.length === 1 && result.nodes?.[0]?.state === 'superseded')
                  sawSuperseded = true
                return result
              },
            },
          }
        },
      },
    })
    await bob.peer.resync()
    const parent = (await bob.stores.stores.anchorStore.load())?.proved
    const winner = await f.invite({ member: f.creator })
    await winner.peer.resync()
    const child = (await winner.stores.stores.anchorStore.load())?.proved
    if (parent == null || child == null) throw new Error('Missing watched winning edge')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      await bob.peer.resync()
      const chain = f.creator.connection.adapter.chain
      if (chain == null) throw new Error('Missing superseded tick control')
      const info = await chain.info({ chainID: parent.chainID })
      await chain.control({
        statement: encodeSignedHubStatement(
          signHubStatement({
            secretKey: f.controller.secretKey,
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
      holdReads = false
      await vi.advanceTimersByTimeAsync(2000)
      await expect.poll(() => sawSuperseded).toBe(true)
      await expect.poll(() => bob.crypto.epoch()).toBe(winner.crypto.epoch())
      await expect
        .poll(async () => (await bob.stores.stores.anchorStore.load())?.proved?.nodeID)
        .toBe(child.nodeID)
      expect(
        bob.notices.filter(
          (notice) => notice.kind === 'superseded' || notice.kind === 'forkDetected',
        ),
      ).toEqual([])
    } finally {
      await bob.peer.dispose()
      await bob.peer.drained()
      vi.useRealTimers()
    }
  },
)
