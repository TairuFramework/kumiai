import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubFetchTopicParams, HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { commitKeyRotation, restoreGroup } from '@kumiai/mls'
import type { AnchorStore, AppCursorStore, LogHub } from '@kumiai/rpc'
import {
  bindDurableClock,
  commitTopic,
  durableClockOf,
  encodeAppAAD,
  encodeCommitFrame,
  encodeHandshakeFrame,
  FrameEpochError,
  HANDSHAKE_KIND,
  type PendingAppFrame,
  protocolTopic,
  retainedIngressFor,
} from '@kumiai/rpc'
import { createMemoryAppOutbox, createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import type * as CoordinatorModule from '../../rpc/lib/drain-coordinator.js'
import type * as MuxModule from '../../rpc/lib/hub-mux.js'
import { createRegistryAppPublication } from '../src/app-publication.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS } from '../src/mls.js'
import { registryRetainedIngress } from '../src/opened-delivery.js'
import { createRecoveryContinuationPort } from '../src/registry/continuation.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { createRegistryPeer } from '../src/registry-peer.js'
import { retireToSuccessor } from '../src/successor.js'
import { openedDeliveryContext } from './fixtures/ownership-context.js'
import {
  bareTestHandle,
  createRealGroup,
  createTestCompletion,
  persistedTestAccess,
  testGroupMLSDependencies,
} from './fixtures/real-group.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { createTransactionalStore } from './fixtures/transactional-access.js'
import { createVersionedGroupPeerWithControlWalk } from './fixtures/versioned-peer.js'

const { createMemoryAnchorStore } = (await import(
  new URL('../../rpc/test/fixtures/anchor.ts', import.meta.url).href
)) as { createMemoryAnchorStore(): AnchorStore }
const { createMemoryAppCursorStore } = (await import(
  new URL('../../rpc/test/fixtures/app-cursor.ts', import.meta.url).href
)) as { createMemoryAppCursorStore(): AppCursorStore }
const { DurableFakeHub } = (await import(
  new URL('../../rpc/test/fixtures/durable-fake-hub.ts', import.meta.url).href
)) as {
  DurableFakeHub: new () => Omit<LogHub, 'fetchTopic'> & {
    fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult>
    detach(did: string): void
    trim(topicID: string, before: string): void
  }
}
const chat = { 'chat/posted': { type: 'event', retain: 'log', data: { type: 'object' } } } as const

const coordinators = vi.hoisted(() => [] as Array<CoordinatorModule.DrainCoordinator>)
vi.mock('../../rpc/lib/drain-coordinator.js', async (original) => {
  const module = await original<typeof CoordinatorModule>()
  return {
    ...module,
    createDrainCoordinator: (params: Parameters<typeof module.createDrainCoordinator>[0]) => {
      const coordinator = module.createDrainCoordinator(params)
      coordinators.push(coordinator)
      return coordinator
    },
  }
})

const muxes = vi.hoisted(() => [] as Array<MuxModule.HubMux>)
vi.mock('../../rpc/lib/hub-mux.js', async (original) => {
  const module = await original<typeof MuxModule>()
  return {
    ...module,
    createHubMux: (params: MuxModule.HubMuxParams) => {
      const mux = module.createHubMux(params)
      muxes.push(mux)
      return mux
    },
  }
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
})

class DrainHub extends DurableFakeHub {
  appTopic: string | undefined
  fail = false
  override async fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult> {
    if (this.fail && params.topicID === this.appTopic) throw new Error('retained log unavailable')
    return super.fetchTopic(params)
  }
}
async function portable(retention: number) {
  const group = await createRealGroup(1, `retention:${crypto.randomUUID()}`)
  for (const member of [group.committer, ...group.members])
    member.handle = await restoreGroup({
      state: structuredClone(member.handle.state),
      credential: member.handle.credential,
      ledgerEntries: member.handle.ledgerTokens,
      options: {
        keyRetention: { retainKeysForEpochs: retention },
        resolveLedgerEntries: member.slot.resolve,
      },
    })
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing receiver')
  const store = createTransactionalStore(member.handle)
  const access = persistedTestAccess(
    {
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    },
    store,
  )
  const clock = Reflect.get(access, durableClockOf)
  const hub = new DrainHub()
  const seen = vi.fn()
  const anchorStore = bindDurableClock(clock, createMemoryAnchorStore())
  const cursors = bindDurableClock(clock, createMemoryAppCursorStore())
  const pending = bindDurableClock(clock, {
    ...store.drain,
    abandon: store.abandon,
    persistOpened: async (state: Uint8Array, record: PendingAppFrame) =>
      store.save(store.snapshot().revision, state, member.handle.ledgerTokens, record),
    list: async () => [...store.records.values()],
    complete: store.complete,
  })
  const build = () => {
    const cryptoPort = createGroupCrypto({ access, pending })
    const mls = createGroupMLS({
      ...testGroupMLSDependencies(access, store.control),
      identity: member.identity,
      entrySlot: member.slot,
    })
    const result = createVersionedGroupPeerWithControlWalk({
      hub,
      sourceWire: createMemorySourceWire(),
      crypto: cryptoPort,
      mls,
      localDID: member.identity.id,
      protocols: { chat },
      handlers: { chat: { 'chat/posted': seen } },
      completion: createTestCompletion(store.control.key, cryptoPort.pending),
      openedDeliveryContext,
      control: store.control,
      anchorStore,
      appCursorStore: cursors,
      appOutbox: bindDurableClock(
        clock,
        createMemoryAppOutbox({ key: store.control.key, snapshot: () => null }),
      ),
      appOutboxLimit: 4,
      appPublication: bindDurableClock(clock, {
        assertRoot: () => {},
        snapshot: async () => null,
        prepare: async () => {
          throw new Error('No app publication')
        },
      }),
      validation: createControlValidationPort({
        identity: member.identity,
        options: { keyRetention: { retainKeysForEpochs: retention } },
        restoreCandidate: async () => {
          throw new Error('No own candidate')
        },
      }),
      readEvidence: () => store.readEvidence(),
      prepareBuild: bindDurableClock(clock, async () => {
        throw new Error('No own build')
      }),
      adopt: bindDurableClock(clock, async () => {
        throw new Error('No own adoption')
      }),
      deliverWelcome: async () => {},
      onReceiveEnded: () => {},
    })
    cleanups.push(async () => {
      await result.peer.dispose()
      await result.peer.drained()
    })
    return {
      ...result,
      crypto: cryptoPort,
      mls,
      mux: muxes.at(-1),
      coordinator: coordinators.at(-1),
    }
  }
  const first = build()
  await first.peer.replay()
  const secret = await first.crypto.exportSecret({ label: 'kumiai/app-topic/v1' })
  const epoch = first.crypto.epoch()
  const topicID = protocolTopic({ secret: secret.secret, epoch, protocol: 'chat' })
  hub.appTopic = topicID
  const controlTopic = commitTopic(await first.mls.exportRecoverySecret())
  const authorAccess = {
    handle: () => group.committer.handle,
    adopt: (next: typeof member.handle) => {
      group.committer.handle = next
    },
  }
  const append = async (text: string) => {
    const author = createGroupCrypto({
      access: (await import('./fixtures/real-group.js')).testHandleAccess(authorAccess),
    })
    return hub.publish({
      topicID,
      senderDID: group.committer.identity.id,
      retain: 'log',
      payload: await author.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      }),
    })
  }
  const rotate = async () => {
    const rotated = await commitKeyRotation(await bareTestHandle(group.committer.handle))
    group.committer.handle = rotated.newGroup
    await hub.publish({
      topicID: controlTopic,
      senderDID: group.committer.identity.id,
      retain: 'log',
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: rotated.commitMessage,
          sealedEntries: new Uint8Array(),
        }),
      }),
    })
  }
  return {
    group,
    member,
    store,
    access,
    clock,
    hub,
    seen,
    first,
    build,
    topicID,
    append,
    rotate,
    epoch,
  }
}

for (const retention of [1, 2, 4, 32])
  test(`backlog across R+N commits is staged and delivered; yield lands exactly at e+R+1 (R=${retention})`, async () => {
    const f = await portable(retention)
    f.hub.detach(f.member.identity.id)
    f.hub.fail = true
    for (let index = 0; index < retention + 3; index++) {
      await f.append(`frame ${index}`)
      await f.rotate()
      await f.first.controlWalk.reconcileCommitPrefix()
    }
    expect(f.first.crypto.epoch()).toBe(f.epoch + retention)
    expect(f.seen).not.toHaveBeenCalled()
    await expect(f.first.peer.outcomes()).resolves.toBeDefined()
    const opened = vi.spyOn(f.first.crypto, 'unwrap')
    f.hub.fail = false
    await f.first.peer.retryAppDelivery()
    await vi.waitFor(() => expect(f.seen).toHaveBeenCalledTimes(retention + 3), { timeout: 15000 })
    await vi.waitFor(() => expect(f.first.crypto.epoch()).toBe(f.epoch + retention + 3), {
      timeout: 15000,
    })
    for (const result of opened.mock.results) {
      if (result.type === 'throw') throw result.value
      try {
        expect(await result.value).toBeDefined()
      } catch (error) {
        if (error instanceof FrameEpochError)
          expect(error.frameEpoch).toBeGreaterThan(error.handleEpoch)
        else
          expect(error).toMatchObject({
            name: 'ValidationError',
            message: 'Desired gen in the past',
          })
      }
    }
    expect(f.seen.mock.calls.map(([event]) => event.data.text)).toEqual(
      Array.from({ length: retention + 3 }, (_, index) => `frame ${index}`),
    )
  }, 60000)

test('a reconstructed peer becomes ready while its startup drain is pending', async () => {
  const f = await portable(1)
  f.hub.detach(f.member.identity.id)
  f.hub.fail = true
  await f.append('startup retained')
  for (let index = 0; index < 4; index++) {
    await f.rotate()
    await f.first.controlWalk.reconcileCommitPrefix()
  }
  expect(f.first.crypto.epoch()).toBe(f.epoch + 1)
  await f.first.peer.dispose()
  const replacement = f.build()
  let ready = false
  const outcomes = replacement.peer.outcomes().then(() => {
    ready = true
  })
  await vi.waitFor(() => expect(ready).toBe(true))
  await outcomes
  expect(f.seen).not.toHaveBeenCalled()
  expect(replacement.crypto.epoch()).toBe(f.epoch + 1)
  f.hub.fail = false
  await replacement.peer.retryAppDelivery()
  await vi.waitFor(() =>
    expect(f.seen).toHaveBeenCalledWith(
      expect.objectContaining({ data: { text: 'startup retained' } }),
    ),
  )
  await vi.waitFor(() => expect(replacement.crypto.epoch()).toBe(f.epoch + 4))
})

test('portable reconstruction over the same clock inherits retained bytes through fresh crypto and host facades', async () => {
  const f = await portable(1)
  await f.append('pruned but held')
  const page = await f.hub.fetchTopic({ subscriberDID: f.member.identity.id, topicID: f.topicID })
  const message = page.messages.at(-1)
  if (message === undefined) throw new Error('Missing retained frame')
  const holder = retainedIngressFor(f.clock)
  holder.add({ topicID: f.topicID, logPosition: message.sequenceID, bytes: message.payload })
  await f.first.peer.dispose()
  await f.first.peer.drained()
  f.hub.fail = true
  const second = f.build()
  await second.peer.replay()
  expect(second.crypto).not.toBe(f.first.crypto)
  await f.rotate()
  await f.rotate()
  await second.controlWalk.reconcileCommitPrefix()
  await vi.waitFor(() => expect(f.store.records.size + f.seen.mock.calls.length).toBeGreaterThan(0))
  await vi.waitFor(() => expect(holder.entries()).toEqual([]))
})

test('a different store clock, or a different registry, does not share a holder', () => {
  const clock = { current: () => 0 }
  expect(retainedIngressFor(clock)).toBe(retainedIngressFor(clock))
  expect(retainedIngressFor({ current: () => 0 })).not.toBe(retainedIngressFor(clock))
  const registry = {}
  const key = { groupID: 'registry:group', incarnation: 1 }
  expect(registryRetainedIngress(registry, key)).toBe(registryRetainedIngress(registry, { ...key }))
  expect(registryRetainedIngress({}, key)).not.toBe(registryRetainedIngress(registry, key))
})

test.each(['cancelled', 'oversized'] as const)(
  'failed-observation %s bytes survive hub pruning through fresh portable crypto and peers',
  async (responseKind) => {
    const f = await portable(1)
    f.hub.detach(f.member.identity.id)
    await f.append('one')
    await f.append('two')
    const mux = f.first.mux
    if (mux === undefined) throw new Error('Missing real mux')
    const page = await f.hub.fetchTopic({ subscriberDID: f.member.identity.id, topicID: f.topicID })
    expect(page.messages).toHaveLength(2)
    const raw = defer<HubFetchTopicResult>()
    const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => raw.promise)
    mux.observeIngress(() => {
      throw new Error('controlled observer failed')
    })
    const controller = new AbortController()
    const request = mux.fetchTopic({ topicID: f.topicID, signal: controller.signal, limit: 1 })
    if (responseKind === 'cancelled') controller.abort()
    raw.resolve(page)
    await request.catch(() => {})
    const holder = retainedIngressFor(f.clock)
    await vi.waitFor(() => expect(holder.entries()).toHaveLength(2))
    expect(mux.observing()).toBe(false)
    f.hub.trim(f.topicID, '999999999999')
    fetch.mockRestore()
    await f.first.peer.dispose()
    await f.first.peer.drained()
    const second = f.build()
    await second.peer.replay()
    await f.rotate()
    await f.rotate()
    await second.controlWalk.reconcileCommitPrefix()
    await vi.waitFor(() => expect(f.seen).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(holder.entries()).toHaveLength(0))
    await vi.waitFor(() => expect(second.crypto.epoch()).toBe(f.epoch + 2))
  },
)

async function registryFixture() {
  const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 1, {
    backgroundMaintenance: 'gated',
    options: { keyRetention: { retainKeysForEpochs: 1 } },
  })
  cleanups.push(group.close)
  const fixture = group.fixture()
  const ports = fixture.device.groups.ports(group.key)
  const hub = new DrainHub()
  const seen = vi.fn()
  const build = async (
    resolveTarget?: Parameters<typeof createRegistryPeer>[0]['resolveTarget'],
  ) => {
    let inner: ReturnType<typeof createVersionedGroupPeerWithControlWalk> | undefined
    const owner = await createRegistryPeer({
      registry: fixture.registry,
      key: group.key,
      resolveTarget,
      recovery: fixture.environment,
      target: { targetID: 'retained:registry', topicID: 'retained:commits' },
      continuation: createRecoveryContinuationPort({
        registry: fixture.registry,
        persistence: fixture.device.groups,
      }),
      createMLS: () =>
        createRegistryGroupMLS({
          registry: fixture.registry,
          key: group.key,
          recovery: fixture.environment,
          target: { targetID: 'retained:registry', topicID: 'retained:commits' },
          identity: fixture.identity,
          entrySlot:
            group.group.members[0]?.slot ??
            (() => {
              throw new Error('Missing entry slot')
            })(),
        }),
      createPeer: async (_key, options) => {
        inner = createVersionedGroupPeerWithControlWalk({
          ...options,
          hub,
          crypto: group.receiver(),
          localDID: fixture.identity.id,
          protocols: { chat },
          handlers: { chat: { 'chat/posted': seen } },
          control: ports.control,
          anchorStore: ports.anchor,
          appCursorStore: ports.cursor,
          appOutbox: ports.outbox,
          appOutboxLimit: 4,
          appPublication: createRegistryAppPublication(group.access()),
          validation: createControlValidationPort({
            access: group.access(),
            identity: fixture.identity,
            options: fixture.environment.options,
            restoreCandidate: async () => {
              throw new Error('No candidate')
            },
          }),
          readEvidence: () => fixture.device.groups.readEvidence(group.key),
          prepareBuild: bindDurableClock(Reflect.get(group.access(), durableClockOf), async () => {
            throw new Error('No own build')
          }),
          adopt: bindDurableClock(Reflect.get(group.access(), durableClockOf), async () => {
            throw new Error('No own adoption')
          }),
          deliverWelcome: async () => {},
        })
        return inner.peer
      },
      onReceiveEnded: () => {},
    })
    cleanups.push(async () => {
      owner.dispose()
      await owner.drained()
    })
    await owner.ready
    if (inner === undefined) throw new Error('Missing registry inner peer')
    await inner.peer.replay()
    return { owner, inner, mux: muxes.at(-1), coordinator: coordinators.at(-1) }
  }
  return { group, fixture, ports, hub, seen, build }
}

test.each(['cancelled', 'oversized'] as const)(
  'registry replacements inherit failed-observation %s bytes after hub pruning',
  async (responseKind) => {
    const f = await registryFixture()
    const first = await f.build()
    const reader = f.group.receiver()
    const exported = await reader.exportSecret({ label: 'kumiai/app-topic/v1' })
    const topicID = protocolTopic({
      secret: exported.secret,
      epoch: exported.epoch,
      protocol: 'chat',
    })
    f.hub.appTopic = topicID
    f.hub.detach(f.fixture.identity.id)
    for (const text of ['one', 'two'])
      await f.hub.publish({
        topicID,
        senderDID: f.group.sender.identity.id,
        retain: 'log',
        payload: await f.group.sender.handle.encrypt({
          plaintext: encodeEventFrame({ prc: 'chat/posted', data: { text } }),
          aad: encodeAppAAD({ topicID, intent: 'log' }),
        }),
      })
    const page = await f.hub.fetchTopic({ subscriberDID: f.fixture.identity.id, topicID })
    expect(page.messages).toHaveLength(2)
    const raw = defer<HubFetchTopicResult>()
    const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => raw.promise)
    const mux = first.mux
    if (mux === undefined) throw new Error('Missing registry mux')
    mux.observeIngress(() => {
      throw new Error('observer failed')
    })
    const abort = new AbortController()
    const request = mux.fetchTopic({ topicID, limit: 1, signal: abort.signal })
    if (responseKind === 'cancelled') abort.abort()
    raw.resolve(page)
    await request.catch(() => {})
    const holder = registryRetainedIngress(f.fixture.registry, f.group.key)
    await vi.waitFor(() => expect(holder.entries()).toHaveLength(2))
    f.hub.trim(topicID, '999999999999')
    fetch.mockRestore()
    first.owner.dispose()
    await first.owner.drained()
    const second = await f.build()
    for (let index = 0; index < 2; index++) {
      const commit = await f.group.prepareCommit()
      const mls = await createRegistryGroupMLS({
        registry: f.fixture.registry,
        key: f.group.key,
        recovery: f.fixture.environment,
        target: { targetID: 'retained:registry', topicID: 'retained:commits' },
        identity: f.fixture.identity,
        entrySlot:
          f.group.group.members[0]?.slot ??
          (() => {
            throw new Error('Missing entry slot')
          })(),
      })
      await f.hub.publish({
        topicID: commitTopic(await mls.exportRecoverySecret()),
        senderDID: f.group.sender.identity.id,
        retain: 'log',
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
        }),
      })
      await second.inner.controlWalk.reconcileCommitPrefix()
    }
    await vi.waitFor(() => expect(f.seen).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(holder.entries()).toHaveLength(0))
  },
)

for (const retention of [1, 2, 4, 32])
  test(`receive lane ends after admission: no writes across retries, new peer adopts (R=${retention})`, async () => {
    const f = await portable(retention)
    f.hub.detach(f.member.identity.id)
    for (let index = 0; index < retention; index++) {
      await f.rotate()
      await f.first.controlWalk.reconcileCommitPrefix()
    }
    const before = f.store.snapshot().revision
    const writes = vi.fn()
    const save = f.store.save
    vi.spyOn(f.store, 'save').mockImplementation(async (...args) => {
      await save(...args)
      writes()
    })
    const process = f.first.mls.processCommit
    const validations = vi.fn()
    const issued = vi.fn()
    let ended = false
    vi.spyOn(f.first.mls, 'processCommit').mockImplementation((input) => {
      const admission = input.admission
      if (admission === undefined) throw new Error('Missing real peer admission')
      return process({
        ...input,
        admission: {
          admit: (report) => {
            const token = admission.admit(report)
            if (token !== null) issued(token)
            if (token !== null && !ended) {
              ended = true
              void f.first.mux?.dispose()
            }
            return token
          },
          validate: (token, context) => {
            const valid = admission.validate(token, context)
            validations(valid)
            return valid
          },
        },
      })
    })
    vi.useFakeTimers()
    try {
      await f.rotate()
      await f.first.controlWalk.reconcileCommitPrefix()
      await vi.waitFor(() => expect(validations).toHaveBeenCalledWith(false))
      expect(issued).toHaveBeenCalledTimes(1)
      issued.mockClear()
      for (const delay of [100, 200, 400]) {
        await vi.advanceTimersByTimeAsync(delay)
        expect(writes).not.toHaveBeenCalled()
        expect(issued).not.toHaveBeenCalled()
        expect(f.store.snapshot().revision).toBe(before)
      }
      await f.first.peer.dispose()
      await f.first.peer.drained()
      const second = f.build()
      await second.peer.replay()
      await vi.waitFor(() => expect(second.crypto.epoch()).toBe(f.epoch + retention + 1))
    } finally {
      vi.useRealTimers()
    }
  }, 30000)

test.each(['new', 'duplicate'] as const)(
  'late portable predecessor %s response after replacement admission causes fence-retry, stages retained bytes and retries',
  async (kind) => {
    const f = await portable(1)
    f.hub.detach(f.member.identity.id)
    await f.append('late predecessor response')
    const page = await f.hub.fetchTopic({ subscriberDID: f.member.identity.id, topicID: f.topicID })
    const raw = defer<HubFetchTopicResult>()
    const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => raw.promise)
    const mux = f.first.mux
    if (mux === undefined) throw new Error('Missing predecessor mux')
    mux.observeIngress(() => {
      throw new Error('predecessor observer failed')
    })
    const controller = new AbortController()
    const pending = mux.fetchTopic({ topicID: f.topicID, limit: 1, signal: controller.signal })
    controller.abort()
    await pending.catch(() => {})
    f.hub.trim(f.topicID, '999999999999')
    fetch.mockRestore()
    await f.first.peer.dispose()
    await f.first.peer.drained()
    const holder = retainedIngressFor(f.clock)
    if (kind === 'duplicate') {
      for (const message of page.messages)
        holder.add({ topicID: f.topicID, logPosition: message.sequenceID, bytes: message.payload })
    }
    const second = f.build()
    await second.peer.replay()
    await f.rotate()
    await second.controlWalk.reconcileCommitPrefix()
    const coordinator = second.coordinator
    if (coordinator === undefined) throw new Error('Missing replacement coordinator')
    const context = coordinator.context()
    const admit = context.admit
    let admitted = false
    let selected: Parameters<typeof admit>[0] | undefined
    vi.spyOn(context, 'admit').mockImplementation((report) => {
      const token = admit(report)
      if (token !== null) {
        admitted = true
        selected = report
      }
      return token
    })
    const validate = context.validate
    const refused = vi.fn()
    vi.spyOn(context, 'validate').mockImplementation((token, scope) => {
      const result = validate(token, scope)
      if (!result && token.durable.retainedIngress !== holder.version()) {
        if (kind === 'duplicate') {
          if (selected === undefined) throw new Error('Missing selected report')
          const fresh = admit(selected)
          expect(fresh).toEqual({
            ...token,
            durable: { ...token.durable, retainedIngress: holder.version() },
          })
        }
        refused()
      }
      return result
    })
    let fulfilled = false
    f.store.beforeWrite = async () => {
      if (!admitted || fulfilled) return
      fulfilled = true
      const version = holder.version()
      raw.resolve(page)
      await vi.waitFor(() => expect(holder.version()).toBeGreaterThan(version))
    }
    await f.rotate()
    await second.controlWalk.reconcileCommitPrefix()
    await vi.waitFor(() => expect(refused).toHaveBeenCalled())
    await vi.waitFor(() => expect(f.seen).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(holder.entries()).toHaveLength(0))
    await vi.waitFor(() => expect(second.crypto.epoch()).toBe(f.epoch + 2))
  },
)

test('late registry predecessor response refuses replacement submission in phase 1 and retries from retained bytes', async () => {
  const f = await registryFixture()
  const first = await f.build()
  const reader = f.group.receiver()
  const exported = await reader.exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({
    secret: exported.secret,
    epoch: exported.epoch,
    protocol: 'chat',
  })
  f.hub.detach(f.fixture.identity.id)
  await f.hub.publish({
    topicID,
    senderDID: f.group.sender.identity.id,
    retain: 'log',
    payload: await f.group.sender.handle.encrypt({
      plaintext: encodeEventFrame({ prc: 'chat/posted', data: { text: 'late registry frame' } }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    }),
  })
  const page = await f.hub.fetchTopic({ topicID, subscriberDID: f.fixture.identity.id })
  const raw = defer<HubFetchTopicResult>()
  const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => raw.promise)
  const mux = first.mux
  if (mux === undefined) throw new Error('Missing predecessor mux')
  mux.observeIngress(() => {
    throw new Error('predecessor observer failed')
  })
  const abort = new AbortController()
  const request = mux.fetchTopic({ topicID, limit: 1, signal: abort.signal })
  abort.abort()
  await request.catch(() => {})
  f.hub.trim(topicID, '999999999999')
  fetch.mockRestore()
  first.owner.dispose()
  await first.owner.drained()
  await f.build()
  const coordinator = coordinators.at(-1)
  if (coordinator === undefined) throw new Error('Missing replacement coordinator')
  const slot = f.group.group.members[0]?.slot
  if (slot === undefined) throw new Error('Missing local entry slot')
  const mls = await createRegistryGroupMLS({
    registry: f.fixture.registry,
    key: f.group.key,
    recovery: f.fixture.environment,
    target: { targetID: 'retained:registry', topicID: 'retained:commits' },
    identity: f.fixture.identity,
    entrySlot: slot,
  })
  const admission = coordinator.context()
  expect(
    await mls.processCommit({ commit: await f.group.prepareCommit(), context: {}, admission }),
  ).toMatchObject({ applied: true })
  const commit = await f.group.prepareCommit()
  const selected = await mls.processCommit({ commit, context: {}, admission })
  expect(selected).toMatchObject({ prerequisite: { kind: 'app-drain' } })
  if (selected.prerequisite === undefined) throw new Error('Missing eviction report')
  const report = selected.prerequisite.report
  coordinator.yielded(coordinator.selectCandidate('control', report))
  await vi.waitFor(() => expect(admission.admit(report)).not.toBeNull())
  const holder = registryRetainedIngress(f.fixture.registry, f.group.key)
  const version = holder.version()
  f.fixture.onPhase('effects', async () => {
    raw.resolve(page)
    await vi.waitFor(() => expect(holder.version()).toBeGreaterThan(version))
  })
  const epoch = await mls.readEpoch()
  expect(await mls.processCommit({ commit, context: {}, admission })).toMatchObject({
    prerequisite: { kind: 'app-drain' },
  })
  expect(await mls.readEpoch()).toBe(epoch)
  coordinator.yielded(coordinator.selectCandidate('control', report))
  await vi.waitFor(() => expect(f.seen).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => expect(holder.entries()).toHaveLength(0))
  await vi.waitFor(() => expect(admission.admit(report)).not.toBeNull())
  expect(await mls.processCommit({ commit, context: {}, admission })).toMatchObject({
    applied: true,
  })
})

for (const kind of ['portable', 'registry'] as const)
  test(`aggregate intake stays bounded across three actual ${kind} replacements with unresolved predecessor fetches`, async () => {
    const portableGroup = kind === 'portable' ? await portable(1) : undefined
    const managed = kind === 'registry' ? await registryFixture() : undefined
    const registryFirst = managed === undefined ? undefined : await managed.build()
    const initial = portableGroup?.first ?? registryFirst
    if (initial === undefined || initial.mux === undefined || initial.coordinator === undefined)
      throw new Error('Missing source peer')
    const hub = portableGroup?.hub ?? managed?.hub
    const key = portableGroup?.store.control.key ?? managed?.group.key
    const holder =
      portableGroup === undefined
        ? managed === undefined
          ? undefined
          : registryRetainedIngress(managed.fixture.registry, managed.group.key)
        : retainedIngressFor(portableGroup.clock)
    if (hub === undefined || key === undefined || holder === undefined)
      throw new Error('Missing source owner')
    const epoch = portableGroup?.epoch ?? managed?.group.receiver().epoch()
    if (epoch === undefined) throw new Error('Missing epoch')
    const topicID =
      portableGroup?.topicID ??
      (await (async () => {
        const secret = await managed?.group
          .receiver()
          .exportSecret({ label: 'kumiai/app-topic/v1' })
        if (secret === undefined) throw new Error('Missing topic secret')
        return protocolTopic({ secret: secret.secret, epoch: secret.epoch, protocol: 'chat' })
      })())
    const report = {
      key,
      lifecycleGeneration: 0,
      transition: 'bounded:source',
      path: 'received' as const,
      fromEpoch: epoch,
      toEpoch: epoch + 1,
      removal: false,
      evicted: [epoch],
    }
    const raw = defer<HubFetchTopicResult>()
    const fetch = hub.fetchTopic.bind(hub)
    const gated = vi
      .spyOn(hub, 'fetchTopic')
      .mockImplementation((request) => (request.topicID === topicID ? raw.promise : fetch(request)))
    initial.coordinator.yielded(initial.coordinator.selectCandidate('control', report))
    await vi.waitFor(() => expect(initial.mux?.outstandingAppRequests()).toHaveLength(1))
    const abort = new AbortController()
    const secondFetch = initial.mux.fetchTopic({ topicID, limit: 1, signal: abort.signal })
    abort.abort()
    await secondFetch.catch(() => {})
    expect(initial.mux.outstandingAppRequests()).toHaveLength(2)
    expect(holder.budget.reserve()).toBeNull()
    expect(holder.budget.bytes()).toBeLessThanOrEqual(16 * 1024 * 1024 + 786432)
    let coordinator = initial.coordinator
    for (let replacement = 0; replacement < 3; replacement++) {
      let closeReplacement: (() => Promise<void>) | undefined
      if (portableGroup !== undefined) {
        if (replacement === 0) {
          await portableGroup.first.peer.dispose()
          await portableGroup.first.peer.drained()
        }
        coordinator.dispose()
        const next = portableGroup.build()
        await next.peer.replay()
        if (next.coordinator === undefined) throw new Error('Missing portable coordinator')
        coordinator = next.coordinator
        if (replacement < 2)
          closeReplacement = async () => {
            await next.peer.dispose()
            await next.peer.drained()
          }
      } else if (managed !== undefined) {
        if (replacement === 0) {
          registryFirst?.owner.dispose()
          await registryFirst?.owner.drained()
        }
        coordinator.dispose()
        const next = await managed.build()
        if (next.coordinator === undefined) throw new Error('Missing registry coordinator')
        coordinator = next.coordinator
        if (replacement < 2)
          closeReplacement = async () => {
            next.owner.dispose()
            await next.owner.drained()
          }
      }
      coordinator.yielded(coordinator.selectCandidate('control', report))
      expect(holder.budget.reserve()).toBeNull()
      expect(holder.budget.bytes()).toBeLessThanOrEqual(16 * 1024 * 1024 + 786432)
      await closeReplacement?.()
    }
    gated.mockRestore()
    raw.resolve({ messages: [], head: null, oldest: null, gap: false })
    await vi.waitFor(() => expect(holder.budget.bytes()).toBe(0))
    coordinator.retryNow()
    await vi.waitFor(() => expect(coordinator.context().admit(report)).not.toBeNull())
  }, 30000)

test('managed whole-attempt refusal immediately yields to the drain before the buffered retry timer', async () => {
  const f = await registryFixture()
  const running = await f.build()
  const coordinator = running.coordinator
  if (coordinator === undefined) throw new Error('Missing managed coordinator')
  const secret = await f.group.receiver().exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({ secret: secret.secret, epoch: secret.epoch, protocol: 'chat' })
  f.hub.detach(f.fixture.identity.id)
  await f.hub.publish({
    topicID,
    senderDID: f.group.sender.identity.id,
    retain: 'log',
    payload: await f.group.sender.handle.encrypt({
      plaintext: encodeEventFrame({ prc: 'chat/posted', data: { text: 'fenced managed frame' } }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    }),
  })
  const page = await f.hub.fetchTopic({ topicID, subscriberDID: f.fixture.identity.id })
  const frame = page.messages[0]
  if (frame === undefined) throw new Error('Missing managed frame')
  f.hub.trim(topicID, '999999999999')
  const holder = registryRetainedIngress(f.fixture.registry, f.group.key)
  const context = coordinator.context()
  const admit = context.admit
  const stalled = defer<HubFetchTopicResult>()
  let injected = false
  vi.spyOn(context, 'admit').mockImplementation((report) => {
    const token = admit(report)
    if (token !== null && !injected) {
      injected = true
      holder.add({ topicID, logPosition: frame.sequenceID, bytes: frame.payload })
    }
    return token
  })
  const fetch = f.hub.fetchTopic.bind(f.hub)
  vi.spyOn(f.hub, 'fetchTopic').mockImplementation((request) =>
    injected && request.topicID === topicID ? stalled.promise : fetch(request),
  )
  const slot = f.group.group.members[0]?.slot
  if (slot === undefined) throw new Error('Missing local entry slot')
  const mls = await createRegistryGroupMLS({
    registry: f.fixture.registry,
    key: f.group.key,
    recovery: f.fixture.environment,
    target: { targetID: 'retained:registry', topicID: 'retained:commits' },
    identity: f.fixture.identity,
    entrySlot: slot,
  })
  const controlTopic = commitTopic(await mls.exportRecoverySecret())
  const walks: Array<Promise<unknown>> = []
  try {
    for (let index = 0; index < 2; index++) {
      const commit = await f.group.prepareCommit()
      await f.hub.publish({
        topicID: controlTopic,
        senderDID: f.group.sender.identity.id,
        retain: 'log',
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
        }),
      })
      let returned = false
      const walking = running.inner.controlWalk.reconcileCommitPrefix().finally(() => {
        returned = true
      })
      walks.push(walking)
      void walking.catch(() => {})
      if (index === 1)
        await vi.waitFor(
          () =>
            expect(
              returned,
              'the managed walk releases its turn while app drainage is pending',
            ).toBe(true),
          { timeout: 200, interval: 10 },
        )
      await walking
    }
    await vi.waitFor(() => expect(injected).toBe(true))
    await vi.waitFor(() => expect(coordinator.detail()?.attempts ?? 0).toBeGreaterThan(1), {
      timeout: 200,
      interval: 10,
    })
    expect(f.group.receiver().epoch()).toBe(secret.epoch + 1)
    stalled.resolve({ messages: [], head: frame.sequenceID, oldest: null, gap: true })
    await vi.waitFor(() => expect(f.group.receiver().epoch()).toBe(secret.epoch + 2))
    await vi.waitFor(() => expect(f.seen).toHaveBeenCalledTimes(1))
  } finally {
    stalled.resolve({ messages: [], head: frame.sequenceID, oldest: null, gap: true })
    await Promise.allSettled(walks)
    vi.useRealTimers()
  }
})

for (const action of ['manual-recovery', 'successor'] as const) {
  test(`${action} entry continues after exemption-based adoption`, async () => {
    const f = await registryFixture()
    const entered = defer<void>()
    const release = defer<void>()
    const running = await f.build(async () => {
      entered.resolve()
      await release.promise
      return {
        id: 'manual-after-adoption',
        hub: f.hub,
        commitTopicID: 'manual-after-adoption-commits',
      }
    })
    cleanups.push(async () => {
      release.resolve()
    })
    const coordinator = running.coordinator
    if (coordinator === undefined) throw new Error('Missing coordinator')
    const adoption = await f.group.prepareAppDrainAdoption()
    const epoch = f.group.access().epoch()
    const report = {
      key: f.group.key,
      lifecycleGeneration: 0,
      transition: adoption.transition,
      path: 'received' as const,
      fromEpoch: epoch,
      toEpoch: epoch + 1,
      removal: false,
      evicted: [epoch],
    }
    vi.spyOn(f.hub, 'fetchTopic').mockRejectedValue(new Error('offline'))
    const context = coordinator.context()
    expect(context.admit(report)).toBeNull()
    coordinator.yielded(coordinator.selectCandidate('control', report))
    await running.owner.skipAppDrain({ unknownExtent: true })
    const token = context.admit(report)
    expect(token?.basis).toBe('exemption')
    if (token === null) throw new Error('Missing token')
    expect(context.validate(token, { startVersion: () => token.durable.writeVersion })).toBe(true)
    await adoption.adopt()
    expect(await f.group.access().pending.exemptions(f.group.key)).toEqual([])
    const before = await running.owner.listAppDrainNotices()
    expect(before).toHaveLength(1)
    if (action === 'successor') {
      const successor = await f.fixture.registry.seed(
        await f.fixture.makeHandle(0, 'after-adoption-successor'),
        { packageUse: null },
      )
      await expect(
        retireToSuccessor({
          registry: f.fixture.registry,
          persistence: f.fixture.device.groups,
          source: f.group.key,
          successor,
        }),
      ).resolves.toEqual(successor)
      expect(
        (await f.fixture.device.groups.load(f.group.key.groupID))?.activeIncarnation,
      ).toBeNull()
      expect(await running.owner.listAppDrainNotices()).toEqual(before)
    } else {
      const record = await f.fixture.manualRecovery().authoriseManualRecovery(f.group.key, {
        mode: 'resync',
        targetID: 'manual-after-adoption',
        commitTopicID: 'manual-after-adoption-commits',
        allowOpenFork: false,
      })
      const recovery = running.owner.runManualRecovery(record)
      void recovery.catch(() => {})
      await vi.waitFor(() => expect(running.owner.status()).toMatchObject({ kind: 'switching' }))
      await entered.promise
      expect(await running.owner.listAppDrainNotices()).toEqual(before)
      running.owner.dispose()
      await expect(recovery).rejects.toThrow('disposed')
      release.resolve()
    }
  })
}
