import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type MultiKeyIdentity, randomIdentity } from '@kokuin/token'
import {
  createHubLike,
  createPeerScopedHubView,
  createSenderScopedHubView,
  HubClient,
  HubStoreChangedError,
} from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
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
  deriveRecoverySecret,
  guardedReplace,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import type { CommitJournalClearParams } from '@kumiai/rpc'
import {
  APP_TOPIC_LABEL,
  type AppOutbox,
  type CommitJournal,
  commitTopic,
  createGroupPeer,
  decodeCommitFrame,
  decodeHandshakeFrame,
  encodeRecoveryAttempt,
  type JournalEntry,
  type PendingAppFrame,
  protocolTopic,
  type RecoveryJournal,
  recoveryIdentity,
} from '@kumiai/rpc'
import { createMemoryPeerStoresFixture, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { defer } from '@sozai/async'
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
import { deviceIdentity } from './fixtures/device.js'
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
  member?: { identity: MultiKeyIdentity; group: GroupHandle }
  durable?: boolean
  recovery?: RecoveryJournal
  outbox?: AppOutbox
  pending?: Map<string, PendingAppFrame>
  journal?: CommitJournal
  onAdopt?: () => void
}) {
  const identity = params.member?.identity ?? (await deviceIdentity())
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
  group = await restoreGroupState({
    serialized: serializeGroupState(group),
    resolveLedgerEntries: entrySlot.resolve,
  })
  const access = simpleHandleAccess({
    handle: () => group,
    adopt: (next) => {
      group = next
    },
  })
  const pending = params.pending ?? new Map<string, PendingAppFrame>()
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
          recoveryJournal: params.recovery ?? createMemoryRecoveryJournal(),
          anchorStore: stores.stores.anchorStore,
          appOutbox: params.outbox ?? createMemoryAppOutbox(),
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
    member: () => ({ identity, group }),
    pendingFrames: async () => [...pending.values()],
    build: async () => {
      const token = await signLedgerEntry({
        identity,
        entry: { type: ROLE_ENTRY_TYPE, groupID, subject: identity.id, value: 'admin' },
      })
      const committed = await commitLedgerEntries({ identity, group, tokens: [token] })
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

async function journalledMember(params: {
  accepted: boolean
  member?: { identity: MultiKeyIdentity; group: GroupHandle }
  subject?: string
}) {
  const { accepted, member, subject } = params
  const identity = member?.identity ?? (await deviceIdentity())
  const group =
    member?.group ??
    (await createFoundingGroup({
      creator: identity,
      groupID,
      entrySlot: createLedgerEntrySlot(),
    }))
  const token = await signLedgerEntry({
    identity,
    entry: { type: ROLE_ENTRY_TYPE, groupID, subject: subject ?? identity.id, value: 'admin' },
  })
  const committed = await commitLedgerEntries({ identity, group, tokens: [token] })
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

function hubServers(authorize?: AuthorizeHook) {
  const identity = randomIdentity()
  const caller = randomIdentity()
  const runtime = {
    now: Date.now,
    monotonicNow: () => performance.now(),
    fetch,
    getRandomID: () => crypto.randomUUID(),
    getRandomValues: <TView extends ArrayBufferView>(values: TView): TView => {
      new Uint8Array(values.buffer, values.byteOffset, values.byteLength).set(
        crypto.getRandomValues(new Uint8Array(values.byteLength)),
      )
      return values
    },
  }
  const storeReaders = new Map<ReturnType<typeof createMemoryStore>, () => Promise<string>>()
  function start(store = createMemoryStore()) {
    let storeIDCallsPerStart = 0
    const readID = storeReaders.get(store) ?? store.storeID
    storeReaders.set(store, readID)
    store.storeID = async () => {
      storeIDCallsPerStart++
      return readID()
    }
    const initial = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const server = createHub({
      authorize,
      store,
      identity,
      transport: initial.server,
      purge: false,
    })
    const connections: Array<typeof initial> = [initial]
    const close = async () => {
      await server.dispose()
      await Promise.all(connections.map((connection) => connection.dispose()))
    }
    cleanup.push(close)
    return {
      store,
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
          requestTimeoutMs: 1000,
          serverID: identity.id,
          transport: transport.client,
        })
      },
    }
  }
  return { start, runtime, caller }
}

async function stoppedHubJournal(params: {
  authorize?: AuthorizeHook
  member: { identity: MultiKeyIdentity; group: GroupHandle }
  journal: CommitJournal
}) {
  const { start, runtime, caller } = hubServers(params.authorize)
  const first = start()
  const client = first.connect()
  const info = await new HubClient({ client }).info()
  const source = { logSource: `hub:${info.storeID}`, hubStoreID: info.storeID }
  const disk = metadata()
  await disk.open().source({ groupID, requested: source, anchored: false })
  const retained = await params.journal.get()
  await first.close()
  const connect = () => client
  let attempts = 0
  const adapter = createHubLike({
    runtime,
    localDID: caller.id,
    hubStoreID: source.hubStoreID,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () => {
      attempts++
      return connect()
    },
  })
  cleanup.push(adapter.dispose)
  const reopened = await peerOn({
    durable: true,
    member: params.member,
    journal: params.journal,
    source: await disk.open().source({ groupID, requested: source, anchored: false }),
    hub: adapter,
  })
  const switching = disk.open().switchSource({
    groupID,
    next: nextSource,
    ...emptyHandoff,
    settleOriginal: async () => {
      await adapter.connectionGate?.ready()
      await reopened.replay()
    },
  })
  const rejected = expect(switching).rejects.toThrow()
  await vi.waitFor(() => expect(attempts).toBeGreaterThan(0))
  expect(await params.journal.get()).toEqual(retained)
  await expect(
    disk.open().source({ groupID, requested: nextSource, anchored: false }),
  ).rejects.toThrow()
  const replacement = start()
  await rejected
  await reopened.dispose()
  await reopened.drained()
  await adapter.dispose()
  const resetAdapter = createHubLike({
    runtime,
    localDID: caller.id,
    hubStoreID: source.hubStoreID,
    createClient: replacement.connect,
  })
  cleanup.push(resetAdapter.dispose)
  const resetPeer = await peerOn({
    durable: true,
    member: params.member,
    journal: params.journal,
    source,
    hub: resetAdapter,
  })
  await expect(
    disk.open().switchSource({
      groupID,
      next: nextSource,
      ...emptyHandoff,
      settleOriginal: async () => {
        await resetAdapter.connectionGate?.ready()
        await resetPeer.replay()
      },
    }),
  ).rejects.toBeInstanceOf(HubStoreChangedError)
  expect(await params.journal.get()).toEqual(retained)
  await expect(
    disk.open().source({ groupID, requested: nextSource, anchored: false }),
  ).rejects.toThrow()
}

test('source ownership is durable before construction and journal writes', async () => {
  for (const landed of [false, true]) {
    for (const journalKind of ['normal', 'recovery']) {
      const disk = metadata()
      const journal = createMemoryCommitJournal()
      const recovery = createMemoryRecoveryJournal()
      const prepared = await journalledMember({ accepted: true })
      let uncertain = true
      let journalWritesWhileUncertain = 0
      const normal = {
        ...journal,
        clear: async () => {
          throw new Error('retain normal journal')
        },
        put: async (entry: JournalEntry) => {
          if (uncertain) journalWritesWhileUncertain++
          await journal.put(entry)
        },
      }
      const recovering = {
        ...recovery,
        put: async (entry: Parameters<RecoveryJournal['put']>[0]) => {
          if (uncertain) journalWritesWhileUncertain++
          await recovery.put(entry)
        },
      }
      const { start, runtime, caller } = hubServers(() => true)
      const first = start()
      const info = await new HubClient({ client: first.connect() }).info()
      const requested = { logSource: `hub:${info.storeID}`, hubStoreID: info.storeID }
      let current = first
      const dispatches: Array<string> = []
      const adapters: Array<ReturnType<typeof createHubLike>> = []
      let peerConstructionIndex = -1
      const construct = async (writeJournal = false) => {
        const source = await disk.open().source({ groupID, requested, anchored: false })
        disk.events.push('construct')
        peerConstructionIndex = disk.events.length - 1
        const adapter = createHubLike({
          runtime,
          localDID: caller.id,
          hubStoreID: source.hubStoreID,
          createClient: () => {
            const client = current.connect()
            const request = client.request.bind(client)
            client.request = (...args) => {
              if (args[0] !== 'hub/v1/info') dispatches.push(args[0])
              return request(...args)
            }
            return client
          },
        })
        adapters.push(adapter)
        cleanup.push(adapter.dispose)
        const peer = await peerOn({
          durable: true,
          member: prepared.member,
          source,
          journal: normal,
          recovery: recovering,
          hub: adapter,
        })
        if (writeJournal) {
          if (journalKind === 'normal') await normal.put(prepared.entry)
          else
            await recovering.put({
              publishID: 'recovery',
              identity: recoveryIdentity(prepared.entry.commit),
              content: encodeRecoveryAttempt({
                expectedHead: '100',
                commit: prepared.entry.commit,
                epoch: prepared.entry.epoch,
                requestID: 'saved-request',
                request: new Uint8Array(),
                freshIn: null,
                delegated: null,
              }),
            })
        }
        return peer
      }
      disk.reject(landed)
      await expect(construct(true)).rejects.toThrow('uncertain')
      disk.unreadable(true)
      await expect(construct(true)).rejects.toThrow('inspection')
      expect(peerConstructionIndex).toBe(-1)
      expect(journalWritesWhileUncertain).toBe(0)
      disk.unreadable(false)
      uncertain = false
      const stopped = await construct(true)
      await stopped.dispose()
      await adapters.at(-1)?.dispose()
      await stopped.drained()
      const retained = journalKind === 'normal' ? await normal.get() : await recovering.get()
      expect(retained).not.toBeNull()
      const restarted = await construct()
      expect(journalKind === 'normal' ? await normal.get() : await recovering.get()).toEqual(
        retained,
      )
      await adapters.at(-1)?.connectionGate?.ready()
      if (journalKind === 'recovery') {
        dispatches.length = 0
        await restarted.resync()
        expect(dispatches).toContain('hub/v1/publish')
      } else await expect(restarted.replay()).rejects.toThrow('retain normal journal')

      expect(journalKind === 'normal' ? await normal.get() : await recovering.get()).toEqual(
        retained,
      )
      await restarted.dispose()
      await adapters.at(-1)?.dispose()
      await restarted.drained()
      await first.close()
      current = start()
      dispatches.length = 0
      const reset = await construct()
      await expect(adapters.at(-1)?.connectionGate?.ready()).rejects.toBeInstanceOf(
        HubStoreChangedError,
      )
      await reset.dispose()
      await adapters.at(-1)?.dispose()
      await reset.drained()
      expect(dispatches).toEqual([])
      expect(journalKind === 'normal' ? await normal.get() : await recovering.get()).toEqual(
        retained,
      )
      const associationCommitIndex = disk.events.indexOf('association committed')
      expect(associationCommitIndex).toBeLessThan(peerConstructionIndex)
      await expect(
        disk.open().source({ groupID, requested: nextSource, anchored: false }),
      ).rejects.toThrow()
    }
  }
})

test('accepted journals prevent reassignment until original log clearance', async () => {
  const disk = metadata()
  const host = disk.open()
  await host.source({ groupID, requested: originalSource, anchored: false })
  const journal = createMemoryCommitJournal()
  const cursors = createMemoryPeerStoresFixture()
  const oldOutbox = createMemoryAppOutbox()
  const creator = await deviceIdentity()
  const other = await deviceIdentity()
  const bodies = createEntryBodies()
  const extraBodies = new Map<string, string>()
  const slot = createLedgerEntrySlot()
  slot.install(async (ids) =>
    ids.map((id) => {
      const token = bodies.get(id) ?? extraBodies.get(id)
      if (token == null) throw new Error('Missing body')
      return token
    }),
  )
  const founding = await createFoundingGroup({ creator, groupID, entrySlot: slot })
  const invite = await mintInvite({
    admin: founding,
    adminIdentity: creator,
    invitee: other,
    bodies,
  })
  const added = await commitInvite({
    identity: creator,
    now: Date.now,
    group: founding,
    keyPackage: invite.bundle.publicPackage,
    invite: invite.invite,
  })
  const otherGroup = await joinFromWelcome({
    identity: other,
    invite: invite.invite,
    welcome: added.welcomeMessage,
    bundle: invite.bundle,
    entrySlot: slot,
  })
  const prepared = await journalledMember({
    accepted: true,
    member: { identity: creator, group: added.newGroup },
    subject: other.id,
  })
  for (const token of prepared.entry.bodies) extraBodies.set(ledgerEntryDigest(token), token)
  await otherGroup.processMessage({ message: prepared.entry.commit })

  await journal.put(prepared.entry)
  let clearFails = true
  const guardedJournal = {
    ...journal,
    clear: async (id: CommitJournalClearParams) => {
      if (clearFails) throw new Error('clear failed')
      await journal.clear(id)
    },
  }
  const wire = createWireHub({ authorize: () => true })
  cleanup.push(wire.dispose)
  const a = await peerOn({
    durable: true,
    member: prepared.member,
    journal: guardedJournal,
    cursors,
    outbox: oldOutbox,
    source: originalSource,
    hub: wire.connect(prepared.member.identity),
  })
  const oldOwners = [a]
  await stoppedHubJournal({
    authorize: () => true,
    member: prepared.member,
    journal: guardedJournal,
  })
  await expect(a.replay()).rejects.toThrow('clear failed')
  await a.dispose()
  await a.drained()
  let blockedNewSource = false
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(
      disk.open().switchSource({
        groupID,
        next: nextSource,
        ...emptyHandoff,
        settleOriginal: async () => {
          const restarted = await peerOn({
            durable: true,
            member: a.member(),
            journal: guardedJournal,
            cursors,
            outbox: oldOutbox,
            source: originalSource,
            hub: wire.connect(prepared.member.identity),
          })
          oldOwners.push(restarted)
          try {
            await restarted.replay()
          } finally {
            await restarted.dispose()
            await restarted.drained()
          }
        },
      }),
    ).rejects.toThrow('clear failed')
    blockedNewSource = await disk
      .open()
      .source({ groupID, requested: nextSource, anchored: false })
      .then(
        () => false,
        () => true,
      )
    await expect(Promise.all(oldOwners.map((owner) => owner.drained()))).resolves.toHaveLength(
      oldOwners.length,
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
        cursors,
        outbox: oldOutbox,
        source: originalSource,
        hub: wire.connect(prepared.member.identity),
      })
      oldOwners.push(restarted)
      try {
        await restarted.replay()
        expect(await journal.get()).toBeNull()
      } finally {
        await restarted.dispose()
        await restarted.drained()
      }
    },
    disposeAndDrain: async () => {
      for (const owner of oldOwners) {
        await owner.dispose()
        await owner.drained()
      }
    },
  })
  const bRequestsContainingAcceptedAs100: Array<unknown> = []
  const bWire = createWireHub({ authorize: () => true })
  cleanup.push(bWire.dispose)
  const bConnection = bWire.connect(prepared.member.identity)
  const adopted = a.member()
  await oldOutbox.putCommitCursor({
    source: originalSource.logSource,
    epoch: Number(adopted.group.epoch),
    position: '100',
  })
  const outbox = createMemoryAppOutbox()
  expect(await outbox.getCommitCursor()).toBeNull()
  const sender = await peerOn({
    durable: true,
    source: nextSource,
    hub: bWire.connect(other),
    member: { identity: other, group: otherGroup },
  })
  await sender.resync()
  const filler = bWire.connect(randomIdentity())
  await filler.subscribe({ subscriberDID: 'unused', topicID: 'F'.repeat(43) })
  for (let position = 1; position < 20; position++)
    await filler.publish({
      senderDID: 'unused',
      topicID: 'F'.repeat(43),
      payload: new Uint8Array([0]),
      retain: 'log',
    })
  await sender.commit({ build: sender.build })
  const expectedEpoch = sender.member().group.epoch
  await sender.dispose()
  await sender.drained()
  await expect(Promise.all(oldOwners.map((owner) => owner.drained()))).resolves.toHaveLength(
    oldOwners.length,
  )
  const b = await peerOn({
    durable: true,
    member: adopted,
    journal: guardedJournal,
    cursors,
    outbox,
    source: await host.source({ groupID, requested: nextSource, anchored: false }),
    hub: {
      ...bConnection,
      publish: async (params) => {
        if (params.expectedHead === '100') bRequestsContainingAcceptedAs100.push(params)
        return bConnection.publish(params)
      },
      fetchTopic: async (params) => {
        if (params.after === '100') bRequestsContainingAcceptedAs100.push(params)
        return bConnection.fetchTopic(params)
      },
    },
  })
  await b.resync()
  expect(b.member().group.epoch).toBe(expectedEpoch)
  expect((await outbox.getCommitCursor())?.position).toBe('000000000020')
  expect((await oldOutbox.getCommitCursor())?.position).toBe('100')
  expect(bRequestsContainingAcceptedAs100).toEqual([])
})

test('unaccepted journals replay only against their original source', async () => {
  const disk = metadata()
  await disk.open().source({ groupID, requested: originalSource, anchored: false })
  const journal = createMemoryCommitJournal()
  const prepared = await journalledMember({ accepted: false })
  const originalJournal = prepared.entry
  await journal.put(originalJournal)
  await stoppedHubJournal({ authorize: () => true, member: prepared.member, journal })
  const bReplays: Array<unknown> = []
  const wire = createWireHub({ authorize: () => true })
  cleanup.push(wire.dispose)
  const connection = wire.connect(prepared.member.identity)
  const aReplays: Array<{ expectedHead?: string | null; payload: Uint8Array }> = []
  let landed = false
  const aTopicID = commitTopic(await deriveRecoverySecret(prepared.member.group))
  await connection.subscribe({ subscriberDID: prepared.member.identity.id, topicID: aTopicID })
  for (let batch = 0; batch < 5; batch++) {
    const fillerIdentity = randomIdentity()
    const filler = wire.connect(fillerIdentity)
    await filler.subscribe({ subscriberDID: fillerIdentity.id, topicID: aTopicID })
    for (let position = 0; position < 20; position++)
      await filler.publish({
        senderDID: fillerIdentity.id,
        topicID: aTopicID,
        payload: new Uint8Array([0]),
        retain: 'log',
      })
  }
  const originalPeer = await peerOn({
    durable: true,
    member: prepared.member,
    source: originalSource,
    journal,
    hub: {
      ...connection,
      publish: async (params) => {
        aReplays.push(params)
        await connection.publish({
          ...params,
          expectedHead: params.expectedHead?.padStart(12, '0'),
        })
        landed = true
        throw new Error('publication landed but reply lost')
      },
    },
  })
  await expect(originalPeer.replay()).rejects.toThrow('reply lost')
  expect(landed).toBe(true)
  await originalPeer.dispose()
  await originalPeer.drained()
  await connection.disconnect()
  const bWire = createWireHub({ authorize: () => true })
  cleanup.push(bWire.dispose)
  const bConnection = bWire.connect(prepared.member.identity)
  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = await peerOn({
      durable: true,
      member: prepared.member,
      source: originalSource,
      journal,
      hub: {
        ...connection,
        publish: async (params) => {
          aReplays.push(params)
          return connection.publish(params)
        },
      },
    })
    await expect(
      disk.open().switchSource({
        groupID,
        next: nextSource,
        ...emptyHandoff,
        settleOriginal: async () => {
          try {
            await reopened.replay()
          } finally {
            await reopened.dispose()
            await reopened.drained()
          }
        },
      }),
    ).rejects.toThrow()
    await expect(reopened.drained()).resolves.toBeUndefined()
    await expect(
      disk
        .open()
        .source({ groupID, requested: nextSource, anchored: false })
        .then(async (source) => {
          const wrong = await peerOn({
            durable: true,
            member: prepared.member,
            source,
            journal,
            hub: {
              ...bConnection,
              publish: async (params) => {
                bReplays.push(params)
                return bConnection.publish(params)
              },
            },
          })
          try {
            await wrong.replay()
          } finally {
            await wrong.dispose()
            await wrong.drained()
          }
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
      const journal = createMemoryCommitJournal()
      const prepared = await journalledMember({ accepted: true })
      await journal.put(prepared.entry)
      const wire = createWireHub({ authorize: () => true })
      cleanup.push(wire.dispose)
      let adopted = false
      const peer = await peerOn({
        durable: true,
        member: prepared.member,
        source: originalSource,
        journal: { ...journal, clear: async () => {} },
        hub: wire.connect(prepared.member.identity),
        onAdopt: () => {
          adopted = true
        },
      })
      let drained = false
      const order: Array<string> = []
      let crash = true
      const step = async (name: string, apply: () => Promise<void>) => {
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
          await step('settle', async () => {
            if (!adopted) await peer.replay()
          })
          await step('clear', async () => {
            expect(adopted).toBe(true)
            await journal.clear({ publishID: prepared.entry.publishID, outcome: 'installed' })
          })
        },
        disposeAndDrain: async () => {
          await step('drain', async () => {
            expect(await journal.get()).toBeNull()
            await peer.dispose()
            await peer.drained()
            drained = true
          })
        },
        cleanupRecovery: async () => {
          expect(drained).toBe(true)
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
      const construct = disk
        .open()
        .source({ groupID, requested: nextSource, anchored: false })
        .then(() => {
          newPeerConstructed = true
        })
      if (boundary === 'reassign' && landed) await construct
      else await expect(construct).rejects.toThrow()
      expect(newPeerConstructed).toBe(boundary === 'reassign' && landed)
      if (boundary === 'settle') expect(adopted).toBe(landed)
      if (boundary === 'clear') expect(await journal.get()).toEqual(landed ? null : prepared.entry)
      if (boundary === 'drain') expect(drained).toBe(landed)
      order.length = 0
      crash = false
      await disk.open().switchSource(handoff)
      expect(await disk.open().source({ groupID, requested: nextSource, anchored: false })).toEqual(
        nextSource,
      )
      expect(await recovery.get()).toBeNull()
      expect(await recovery.abandoned()).toEqual([])
      expect(order).toEqual(
        boundary === 'reassign' && landed
          ? []
          : ['settle', 'clear', 'drain', 'recovery', 'abandoned'],
      )
    }
  }
})

test('supported unanchored source switches never copy coverage', async () => {
  const disk = metadata()
  const cursors = createMemoryPeerStoresFixture()
  const originalIntent = new Uint8Array([7])
  const recovery = createMemoryRecoveryJournal()
  await recovery.putIntent(originalIntent)
  const identity = await deviceIdentity()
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
  const commitTopicID = commitTopic(await deriveRecoverySecret(group))
  const outboxes = new Map<string, AppOutbox>()
  const pending = new Map<string, PendingAppFrame>()
  const { start, runtime, caller } = hubServers(() => true)
  const server = start()
  const info = await new HubClient({ client: server.connect() }).info()
  const hubSource = { logSource: `hub:${info.storeID}`, hubStoreID: info.storeID }
  const sources: Array<SourceAssociation> = [
    originalSource,
    nextSource,
    hubSource,
    { logSource: 'loopback:D' },
  ]
  for (const [index, source] of sources.entries()) {
    const host = disk.open()
    if (index > 0) {
      expect(pending.size).toBe(1)
      await host.switchSource({
        groupID,
        next: source,
        ...emptyHandoff,
        cleanupRecovery: async () => {
          expect(await recovery.get()).toBeNull()
          expect(await recovery.abandoned()).toEqual([])
          pending.clear()
        },
      })
    }
    expect(await host.source({ groupID, requested: source, anchored: false })).toEqual(source)
    const store = (await cursors.reopen()).appCursorStore
    expect(await store.load({ source: source.logSource, topicID })).toBeNull()
    const wire = createWireHub({ authorize: () => true })
    cleanup.push(wire.dispose)
    const adapter =
      source.hubStoreID == null
        ? undefined
        : createHubLike({
            runtime,
            localDID: caller.id,
            hubStoreID: source.hubStoreID,
            createClient: () => server.connect(),
          })
    if (adapter != null) cleanup.push(adapter.dispose)
    const connection = adapter ?? wire.connect(randomIdentity())
    const requests: Array<HubFetchTopicParams> = []
    const outbox = outboxes.get(source.logSource) ?? createMemoryAppOutbox()
    outboxes.set(source.logSource, outbox)
    expect(await outbox.getCommitCursor()).toBeNull()
    const peer = await peerOn({
      durable: index % 2 === 0,
      member: { identity, group },
      source,
      cursors,
      pending,
      outbox,
      hub: {
        ...connection,
        get connectionGate() {
          return connection.connectionGate
        },
        get events() {
          return connection.events
        },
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
    if (index % 2 === 0) {
      const commitFetch = requests.find((request) => request.topicID === commitTopicID)
      expect(commitFetch).toBeDefined()
      expect(commitFetch?.after).toBeUndefined()
    }
    const newPending = await peer.pendingFrames()
    expect(newPending).toEqual([])
    await peer.dispose()
    await peer.drained()
    await store.save({ source: source.logSource, topicID, position: '100' })
    await outbox.putCommitCursor({
      source: source.logSource,
      position: '100',
      epoch: Number(group.epoch),
    })
    pending.set('old', {
      frame: { id: 'old', topicID, protocol: 'chat', segment: 0, position: '100' },
      payload: new Uint8Array([1]),
      senderDID: identity.id,
    })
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
  const { start, runtime, caller } = hubServers(() => true)
  const first = start()
  const direct = new HubClient({ client: first.connect() })
  const info = await direct.info()
  const disk = metadata()
  const requested = { logSource: `hub:${info.storeID}`, hubStoreID: info.storeID }
  await disk.open().source({ groupID, requested, anchored: false })
  const saved = await disk.open().source({ groupID, requested, anchored: false })
  const offlineClient = first.connect()
  await offlineClient.dispose()
  const offlineAdapter = createHubLike({
    runtime,
    localDID: caller.id,
    hubStoreID: saved.hubStoreID,
    createClient: () => offlineClient,
  })
  cleanup.push(offlineAdapter.dispose)
  const disconnectedPeer = await peerOn({ source: saved, hub: offlineAdapter })
  await expect(offlineAdapter.connectionGate?.ready()).rejects.toThrow()
  await disconnectedPeer.dispose()
  await disconnectedPeer.drained()
  await offlineAdapter.dispose()
  let current = first
  let constructions = 0
  const publishDispatches: Array<unknown> = []
  const adapter = createHubLike({
    runtime,
    localDID: caller.id,
    hubStoreID: saved.hubStoreID,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () => {
      constructions++
      const client = current.connect()
      const request = client.request.bind(client)
      client.request = (...args) => {
        if (args[0] === 'hub/v1/publish') publishDispatches.push(args)
        return request(...args)
      }
      return client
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
  const offlinePeer = await peerOn({ source: saved, hub: adapter })
  await adapter.connectionGate?.ready()
  expect(await adapter.info?.()).toEqual(info)
  const matching = start(first.store)
  current = matching
  await first.close()
  await vi.waitFor(() => expect(constructions).toBeGreaterThan(1))
  await adapter.connectionGate?.ready()
  expect(await adapter.info?.()).toEqual(info)
  await offlinePeer.dispose()
  await offlinePeer.drained()
  const { promise: started, resolve: proofStarted } = defer<void>()
  const { promise: held, resolve: releaseProof } = defer<void>()
  const pending = adapter.publish({
    senderDID: caller.id,
    topicID: 'Q'.repeat(43),
    payload: new Uint8Array([1]),
    proof: async () => {
      proofStarted()
      await held
      return 'proof'
    },
  })
  const pendingRejected = expect(pending).rejects.toThrow()
  await started
  const replacement = start()
  const callsBeforeCheckedConnection: Array<string> = []
  current = replacement
  const changed = new Promise<unknown>((resolve) => {
    adapter.events?.on('status', (event) => {
      if (event.type === 'disconnected' && event.error instanceof HubStoreChangedError)
        resolve(event.error)
    })
  })
  await matching.close()
  const error = await changed
  releaseProof()
  await pendingRejected
  expect(publishDispatches).toEqual([])
  const replacementClient = new HubClient({ client: replacement.connect() })
  await replacementClient.subscribe({ topicID: 'Q'.repeat(43) })
  expect((await replacementClient.fetchTopic({ topicID: 'Q'.repeat(43) })).messages).toEqual([])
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
  expect(matching.calls()).toBe(1)
  const loopback = metadata().open()
  const wire = createWireHub({ authorize: () => true })
  cleanup.push(wire.dispose)
  const loopbackSource = await loopback.source({
    groupID,
    requested: originalSource,
    anchored: false,
  })
  const live = await peerOn({ source: loopbackSource, hub: wire.connect(caller) })
  await live.resync()
  await expect(
    loopback.source({ groupID, requested: nextSource, anchored: false }),
  ).rejects.toThrow('ownership')
  await live.resync()
  await live.dispose()
  await live.drained()
})
