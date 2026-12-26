import {
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { HubErrors } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import {
  controlRecoveryClock,
  createMemoryPeerStores,
  createMemoryRecoveryJournal,
  FakeHub,
  type MemoryRecoveryJournal,
} from '@kumiai/rpc-testing'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type { AdoptionObligations } from '../src/adoption-types.js'
import type { AnchorSlot, AnchorStore } from '../src/anchor.js'
import type { AppCursorKey, AppCursorStore, AppCursorStoreSaveParams } from '../src/app-cursor.js'
import type { AppOutbox, AppOutboxEntry, CommitCursor } from '../src/app-outbox.js'
import type {
  CommitJournal,
  CommitJournalAcceptRefusedParams,
  CommitJournalClearParams,
  CommitJournalMarkAcceptedParams,
  CommitJournalReadmitParams,
  CommitReadmission,
  JournalEntry,
} from '../src/commit.js'
import { encodeCommitFrame } from '../src/commit-frame.js'
import type { HubAnchorKeys } from '../src/crypto.js'
import {
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_MAGIC,
  HANDSHAKE_VERSION,
} from '../src/handshake.js'
import { createHostBoundary, wrapPeerHost } from '../src/host-boundary.js'
import type { AppOutboxCleared } from '../src/log-delivery.js'
import {
  createGroupPeer,
  type GroupPeer,
  type RecoveryEvent,
  type StrandObservation,
} from '../src/peer.js'
import type { RecoveryJournal } from '../src/recovery-journal.js'
import type { RegistrationStore } from '../src/registration.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import {
  createFakeCrypto,
  type FakeCrypto,
  withFakeRotationSigner,
} from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS, type MemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import {
  adoptJournalledBlob,
  buildLedgerCommit,
  chat,
  makeMLSPeer,
  type Protocols,
} from './fixtures/peer.js'

class Recorder {
  #counts = new Map<string, number>()

  record(name: string): void {
    this.#counts.set(name, (this.#counts.get(name) ?? 0) + 1)
  }

  count(name: string): number {
    return this.#counts.get(name) ?? 0
  }
}

class ReceiverCommitJournal extends Recorder implements CommitJournal {
  #inner = createMemoryCommitJournal({
    readmit: async () => {
      if (this.failure != null) throw this.failure
      return 'admitted'
    },
  })
  failure: Error | undefined

  async put(entry: JournalEntry): Promise<void> {
    this.record('put')
    await this.#inner.put(entry)
  }

  async markAccepted(params: CommitJournalMarkAcceptedParams): Promise<void> {
    this.record('markAccepted')
    await this.#inner.markAccepted(params)
  }

  async get(): Promise<JournalEntry | null> {
    this.record('get')
    return this.#inner.get()
  }

  async clear(params: CommitJournalClearParams): Promise<void> {
    this.record('clear')
    await this.#inner.clear(params)
  }

  async readmit(params: CommitJournalReadmitParams): Promise<CommitReadmission> {
    this.record('readmit')
    return this.#inner.readmit(params)
  }

  async listRefused(): Promise<Array<JournalEntry>> {
    this.record('listRefused')
    return this.#inner.listRefused()
  }

  async acceptRefused(params: CommitJournalAcceptRefusedParams): Promise<void> {
    this.record('acceptRefused')
    await this.#inner.acceptRefused(params)
  }

  slot(): JournalEntry | null {
    return this.#inner.slot()
  }
}

class ReceiverRecoveryJournal extends Recorder implements RecoveryJournal {
  #inner: MemoryRecoveryJournal = createMemoryRecoveryJournal()

  async get(): ReturnType<RecoveryJournal['get']> {
    this.record('get')
    return this.#inner.get()
  }

  async put(params: Parameters<RecoveryJournal['put']>[0]): Promise<void> {
    this.record('put')
    await this.#inner.put(params)
  }

  async markPublished(params: Parameters<RecoveryJournal['markPublished']>[0]): Promise<void> {
    this.record('markPublished')
    await this.#inner.markPublished(params)
  }

  async markAbandoned(params: Parameters<RecoveryJournal['markAbandoned']>[0]): Promise<void> {
    this.record('markAbandoned')
    await this.#inner.markAbandoned(params)
  }

  async clear(publishID: string): Promise<void> {
    this.record('clear')
    await this.#inner.clear(publishID)
  }

  async abandoned(): ReturnType<RecoveryJournal['abandoned']> {
    this.record('abandoned')
    return this.#inner.abandoned()
  }

  async forgetAbandonedBefore(
    params: Parameters<RecoveryJournal['forgetAbandonedBefore']>[0],
  ): Promise<void> {
    this.record('forgetAbandonedBefore')
    await this.#inner.forgetAbandonedBefore(params)
  }

  async getIntent(): Promise<Uint8Array | null> {
    this.record('getIntent')
    return this.#inner.getIntent()
  }

  async putIntent(intent: Uint8Array): Promise<void> {
    this.record('putIntent')
    await this.#inner.putIntent(intent)
  }

  async clearIntent(): Promise<void> {
    this.record('clearIntent')
    await this.#inner.clearIntent()
  }
}

class ReceiverAppOutbox extends Recorder implements AppOutbox {
  #inner = createMemoryAppOutbox()

  async getCommitCursor(): Promise<CommitCursor | null> {
    this.record('getCommitCursor')
    return this.#inner.getCommitCursor()
  }

  async putCommitCursor(cursor: CommitCursor | null): Promise<void> {
    this.record('putCommitCursor')
    await this.#inner.putCommitCursor(cursor)
  }

  async put(entry: AppOutboxEntry): Promise<void> {
    this.record('put')
    await this.#inner.put(entry)
  }

  async list(): Promise<Array<AppOutboxEntry>> {
    this.record('list')
    return this.#inner.list()
  }

  async remove(seq: number): Promise<void> {
    this.record('remove')
    await this.#inner.remove(seq)
  }

  async clear(): Promise<void> {
    this.record('clear')
    await this.#inner.clear()
  }
}

class ReceiverAnchorStore extends Recorder implements AnchorStore {
  #inner = createMemoryAnchorStore()

  async load(): Promise<AnchorSlot | null> {
    this.record('load')
    return this.#inner.load()
  }

  async save(slot: AnchorSlot): Promise<void> {
    this.record('save')
    await this.#inner.save(slot)
  }
}

class ReceiverAppCursorStore extends Recorder implements AppCursorStore {
  #inner = createMemoryAppCursorStore()

  async load(key: AppCursorKey): Promise<string | null> {
    this.record('load')
    return this.#inner.load(key)
  }

  async save(params: AppCursorStoreSaveParams): Promise<void> {
    this.record('save')
    await this.#inner.save(params)
  }
}

type ReceiverHostParams = {
  hub: LogHub
  localDID: string
  recoverySecret: Uint8Array
  members: Array<string>
  recovery: { timeoutMs?: number; deadlineMs?: number; getDelayMs?: () => number }
  restartOf?: ReceiverHost
  hubAnchor?: HubAnchorKeys
  registrationStore?: RegistrationStore
  adoptionObligations?: AdoptionObligations
}

class ReceiverHost extends Recorder {
  #hub: LogHub
  #localDID: string
  #crypto: FakeCrypto
  #mls: MemoryGroupMLS
  #journal: ReceiverCommitJournal
  #recoveryJournal: ReceiverRecoveryJournal
  #appOutbox: ReceiverAppOutbox
  #anchorStore: ReceiverAnchorStore
  #appCursorStore: ReceiverAppCursorStore
  #recovery: ReceiverHostParams['recovery']
  #registrationStore: RegistrationStore | undefined
  #adoptionObligations: AdoptionObligations | undefined
  #recoveries: Array<RecoveryEvent> = []
  #strands: Array<StrandObservation> = []
  #cleared: Array<AppOutboxCleared> = []
  #errors: Array<unknown> = []

  constructor({
    hub,
    localDID,
    recoverySecret,
    members,
    recovery,
    restartOf,
    hubAnchor,
    registrationStore,
    adoptionObligations,
  }: ReceiverHostParams) {
    super()
    this.#hub = hub
    this.#localDID = localDID
    this.#recovery = recovery
    this.#registrationStore = registrationStore
    this.#adoptionObligations = adoptionObligations
    const crypto = restartOf?.crypto ?? createFakeCrypto({ epoch: 1, localDID, hubAnchor })
    this.#crypto = crypto
    this.#mls =
      restartOf?.mls.restart({ onAdvance: (epoch) => crypto.setEpoch(epoch) }) ??
      createMemoryGroupMLS({
        recoverySecret,
        epoch: 1,
        localDID,
        members,
        hubAnchor,
        onAdvance: (epoch) => crypto.setEpoch(epoch),
      })
    this.#journal = restartOf?.journal ?? new ReceiverCommitJournal()
    this.#recoveryJournal = restartOf?.recoveryJournal ?? new ReceiverRecoveryJournal()
    this.#appOutbox = restartOf?.appOutbox ?? new ReceiverAppOutbox()
    this.#anchorStore = restartOf?.anchorStore ?? new ReceiverAnchorStore()
    this.#appCursorStore = restartOf?.appCursorStore ?? new ReceiverAppCursorStore()
  }

  get logSource(): string {
    return 'loopback:test'
  }

  get appOutboxLimit(): number {
    return 128
  }

  get protocols(): Protocols {
    return { chat }
  }

  get handlers() {
    return {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/echo': () => ({}) },
    }
  }

  get hub(): LogHub {
    return this.#hub
  }

  get localDID(): string {
    return this.#localDID
  }

  get crypto(): FakeCrypto {
    return this.#crypto
  }

  get mls(): MemoryGroupMLS {
    return this.#mls
  }

  get journal(): ReceiverCommitJournal {
    return this.#journal
  }

  get recoveryJournal(): ReceiverRecoveryJournal {
    return this.#recoveryJournal
  }

  get appOutbox(): ReceiverAppOutbox {
    return this.#appOutbox
  }

  get anchorStore(): ReceiverAnchorStore {
    return this.#anchorStore
  }

  get appCursorStore(): ReceiverAppCursorStore {
    return this.#appCursorStore
  }

  get recovery(): ReceiverHostParams['recovery'] {
    return this.#recovery
  }

  get registrationStore(): RegistrationStore | undefined {
    return this.#registrationStore
  }

  get adoptionObligations(): AdoptionObligations | undefined {
    return this.#adoptionObligations
  }

  async onRecovery(event: RecoveryEvent): Promise<void> {
    this.record('onRecovery')
    this.#recoveries.push(event)
  }

  async onStrand(observation: StrandObservation): Promise<void> {
    this.record('onStrand')
    this.#strands.push(observation)
  }

  async onAppOutboxCleared(notice: AppOutboxCleared): Promise<void> {
    this.record('onAppOutboxCleared')
    this.#cleared.push(notice)
  }

  onError({ error }: { error: unknown }): void {
    this.record('onError')
    this.#errors.push(error)
  }

  async adoptJournalled(blob: Uint8Array): Promise<void> {
    this.record('adoptJournalled')
    adoptJournalledBlob(this.#mls, blob)
  }

  recoveries(): Array<RecoveryEvent> {
    return [...this.#recoveries]
  }

  strands(): Array<StrandObservation> {
    return [...this.#strands]
  }

  cleared(): Array<AppOutboxCleared> {
    return [...this.#cleared]
  }

  errors(): Array<unknown> {
    return [...this.#errors]
  }
}

const recovery = { timeoutMs: 100, deadlineMs: 300, getDelayMs: () => 0 }
const opened: Array<GroupPeer<Protocols>> = []

function open(host: ReceiverHost): GroupPeer<Protocols> {
  const peer = createGroupPeer<Protocols>(host)
  opened.push(peer)
  return peer
}

async function close(peer: GroupPeer<Protocols>): Promise<void> {
  await peer.dispose()
  await peer.drained()
}

function expectNoTypeError(host: ReceiverHost): void {
  for (const error of host.errors()) expect(error).not.toBeInstanceOf(TypeError)
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map(close))
})

describe('host callbacks and ports keep their own receiver', () => {
  test('a commit, its restart replay and disposal reach journal methods and adoptJournalled on the host instances', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xd1)
    const host = new ReceiverHost({
      hub,
      localDID: 'alice',
      recoverySecret,
      members: ['alice'],
      recovery,
    })
    const peer = open(host)
    await peer.resync()
    await expect(
      peer.commit({
        build: async () => {
          const commit = host.mls.buildCommit(['role:alice=admin'])
          return withFakeRotationSigner({
            parent: host.crypto,
            childEpoch: host.mls.epoch() + 1,
            pending: {
              commit,
              tokens: [],
              bodies: ['role:alice=admin'],
              kind: 'ledger',
              journal: commit,
              hubWitness: null,
              onDiscarded: () => {},
              onAccepted: async () => {
                throw new Error('the process died here')
              },
            },
          })
        },
      }),
    ).rejects.toThrow('the process died here')
    await close(peer)
    expect(host.journal.count('put')).toBeGreaterThan(0)
    expect(host.journal.count('markAccepted')).toBeGreaterThan(0)
    expect(host.journal.slot()).not.toBeNull()

    const restarted = new ReceiverHost({
      hub,
      localDID: 'alice',
      recoverySecret,
      members: ['alice'],
      recovery,
      restartOf: host,
    })
    const peerAfterRestart = open(restarted)
    expect(await peerAfterRestart.replay()).toEqual({})
    await close(peerAfterRestart)

    expect(restarted.count('adoptJournalled')).toBeGreaterThan(0)
    expect(restarted.mls.epoch()).toBe(2)
    expect(host.journal.count('get')).toBeGreaterThan(0)
    expect(host.journal.count('clear')).toBeGreaterThan(0)
    expect(host.journal.slot()).toBeNull()
    expect(host.appOutbox.count('getCommitCursor')).toBeGreaterThan(0)
    expect(host.anchorStore.count('load')).toBeGreaterThan(0)
    expect(host.anchorStore.count('save')).toBeGreaterThan(0)
    expect(host.appCursorStore.count('load')).toBeGreaterThan(0)
    expect(host.recoveryJournal.count('getIntent')).toBeGreaterThan(0)
    expectNoTypeError(host)
    expectNoTypeError(restarted)
  })

  test("a stored commit is decided on the host's journal object after a restart", async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xd8)
    const common = { hub, localDID: 'alice', recoverySecret, members: ['alice'], recovery }
    const host = new ReceiverHost(common)
    const peer = open(host)
    const publish = hub.publish.bind(hub)
    const failing = vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.publishID != null) throw new Error('No answer from the hub')
      return publish(params)
    })
    const build = buildLedgerCommit({ member: host, tokens: [] })
    await expect(peer.commit({ build })).rejects.toThrow('No answer from the hub')
    await close(peer)
    failing.mockRestore()
    const before = host.journal.count('readmit')
    const restarted = new ReceiverHost({ ...common, restartOf: host })
    const peerAfterRestart = open(restarted)
    expect(await peerAfterRestart.replay()).toEqual({})
    await close(peerAfterRestart)
    expect(host.journal.count('readmit')).toBe(before + 1)
    expect(host.journal.slot()).toBeNull()
    expect(restarted.mls.epoch()).toBe(2)
    expectNoTypeError(host)
    expectNoTypeError(restarted)
  })

  test("readmit is called on the host's journal object", async () => {
    const journal = new ReceiverCommitJournal()
    await journal.put({
      publishID: 'stored',
      expectedHead: null,
      epoch: 1,
      commit: new Uint8Array([1]),
      tokens: [],
      bodies: [],
      kind: 'ledger',
      journal: new Uint8Array([2]),
    })
    const wrapped = wrapPeerHost(createHostBoundary(), { journal }).journal
    expect(await wrapped.readmit({ publishID: 'stored' })).toBe('admitted')
    expect(journal.count('readmit')).toBe(1)
    journal.failure = HubErrors.create('RATE_LIMITED')
    await expect(wrapped.readmit({ publishID: 'stored' })).rejects.toBe(journal.failure)
  })

  test('a consumer recovery reports onRecovery and reaches the recovery journal on the host instances', async () => {
    controlRecoveryClock(40)
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xd2)
    const members = ['alice', 'bob', 'carol']
    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret,
      options: { epoch: 2, members, recovery: { getDelayMs: () => 0 } },
    })
    opened.push(carol.peer)
    const host = new ReceiverHost({ hub, localDID: 'bob', recoverySecret, members, recovery })
    const peer = open(host)
    expect((await peer.recover()).advanced).toBe(true)
    await Promise.all([close(peer), close(carol.peer)])
    expect(host.count('onRecovery')).toBeGreaterThan(0)
    expect(host.recoveries().map((event) => event.phase)).toEqual(['started', 'succeeded'])
    expect(host.recoveryJournal.count('getIntent')).toBeGreaterThan(0)
    expect(host.recoveryJournal.count('put')).toBeGreaterThan(0)
    expectNoTypeError(host)
  })

  test('an unreadable commit frame reports onStrand on the host instance', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xd3)
    const frame = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit: new Uint8Array([1]), sealedEntries: new Uint8Array() }),
    })
    frame[HANDSHAKE_MAGIC.length] = HANDSHAKE_VERSION + 1
    await hub.publish({
      senderDID: 'zoe',
      topicID: commitTopic(recoverySecret),
      payload: frame,
      retain: 'log',
    })
    const host = new ReceiverHost({
      hub,
      localDID: 'bob',
      recoverySecret,
      members: ['alice', 'bob'],
      recovery,
    })
    const peer = open(host)
    await vi.waitFor(() => expect(host.count('onStrand')).toBeGreaterThan(0))
    await close(peer)
    expect(host.strands()).not.toEqual([])
    expectNoTypeError(host)
  })

  test('a local removal reports onAppOutboxCleared and reaches the app outbox on the host instances', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xd4)
    const host = new ReceiverHost({
      hub,
      localDID: 'bob',
      recoverySecret,
      members: ['alice', 'bob', 'carol'],
      recovery,
    })
    const peer = open(host)
    await new Promise((resolve) => setTimeout(resolve, 60))
    hub.detach('bob')
    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      removes: ['bob'],
    })
    await peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await vi.waitFor(() => expect(host.count('onAppOutboxCleared')).toBeGreaterThan(0), {
      timeout: 1800,
    })
    await close(peer)
    expect(host.cleared()).toEqual([{ reason: 'removed', seqs: [0] }])
    expect(host.appOutbox.count('put')).toBeGreaterThan(0)
    expect(host.appOutbox.count('clear') + host.appOutbox.count('remove')).toBeGreaterThan(0)
    expectNoTypeError(host)
  })

  test('an anchored startup failure reports onError and reaches the anchor store on the host instances', async () => {
    const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
    const recoverySecret = new Uint8Array(32).fill(0xd5)
    const hubAnchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
    const stores = createMemoryPeerStores()
    await stores.registrationStore.put(
      encodeSignedHubStatement(
        signHubStatement({
          secretKey: genesis.secretKey,
          statement: {
            kind: 'genesis',
            chainID: deriveChainID(genesis.publicKey),
            rootEpoch: 1,
            rootKey: (await createFakeCrypto({ epoch: 1, hubAnchor }).hubEpochKey()).publicKey,
            rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
            initialControllerKey: null,
            commitTag: commitTopic(recoverySecret),
            rendezvousTag: rendezvousTopic(recoverySecret),
          },
        }),
      ),
    )
    const server = new ScriptedRecoveryHub(genesis.publicKey)
    server.chain = {
      ...server.chain,
      info: async () => {
        throw new Error('chain offline')
      },
    }
    const host = new ReceiverHost({
      hub: server.connection('alice'),
      localDID: 'alice',
      recoverySecret,
      members: ['alice'],
      recovery,
      hubAnchor,
      registrationStore: stores.registrationStore,
      adoptionObligations: createAdoptionStore().port,
    })
    const peer = open(host)
    await vi.waitFor(() => expect(host.count('onError')).toBeGreaterThan(0))
    await close(peer)
    expect(host.errors()).not.toEqual([])
    expect(host.anchorStore.count('load')).toBeGreaterThan(0)
    expectNoTypeError(host)
  })
})
