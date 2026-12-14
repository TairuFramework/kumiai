import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  createHubLike,
  createPeerScopedHubView,
  createSenderScopedHubView,
  HubClient,
  HubStoreChangedError,
} from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubFetchTopicParams, LogHub } from '@kumiai/hub-tunnel'
import {
  commitInvite,
  commitLedgerEntries,
  type GroupHandle,
  ledgerEntryDigest,
  mergeReceiveState,
  ROLE_ENTRY_TYPE,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import {
  APP_TOPIC_LABEL,
  type CommitJournal,
  createGroupPeer,
  decodeCommitFrame,
  decodeHandshakeFrame,
  type JournalEntry,
  type PendingAppFrame,
  protocolTopic,
} from '@kumiai/rpc'
import { createMemoryPeerStoresFixture, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createEntryBodies,
  createFoundingGroup,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  decodeJournal,
  encodeJournal,
  joinFromWelcome,
  mintInvite,
} from './app-lane-e2e.js'
import { createActivationHost, type SourceAssociation } from './fixtures/activation-host.js'
import { createWireHub } from './log-hub-over-wire.js'

const originalSource = { logSource: 'loopback:A' }
const nextSource = { logSource: 'loopback:B' }
const groupID = 'source-owner'
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

function metadata() {
  const values = new Map<string, Uint8Array>()
  let fault: { landed: boolean } | undefined
  let unreadable = false
  const events: Array<string> = []
  const backing = {
    read: async (key: string) => {
      if (unreadable) throw new Error('inspection unavailable')
      events.push('inspect')
      return values.get(key)?.slice() ?? null
    },
    write: async ({ key, value }: { key: string; value: Uint8Array }) => {
      const rejected = fault
      fault = undefined
      if (rejected == null || rejected.landed) {
        values.set(key, value.slice())
        events.push('association committed')
      }
      if (rejected != null) throw new Error('uncertain ownership write')
    },
  }
  return {
    open: () => createActivationHost(backing),
    events,
    owner: (): SourceAssociation | null => {
      const bytes = [...values.values()][0]
      return bytes == null ? null : JSON.parse(new TextDecoder().decode(bytes)).owner
    },
    reject: (landed: boolean) => {
      fault = { landed }
    },
    unreadable: (value: boolean) => {
      unreadable = value
    },
  }
}

async function peerOn(params: {
  source: SourceAssociation
  hub: LogHub
  cursors?: ReturnType<typeof createMemoryPeerStoresFixture>
  opened?: Array<string>
  member?: { identity: OwnIdentity; group: GroupHandle }
  durable?: boolean
  journal?: CommitJournal
  onAdopt?: () => void
}) {
  const identity = params.member?.identity ?? randomIdentity()
  let group =
    params.member?.group ??
    (await createFoundingGroup({
      creator: identity,
      groupID,
      entrySlot: createLedgerEntrySlot(),
    }))
  const durable = params.durable ?? false
  const stores = params.cursors ?? createMemoryPeerStoresFixture()
  const entrySlot = createLedgerEntrySlot()
  entrySlot.install(async (ids) =>
    ids.map((id) => {
      const token = group.ledgerTokens.find((token) => ledgerEntryDigest(token) === id)
      if (token == null) throw new Error('Missing ledger entry')
      return token
    }),
  )
  const access = simpleHandleAccess({
    handle: () => group,
    adopt: (next) => {
      group = next
    },
  })
  const pending = new Map<string, PendingAppFrame>()
  const crypto = createGroupCrypto({
    access,
    pending: durable
      ? {
          persistOpened: async (state, record) => {
            group = await restoreGroupState({
              serialized: mergeReceiveState(serializeGroupState(group), state),
            })
            pending.set(record.frame.id, structuredClone(record))
          },
          list: async () => [...pending.values()],
          complete: async (id) => {
            pending.delete(id)
          },
        }
      : undefined,
  })
  const common = {
    ...params.source,
    hub: params.hub,
    crypto,
    localDID: identity.id,
    protocols: {
      chat: { 'chat/posted': { type: 'event', retain: 'log', data: { type: 'object' } } },
    } as const,
    handlers: {
      chat: {
        'chat/posted': ({ data }: { data: Record<string, unknown> }) => {
          params.opened?.push(String(data.text))
        },
      },
    },
    appCursorStore: stores.stores.appCursorStore,
  }
  const peer = createGroupPeer(
    durable
      ? {
          ...common,
          mls: createGroupMLS({ access, identity, entrySlot }),
          journal: params.journal ?? createMemoryCommitJournal(),
          recoveryJournal: createMemoryRecoveryJournal(),
          anchorStore: stores.stores.anchorStore,
          appOutbox: createMemoryAppOutbox(),
          appOutboxLimit: 128,
          adoptJournalled: async (blob: Uint8Array) => {
            params.onAdopt?.()
            await guardedReplace({
              access,
              next: await restoreGroupState({
                serialized: decodeJournal(blob),
                resolveLedgerEntries: entrySlot.resolve,
              }),
            })
          },
        }
      : common,
  )
  cleanup.push(async () => {
    await peer.dispose()
    await peer.drained()
  })
  return {
    ...peer,
    pendingFrames: async () => [...pending.values()],
    build: async () => {
      const token = await signLedgerEntry({
        identity,
        entry: { type: ROLE_ENTRY_TYPE, groupID, subject: identity.id, value: 'admin' },
      })
      const committed = await commitLedgerEntries({ group, tokens: [token] })
      return {
        commit: committed.commitMessage,
        tokens: committed.carriedTokens,
        bodies: [token],
        kind: 'ledger' as const,
        journal: encodeJournal(committed.newGroup),
        hubWitness: null,
        onDiscarded: () => {},
        onAccepted: async () => {
          await guardedReplace({ access, next: committed.newGroup })
        },
      }
    },
  }
}

async function journalledMember(accepted: boolean) {
  const identity = randomIdentity()
  const group = await createFoundingGroup({
    creator: identity,
    groupID,
    entrySlot: createLedgerEntrySlot(),
  })
  const token = await signLedgerEntry({
    identity,
    entry: { type: ROLE_ENTRY_TYPE, groupID, subject: identity.id, value: 'admin' },
  })
  const committed = await commitLedgerEntries({ group, tokens: [token] })
  const entry: JournalEntry = {
    publishID: 'signed-publication',
    expectedHead: '100',
    epoch: Number(group.epoch),
    ...(accepted ? { acceptedAs: '100' } : {}),
    commit: committed.commitMessage,
    tokens: committed.carriedTokens,
    bodies: [token],
    kind: 'ledger',
    journal: encodeJournal(committed.newGroup),
  }
  return { member: { identity, group }, entry }
}

const emptyHandoff = {
  settleOriginal: async () => {},
  disposeAndDrain: async () => {},
  cleanupRecovery: async () => {},
}

test('source ownership is durable before construction and journal writes', async () => {
  for (const landed of [false, true]) {
    for (const journalKind of ['normal', 'recovery']) {
      const disk = metadata()
      const host = disk.open()
      const journal = createMemoryCommitJournal()
      const recovery = createMemoryRecoveryJournal()
      disk.reject(landed)
      let journalWritesWhileUncertain = 0
      let peerConstructionIndex = -1
      const construct = async () => {
        const source = await host.source({ groupID, requested: originalSource, anchored: false })
        disk.events.push('construct')
        peerConstructionIndex = disk.events.length - 1
        const wire = createWireHub()
        cleanup.push(wire.dispose)
        const peer = await peerOn({
          durable: true,
          journal,
          source,
          hub: wire.connect(randomIdentity()),
        })
        if (journalKind === 'normal') {
          await peer.commit({ build: peer.build })
        } else {
          await recovery.put({
            publishID: 'recovery',
            identity: new Uint8Array([3]),
            content: new Uint8Array([4]),
          })
        }
        journalWritesWhileUncertain++
        return peer
      }
      await expect(construct()).rejects.toThrow('uncertain')
      disk.unreadable(true)
      await expect(construct()).rejects.toThrow('inspection')
      expect(journalWritesWhileUncertain).toBe(0)
      disk.unreadable(false)
      await construct()
      const associationCommitIndex = disk.events.indexOf('association committed')
      expect(associationCommitIndex).toBeLessThan(peerConstructionIndex)
      for (const requested of [nextSource, { logSource: 'hub:reset', hubStoreID: 'reset' }]) {
        await expect(disk.open().source({ groupID, requested, anchored: false })).rejects.toThrow()
      }
    }
  }
})

test('accepted journals prevent reassignment until original log clearance', async () => {
  const disk = metadata()
  const host = disk.open()
  await host.source({ groupID, requested: originalSource, anchored: false })
  const journal = createMemoryCommitJournal()
  const prepared = await journalledMember(true)
  await journal.put(prepared.entry)
  let clearFails = true
  const guardedJournal = {
    ...journal,
    clear: async (id: string) => {
      if (clearFails) throw new Error('clear failed')
      await journal.clear(id)
    },
  }
  const wire = createWireHub()
  cleanup.push(wire.dispose)
  const a = await peerOn({
    durable: true,
    member: prepared.member,
    journal: guardedJournal,
    source: originalSource,
    hub: wire.connect(prepared.member.identity),
  })
  await expect(a.replay()).rejects.toThrow('clear failed')
  await a.dispose()
  await a.drained()
  let blockedNewSource = false
  for (const reason of ['A unavailable', 'clear failed', 'A reset while stopped']) {
    await expect(
      disk.open().switchSource({
        groupID,
        next: nextSource,
        ...emptyHandoff,
        settleOriginal: async () => {
          throw new Error(reason)
        },
      }),
    ).rejects.toThrow(reason)
    blockedNewSource = await disk
      .open()
      .source({ groupID, requested: nextSource, anchored: false })
      .then(
        () => false,
        () => true,
      )
    expect(journal.slot()?.acceptedAs).toBe('100')
  }
  expect(blockedNewSource).toBe(true)
  await host.switchSource({
    groupID,
    next: nextSource,
    ...emptyHandoff,
    settleOriginal: async () => {
      clearFails = false
      const restarted = await peerOn({
        durable: true,
        member: prepared.member,
        journal: guardedJournal,
        source: originalSource,
        hub: wire.connect(prepared.member.identity),
      })
      await restarted.replay()
      expect(await journal.get()).toBeNull()
      await restarted.dispose()
      await restarted.drained()
    },
    disposeAndDrain: async () => {
      await a.dispose()
      await a.drained()
    },
  })
  const bRequestsContainingAcceptedAs100: Array<unknown> = []
  const bWire = createWireHub()
  cleanup.push(bWire.dispose)
  const bConnection = bWire.connect(randomIdentity())
  const bOpened: Array<string> = []
  const bob = randomIdentity()
  const publisher = randomIdentity()
  const bodies = createEntryBodies()
  const entrySlot = createLedgerEntrySlot()
  entrySlot.install(async (ids) =>
    ids.map((id) => {
      const token = bodies.get(id)
      if (token == null) throw new Error('Missing body')
      return token
    }),
  )
  const founding = await createFoundingGroup({ creator: publisher, groupID, entrySlot })
  const material = await mintInvite({
    admin: founding,
    adminIdentity: publisher,
    invitee: bob,
    bodies,
  })
  const added = await commitInvite({
    now: Date.now,
    group: founding,
    keyPackage: material.bundle.publicPackage,
    invite: material.invite,
  })
  const bobGroup = await joinFromWelcome({
    identity: bob,
    invite: material.invite,
    welcome: added.welcomeMessage,
    bundle: material.bundle,
    entrySlot,
  })
  const b = await peerOn({
    durable: true,
    member: { identity: bob, group: bobGroup },
    source: await host.source({ groupID, requested: nextSource, anchored: false }),
    hub: {
      ...bConnection,
      fetchTopic: async (params) => {
        if (params.after === '100') bRequestsContainingAcceptedAs100.push(params)
        return bConnection.fetchTopic(params)
      },
    },
    opened: bOpened,
  })
  await b.resync()
  const sender = await peerOn({
    durable: true,
    source: nextSource,
    hub: bWire.connect(publisher),
    member: { identity: publisher, group: added.newGroup },
  })
  await sender.resync()
  await sender.protocol('chat').dispatch('chat/posted', { data: { text: 'B20' } })
  await vi.waitFor(() => expect(bOpened).toContain('B20'))
  expect(bRequestsContainingAcceptedAs100).toEqual([])
})

test('unaccepted journals replay only against their original source', async () => {
  const disk = metadata()
  await disk.open().source({ groupID, requested: originalSource, anchored: false })
  const journal = createMemoryCommitJournal()
  const prepared = await journalledMember(false)
  const originalJournal = prepared.entry
  await journal.put(originalJournal)
  const bReplays: Array<unknown> = []
  const wire = createWireHub()
  cleanup.push(wire.dispose)
  const connection = wire.connect(prepared.member.identity)
  let failure = 'A unavailable'
  const aReplays: Array<{ expectedHead?: string | null; payload: Uint8Array }> = []
  const originalPeer = await peerOn({
    durable: true,
    member: prepared.member,
    source: originalSource,
    journal,
    hub: {
      ...connection,
      publish: async (params) => {
        aReplays.push(params)
        throw new Error(failure)
      },
    },
  })
  await expect(originalPeer.replay()).rejects.toThrow('A unavailable')
  for (const reason of ['unavailable', 'reset', 'uncleared']) {
    failure = `A ${reason}`
    await expect(
      disk.open().switchSource({
        groupID,
        next: nextSource,
        ...emptyHandoff,
        settleOriginal: async () => {
          await originalPeer.replay()
        },
      }),
    ).rejects.toThrow(failure)
    await expect(
      disk
        .open()
        .source({ groupID, requested: nextSource, anchored: false })
        .then(async (source) => {
          await peerOn({
            source,
            hub: {
              ...connection,
              publish: async (params) => {
                bReplays.push(params)
                return connection.publish(params)
              },
            },
          })
        }),
    ).rejects.toThrow()
    const uncertainJournal = await journal.get()
    expect(uncertainJournal).toEqual(originalJournal)
  }
  const aReplay = aReplays[0]
  expect(aReplay?.expectedHead).toBe('100')
  expect(aReplays.length).toBeGreaterThan(1)
  expect(aReplays.every((replay) => replay.expectedHead === '100')).toBe(true)
  for (const replay of aReplays)
    expect(decodeCommitFrame(decodeHandshakeFrame(replay.payload).payload).commit).toEqual(
      originalJournal.commit,
    )
  expect(bReplays).toEqual([])
})

test('source cleanup and reassignment survive every host crash boundary', async () => {
  for (const boundary of [
    'begin',
    'settle',
    'clear',
    'drain',
    'recovery',
    'abandoned',
    'reassign',
  ]) {
    for (const landed of [false, true]) {
      const disk = metadata()
      await disk.open().source({ groupID, requested: originalSource, anchored: false })
      const recovery = createMemoryRecoveryJournal()
      const originalIntent = new Uint8Array([42])
      await recovery.putIntent(originalIntent)
      await recovery.put({
        publishID: 'recovery',
        identity: new Uint8Array([1]),
        content: new Uint8Array([2]),
      })
      await recovery.markAbandoned({ publishID: 'recovery', position: '100' })
      const order: Array<string> = []
      let crash = true
      const step = async (name: string, apply: () => Promise<void> = async () => {}) => {
        order.push(name)
        if (boundary === name && crash) {
          if (landed) await apply()
          throw new Error('host crash')
        }
        await apply()
      }
      const handoff = {
        groupID,
        next: nextSource,
        settleOriginal: async () => {
          await step('settle')
          await step('clear')
        },
        disposeAndDrain: async () => {
          await step('drain')
        },
        cleanupRecovery: async () => {
          await step('recovery', async () => {
            await recovery.clear('recovery')
          })
          await step('abandoned', async () => {
            await recovery.forgetAbandonedBefore({ position: '101' })
          })
          if (boundary === 'reassign' && crash) disk.reject(landed)
        },
      }
      if (boundary === 'begin') disk.reject(landed)
      await expect(disk.open().switchSource(handoff)).rejects.toThrow()
      const ownerWhileCleanupUncertain = disk.owner()
      expect(ownerWhileCleanupUncertain).toEqual(originalSource)
      const owedIntent = await recovery.getIntent()
      expect(owedIntent).toEqual(originalIntent)
      let newPeerConstructed = false
      disk.unreadable(true)
      await expect(
        disk
          .open()
          .source({ groupID, requested: nextSource, anchored: false })
          .then(() => {
            newPeerConstructed = true
          }),
      ).rejects.toThrow()
      expect(newPeerConstructed).toBe(false)
      disk.unreadable(false)
      if ((boundary !== 'reassign' || !landed) && (boundary !== 'begin' || landed)) {
        await expect(
          disk.open().source({ groupID, requested: originalSource, anchored: false }),
        ).rejects.toThrow()
      }
      crash = false
      await disk.open().switchSource(handoff)
      expect(await disk.open().source({ groupID, requested: nextSource, anchored: false })).toEqual(
        nextSource,
      )
      expect(await recovery.get()).toBeNull()
      expect(await recovery.abandoned()).toEqual([])
      expect(order.indexOf('clear')).toBeLessThan(order.indexOf('drain'))
      expect(order.indexOf('drain')).toBeLessThan(order.indexOf('recovery'))
    }
  }
})

test('supported unanchored source switches never copy coverage', async () => {
  const disk = metadata()
  const cursors = createMemoryPeerStoresFixture()
  const originalIntent = new Uint8Array([7])
  const recovery = createMemoryRecoveryJournal()
  await recovery.putIntent(originalIntent)
  const identity = randomIdentity()
  const group = await createFoundingGroup({
    creator: identity,
    groupID,
    entrySlot: createLedgerEntrySlot(),
  })
  const groupCrypto = createGroupCrypto({
    access: simpleHandleAccess({ handle: () => group, adopt: () => {} }),
  })
  const { secret, epoch } = await groupCrypto.exportSecret({ label: APP_TOPIC_LABEL })
  const topicID = protocolTopic({ secret, epoch, protocol: 'chat' })
  const sources = [
    originalSource,
    nextSource,
    { logSource: 'hub:C', hubStoreID: 'C' },
    { logSource: 'loopback:D' },
  ]
  for (const [index, source] of sources.entries()) {
    const host = disk.open()
    if (index > 0)
      await host.switchSource({
        groupID,
        next: source,
        ...emptyHandoff,
        cleanupRecovery: async () => {
          expect(await recovery.get()).toBeNull()
          expect(await recovery.abandoned()).toEqual([])
        },
      })
    expect(await host.source({ groupID, requested: source, anchored: false })).toEqual(source)
    const store = (await cursors.reopen()).appCursorStore
    expect(await store.load({ source: source.logSource, topicID })).toBeNull()
    const wire = createWireHub()
    cleanup.push(wire.dispose)
    const connection = wire.connect(randomIdentity())
    const requests: Array<HubFetchTopicParams> = []
    const peer = await peerOn({
      durable: index % 2 === 0,
      member: { identity, group },
      source: { logSource: source.logSource },
      cursors,
      hub: {
        ...connection,
        fetchTopic: async (params) => {
          requests.push(params)
          return connection.fetchTopic(params)
        },
      },
    })
    await peer.resync()
    if (index % 2 !== 0) {
      await wire
        .connect(randomIdentity())
        .publish({ senderDID: identity.id, topicID, payload: new Uint8Array([1]), retain: 'log' })
    }
    await vi.waitFor(() =>
      expect(requests.some((request) => request.topicID === topicID)).toBe(true),
    )
    const newSourceFetch = requests.find((request) => request.topicID === topicID)
    expect(newSourceFetch).toBeDefined()
    expect(newSourceFetch?.after).toBeUndefined()
    const newPending = await peer.pendingFrames()
    expect(newPending).toEqual([])
    await peer.dispose()
    await peer.drained()
    await store.save({ source: source.logSource, topicID, position: '100' })
    const owedIntent = await recovery.getIntent()
    expect(owedIntent).toEqual(originalIntent)
  }
  const anchored = metadata().open()
  await anchored.source({
    groupID,
    requested: { logSource: 'hub:anchor', hubStoreID: 'anchor' },
    anchored: true,
  })
  const callbacks = vi.fn(async () => {})
  await expect(
    anchored.switchSource({
      groupID,
      next: nextSource,
      settleOriginal: callbacks,
      disposeAndDrain: callbacks,
      cleanupRecovery: callbacks,
    }),
  ).rejects.toThrow()
  expect(callbacks).not.toHaveBeenCalled()
})

test('saved store expectations gate first connection and every replacement', async () => {
  const identity = randomIdentity()
  const caller = randomIdentity()
  const runtime = {
    now: Date.now,
    monotonicNow: () => performance.now(),
    fetch,
    getRandomID: () => crypto.randomUUID(),
    getRandomValues: <T extends ArrayBufferView>(values: T): T => {
      new Uint8Array(values.buffer, values.byteOffset, values.byteLength).set(
        crypto.getRandomValues(new Uint8Array(values.byteLength)),
      )
      return values
    },
  }
  function start() {
    const store = createMemoryStore()
    let storeIDCallsPerStart = 0
    const readID = store.storeID
    store.storeID = async () => {
      storeIDCallsPerStart++
      return readID()
    }
    const initial = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const server = createHub({ store, identity, transport: initial.server, purge: false })
    const connections: Array<typeof initial> = [initial]
    const close = async () => {
      await server.dispose()
      await Promise.all(connections.map((connection) => connection.dispose()))
    }
    cleanup.push(close)
    return {
      close,
      calls: () => storeIDCallsPerStart,
      connect: () => {
        const transport = new DirectTransports<
          AnyServerMessageOf<HubProtocol>,
          AnyClientMessageOf<HubProtocol>
        >()
        connections.push(transport)
        server.server.handle(transport.server)
        return new Client<HubProtocol>({
          identity: caller,
          serverID: identity.id,
          transport: transport.client,
        })
      },
    }
  }
  const first = start()
  const direct = new HubClient({ client: first.connect() })
  const info = await direct.info()
  const disk = metadata()
  const requested = { logSource: `hub:${info.storeID}`, hubStoreID: info.storeID }
  await disk.open().source({ groupID, requested, anchored: false })
  const saved = await disk.open().source({ groupID, requested, anchored: false })
  let current = first
  let constructions = 0
  const adapter = createHubLike({
    runtime,
    localDID: caller.id,
    hubStoreID: saved.hubStoreID,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () => {
      constructions++
      return current.connect()
    },
  })
  cleanup.push(adapter.dispose)
  expect(constructions).toBe(0)
  expect(
    createPeerScopedHubView({ hub: adapter, peerDID: caller.id, hubStoreID: saved.hubStoreID })
      .connectionGate,
  ).toBe(adapter.connectionGate)
  expect(() =>
    createPeerScopedHubView({ hub: adapter, peerDID: caller.id, hubStoreID: 'conflict' }),
  ).toThrow()
  expect(() =>
    createSenderScopedHubView({ hub: adapter, peerDID: caller.id, hubStoreID: 'conflict' }),
  ).toThrow()
  await adapter.connectionGate?.ready()
  expect(await adapter.info?.()).toEqual(info)
  const replacement = start()
  const callsBeforeCheckedConnection: Array<string> = []
  current = replacement
  const changed = new Promise<unknown>((resolve) => {
    adapter.events?.on('status', (event) => {
      if (event.type === 'disconnected' && event.error instanceof HubStoreChangedError)
        resolve(event.error)
    })
  })
  await first.close()
  const error = await changed
  expect(error).toBeInstanceOf(HubStoreChangedError)
  await expect(adapter.connectionGate?.ready()).rejects.toBeInstanceOf(HubStoreChangedError)
  const proof = async () => {
    callsBeforeCheckedConnection.push('proof')
    return 'proof'
  }
  await expect(
    adapter.publish({
      senderDID: caller.id,
      topicID: 'topic',
      payload: new Uint8Array([1]),
      proof,
    }),
  ).rejects.toBeInstanceOf(HubStoreChangedError)
  expect(callsBeforeCheckedConnection).toEqual([])
  const firstOpen = createHubLike({
    runtime,
    localDID: caller.id,
    hubStoreID: saved.hubStoreID,
    createClient: () => replacement.connect(),
  })
  cleanup.push(firstOpen.dispose)
  await expect(firstOpen.connectionGate?.ready()).rejects.toBeInstanceOf(HubStoreChangedError)
  const omitted = createHubLike({
    runtime,
    localDID: caller.id,
    createClient: () => replacement.connect(),
  })
  cleanup.push(omitted.dispose)
  expect(omitted.connectionGate).toBeUndefined()
  expect(await omitted.info?.()).not.toEqual(info)
  const storeIDCallsPerStart = first.calls()
  expect(storeIDCallsPerStart).toBe(1)
  expect(replacement.calls()).toBe(1)
})
