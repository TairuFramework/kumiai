import { encodeEventFrame } from '@kumiai/broadcast'
import {
  commitKeyRotation,
  commitLedgerEntries,
  decodeClientState,
  encodeClientState,
  GroupRestoreError as InvalidCandidateError,
  restoreGroup,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  type AppFrameRef,
  AppFrameStorageError,
  bindDurableClock,
  type ControlSnapshot,
  type ControlStore,
  digestAppliedCommit,
  durableClockOf,
  type Operation,
  type PendingAppFrame,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { describe, expect, test } from 'vitest'

import {
  simpleHandleAccess,
  type UnmanagedControlReadScope,
  type UnmanagedHandleAccess,
} from '../src/access.js'
import { createControlBuildPort } from '../src/control-build.js'
import { decodeControlJournal } from '../src/control-journal.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS } from '../src/mls.js'
import {
  createRealGroup,
  persistedTestAccess,
  type RealGroup,
  testGroupMLSDependencies,
  testHandleAccess,
} from './fixtures/real-group.js'
import {
  createTransactionalAccess,
  createTransactionalStore,
  RevisionConflictError,
} from './fixtures/transactional-access.js'

const utf8 = new TextEncoder()
const aad = utf8.encode('topic')

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function failureOf(work: () => unknown): Promise<unknown> {
  try {
    await work()
  } catch (error) {
    return error
  }
  throw new Error('expected a failure')
}

function frameRef(id: string): AppFrameRef {
  return {
    groupID: 'transactional-access',
    incarnation: 1,
    procedure: 'posted',
    id,
    topicID: 'topic',
    protocol: 'chat',
    segment: 1,
    position: '000000000001',
  }
}

async function setup(name: string) {
  const group: RealGroup = await createRealGroup(1, name)
  const receiver = group.members[0]
  if (receiver == null) throw new Error('missing receiver')
  const store = createTransactionalStore(receiver.handle)
  const host = await createTransactionalAccess(receiver, store)
  const crypto = createGroupCrypto({ access: host.access, pending: host.pending })
  const sender = createGroupCrypto({
    access: testHandleAccess({ handle: () => group.committer.handle, adopt: () => {} }),
  })
  const seal = async (text: string) =>
    await sender.wrap({ bytes: encodeEventFrame({ prc: 'posted', data: { text } }), aad })
  return { group, store, host, crypto, seal }
}

test.each([
  ['simple', 'returned'],
  ['simple', 'rejected'],
  ['transactional', 'returned'],
  ['transactional', 'rejected'],
] as const)('%s readControl refresh expires after its callback %s', async (kind, outcome) => {
  const { group, host } = await setup(`control-refresh-${kind}-${outcome}`)
  const access =
    kind === 'transactional'
      ? host.access
      : testHandleAccess({ handle: () => group.committer.handle, adopt: () => {} })
  let scope!: UnmanagedControlReadScope
  const callbackError = new Error('callback failed')
  const reading = access.readControl(async (owned) => {
    scope = owned
    expect((await owned.refresh()).source).toEqual(owned.source)
    if (outcome === 'rejected') throw callbackError
  })
  if (outcome === 'rejected') await expect(reading).rejects.toBe(callbackError)
  else await reading
  await expect(scope.refresh()).rejects.toThrow('Control read scope has ended')
})

describe('transactional access: atomic durable open', () => {
  test('transactional readControl uses committed receive state before open publication', async () => {
    const { store, host, seal } = await setup('group-A')
    const sealed = await seal('hello')
    const committed = deferred()
    const release = deferred()
    const crypto = createGroupCrypto({
      access: host.access,
      pending: bindDurableClock(Reflect.get(host.pending, durableClockOf), {
        ...host.pending,
        persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
          await host.pending.persistOpened(state, record)
          committed.resolve()
          await release.promise
        },
      }),
    })
    const before = encodeClientState(host.live().state)
    const opening = crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') })
    await committed.promise
    expect(encodeClientState(host.live().state)).toEqual(before)
    const row = store.snapshot()
    expect(row.state).not.toEqual(before)
    try {
      await host.access.readControl(async (scope) => {
        expect(encodeClientState(scope.handle.state)).toEqual(row.state)
        expect(scope.source.stateVersion).toBe(row.revision)
        expect(scope.source.key).toEqual({ groupID: 'group-A', incarnation: 1 })
        const reader = createGroupCrypto({
          access: testHandleAccess({
            handle: () => scope.handle,
            adopt: () => {},
            stateVersion: () => row.revision,
          }),
        })
        await expect(reader.unwrap({ bytes: sealed, expectedAAD: aad })).rejects.toThrow(
          'Desired gen in the past',
        )
        const refreshed = await scope.refresh()
        expect(encodeClientState(refreshed.handle.state)).toEqual(row.state)
        expect(refreshed.source.stateVersion).toBe(row.revision)
      })
    } finally {
      release.resolve()
    }
    await opening
    expect(encodeClientState(host.live().state)).toEqual(row.state)
  })
  test('the working handle is published only after the write commits, and the lock is free meanwhile', async () => {
    const { store, host, crypto, seal } = await setup('tx-publish-on-commit')
    const sealed = await seal('hello')
    const before = host.live()
    const entered = deferred()
    const release = deferred()
    store.beforeWrite = async () => {
      entered.resolve()
      await release.promise
    }

    const opening = crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') })
    await entered.promise
    // The write is pending: a read takes the lock and sees the handle from before the open.
    expect(await host.access.read((handle) => handle)).toBe(before)
    expect(store.records.size).toBe(0)
    release.resolve()

    const opened = await opening
    expect(opened.payload).toEqual(encodeEventFrame({ prc: 'posted', data: { text: 'hello' } }))
    expect(store.records.has('f1')).toBe(true)
    expect(store.snapshot().revision).toBe(1)
    expect(host.live()).not.toBe(before)
  })

  test('a revision conflict retries from a fresh handle and consumes the key once', async () => {
    const { store, crypto, seal } = await setup('tx-conflict')
    const sealed = await seal('hello')
    let writes = 0
    store.beforeWrite = () => {
      writes += 1
      if (writes === 1) store.bump()
    }

    await expect(
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    ).resolves.toMatchObject({ senderDID: expect.any(String) })
    expect(writes).toBe(2)
    expect([...store.records.keys()]).toEqual(['f1'])
    expect(store.snapshot().revision).toBe(2)
    await expect(
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    ).rejects.not.toBeInstanceOf(AppFrameStorageError)
    expect(store.records.size).toBe(1)
  })

  test('a failed write keeps the key, the row and the live handle', async () => {
    const { store, host, crypto, seal } = await setup('tx-storage-failure')
    const sealed = await seal('hello')
    const before = { live: host.live(), row: store.snapshot() }
    store.beforeWrite = () => {
      throw new Error('disk failed')
    }

    const failure = await failureOf(() =>
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    )
    expect(failure).toBeInstanceOf(AppFrameStorageError)
    expect((failure as Error).cause).toMatchObject({ message: 'disk failed' })
    expect(host.live()).toBe(before.live)
    expect(store.snapshot()).toBe(before.row)
    expect(store.records.size).toBe(0)

    store.beforeWrite = undefined
    await expect(
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    ).resolves.toMatchObject({
      payload: encodeEventFrame({ prc: 'posted', data: { text: 'hello' } }),
    })
    expect(store.records.size).toBe(1)
  })

  test('a stale same-epoch save after an open is rejected', async () => {
    const { store, host, crypto, seal } = await setup('tx-stale-save')
    const stale = store.snapshot()
    await crypto.unwrap({ bytes: await seal('hello'), expectedAAD: aad, frame: frameRef('f1') })
    const opened = store.snapshot()
    expect(Number(host.live().epoch)).toBe(host.access.epoch())

    await expect(store.save(stale.revision, stale.state, stale.ledger)).rejects.toBeInstanceOf(
      RevisionConflictError,
    )
    expect(store.snapshot()).toBe(opened)
  })

  test('an earlier save is ordered ahead of the open', async () => {
    const { store, crypto, seal } = await setup('tx-save-order')
    const sealed = await seal('hello')
    const row = store.snapshot()
    const hold = deferred()
    let holding = true
    store.beforeWrite = async () => {
      if (!holding) return
      holding = false
      await hold.promise
    }
    // Issued first and delayed: the open's write queues behind it and must retry past it.
    const earlier = store.save(row.revision, row.state, row.ledger)
    const opening = crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') })
    hold.resolve()
    await earlier
    await opening
    expect(store.snapshot().revision).toBe(2)
    expect(store.records.size).toBe(1)
  })

  test('a rolled-back mutation publishes nothing', async () => {
    const { store, host } = await setup('tx-rollback')
    const before = { live: host.live(), row: store.snapshot() }
    await expect(
      host.access.mutate(async (handle) => {
        await handle.encrypt({ plaintext: utf8.encode('spent') })
        throw new Error('transaction rolled back')
      }),
    ).rejects.toThrow('transaction rolled back')
    expect(host.live()).toBe(before.live)
    expect(store.snapshot()).toBe(before.row)
  })

  test('a duplicate frame ID keeps its first record and consumes the key once', async () => {
    const { store, crypto, seal } = await setup('tx-duplicate')
    const earlier = {
      epoch: 1,
      idempotencyKey: JSON.stringify([
        'kumiai/frame/v1',
        'transactional-access',
        1,
        'topic',
        '000000000001',
        'chat',
        'posted',
      ]),
      frame: frameRef('f1'),
      payload: utf8.encode('first'),
      senderDID: 'did:example:first',
    }
    store.records.set('f1', earlier)
    const sealed = await seal('hello')

    await crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') })
    expect(store.records.get('f1')).toBe(earlier)
    const revision = store.snapshot().revision
    await expect(
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    ).rejects.not.toBeInstanceOf(AppFrameStorageError)
    expect(store.snapshot().revision).toBe(revision)
  })

  test('wrong AAD and unopenable bytes keep their own errors and write nothing', async () => {
    const { store, crypto, seal } = await setup('tx-open-errors')
    const sealed = await seal('hello')
    for (const [bytes, expectedAAD] of [
      [sealed, utf8.encode('other topic')],
      [new Uint8Array([0, 1, 2]), aad],
    ] as const) {
      const failure = await failureOf(() =>
        crypto.unwrap({ bytes, expectedAAD, frame: frameRef('f1') }),
      )
      expect(failure).toBeInstanceOf(Error)
      expect(failure).not.toBeInstanceOf(AppFrameStorageError)
    }
    expect(store.snapshot().revision).toBe(0)
    expect(store.records.size).toBe(0)
  })

  test('pending list and complete do not wait on the handle lock', async () => {
    const { host, crypto } = await setup('tx-pending-outside')
    const hold = deferred()
    const entered = deferred()
    const holding = host.access.read(async () => {
      entered.resolve()
      await hold.promise
    })
    await entered.promise
    await expect(crypto.pending?.list()).resolves.toEqual([])
    await expect(crypto.pending?.complete('none')).resolves.toBeUndefined()
    hold.resolve()
    await holding
  })

  test('the stored state is the state the live handle publishes', async () => {
    const { store, host, crypto, seal } = await setup('tx-stored-state')
    await crypto.unwrap({ bytes: await seal('hello'), expectedAAD: aad, frame: frameRef('f1') })
    expect(store.snapshot().state).toEqual(encodeClientState(host.live().state))
  })
})

describe('adapter faults around a durable open', () => {
  test('a fault the adapter raises outside the open is a storage error, so the lane retries', async () => {
    const { host, seal } = await setup('tx-adapter-fault')
    const sealed = await seal('hello')
    const failing = {
      ...host.access,
      open: async () => {
        throw new Error('restore failed')
      },
    }
    const crypto = createGroupCrypto({
      access: bindDurableClock(Reflect.get(host.access, durableClockOf), failing),
      pending: host.pending,
    })
    const failure = await failureOf(() =>
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    )
    expect(failure).toBeInstanceOf(AppFrameStorageError)
    expect((failure as Error).cause).toMatchObject({ message: 'restore failed' })
  })

  test('a fault from the staging callback handed to the open is a storage error, and the frame still opens', async () => {
    const { host, seal } = await setup('tx-staging-fault')
    const sealed = await seal('hello')
    let busy = true
    const staging: UnmanagedHandleAccess = {
      ...host.access,
      open: ({ fn, persistOpened }) =>
        host.access.open({
          fn: (handle, stage) =>
            fn(handle, async (state, record) => {
              if (busy) throw new Error('SQLITE_BUSY')
              await stage(state, record)
            }),
          persistOpened,
        }),
    }
    const crypto = createGroupCrypto({
      access: bindDurableClock(Reflect.get(host.access, durableClockOf), staging),
      pending: host.pending,
    })
    const failure = await failureOf(() =>
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    )
    expect(failure).toBeInstanceOf(AppFrameStorageError)
    expect((failure as Error).cause).toMatchObject({ message: 'SQLITE_BUSY' })

    busy = false
    await expect(
      crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') }),
    ).resolves.toMatchObject({
      payload: encodeEventFrame({ prc: 'posted', data: { text: 'hello' } }),
    })
  })
})

test('an open cannot publish over a newer mutation that committed after its write', async () => {
  const { store, host, crypto, seal } = await setup('tx-publish-order')
  const sealed = await seal('hello')
  const writing = deferred()
  const release = deferred()
  let first = true
  store.beforeWrite = async () => {
    if (!first) return
    first = false
    writing.resolve()
    await release.promise
  }
  const opening = crypto.unwrap({ bytes: sealed, expectedAAD: aad, frame: frameRef('f1') })
  await writing.promise
  // Hold the lock so the mutation queues ahead of the open's publish.
  const hold = deferred()
  const holding = host.access.read(async () => {
    await hold.promise
  })
  const mutating = host.access.mutate(async (handle) => {
    await handle.encrypt({ plaintext: utf8.encode('later') })
  })
  release.resolve()
  await new Promise((resolve) => setTimeout(resolve, 20))
  hold.resolve()
  await Promise.all([opening, holding, mutating])

  expect(store.snapshot().revision).toBe(2)
  expect(encodeClientState(host.live().state)).toEqual(store.snapshot().state)
})

test('a bootstrap whose host callback throws after the write still publishes the stored ledger', async () => {
  const group = await createRealGroup(1, 'tx-bootstrap-callback')
  const member = group.members[0]
  if (member == null) throw new Error('missing member')
  const note = await signLedgerEntry({
    identity: group.committer.identity,
    entry: {
      type: 'app.note',
      groupID: group.committer.handle.groupID,
      subject: group.committer.identity.id,
      value: 'missed',
    },
  })
  group.committer.handle = (
    await commitLedgerEntries({ group: group.committer.handle, tokens: [note] })
  ).newGroup
  // Rejoin through recovery, which leaves the ledger incomplete until a bootstrap.
  const requester = createGroupMLS({
    ...testGroupMLSDependencies(
      persistedTestAccess({
        handle: () => member.handle,
        adopt: (next) => {
          member.handle = next
        },
      }),
    ),
    identity: member.identity,
    entrySlot: member.slot,
  })
  const responder = createGroupMLS({
    ...testGroupMLSDependencies(
      testHandleAccess({ handle: () => group.committer.handle, adopt: () => {} }),
    ),
    identity: group.committer.identity,
    entrySlot: group.committer.slot,
  })
  const { request, requestKey } = await requester.createRecoveryRequest({
    requestID: 'tx-bootstrap',
  })
  const recovered = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID: 'tx-bootstrap',
    requestKey,
  })
  if (recovered == null || 'renewalRequired' in recovered) throw new Error('expected recovery')
  await recovered.onAccepted(() => ({
    mutationID: crypto.randomUUID(),
    changes: { deleteRejoin: true },
  }))

  const store = createTransactionalStore(member.handle)
  const host = await createTransactionalAccess(member, store, {
    onLedgerEntries: () => {
      throw new Error('host callback failed')
    },
  })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(host.access, store.control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  expect(await mls.isLedgerComplete()).toBe(false)
  const tokens = await group.committer.handle.getLedger()

  await mls.bootstrapLedger(tokens)

  expect(store.snapshot().ledger).toEqual(tokens)
  expect(host.live().ledgerTokens).toEqual(tokens)
  expect(await mls.isLedgerComplete()).toBe(true)
})

test('transactional build uses committed open state before delayed publication', async () => {
  const { store, host, seal } = await setup('control-open')
  const intent: Operation & { stage: 'intent' } = {
    id: 'rotation',
    kind: 'rotation',
    revokes: false,
    body: new Uint8Array(),
    seq: 1,
    enqueuedAt: 1,
    deadline: 30_001,
    stage: 'intent',
  }
  await store.control.apply(
    { putOperations: [intent], cursor: { position: null, epoch: Number(host.live().epoch) } },
    'intent',
  )
  const sealed = await seal('hello')
  const committed = deferred()
  const release = deferred()
  const crypto = createGroupCrypto({
    access: host.access,
    pending: bindDurableClock(Reflect.get(host.pending, durableClockOf), {
      ...host.pending,
      persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
        await host.pending.persistOpened(state, record)
        committed.resolve()
        await release.promise
      },
    }),
  })
  const opening = crypto.unwrap({
    bytes: sealed,
    expectedAAD: aad,
    frame: frameRef('control-open'),
  })
  await committed.promise
  const row = store.snapshot()
  const port = createControlBuildPort({
    access: host.access,
    control: store.control,
    saveBuilt: store.saveBuilt,
    restoreCandidate: async (bytes) => {
      const state = decodeClientState(bytes)
      if (state === undefined) throw new InvalidCandidateError('Invalid candidate')
      return restoreGroup({
        state,
        credential: host.live().credential,
        ledgerEntries: store.snapshot().ledger,
      })
    },
    now: () => 10,
    newID: () => cryptoRandomID(),
    build: async (_op, group) => {
      const rotated = await commitKeyRotation(group)
      return {
        commit: rotated.commitMessage,
        epoch: Number(group.epoch),
        incarnation: 1,
        authenticatorBefore: group.state.keySchedule.epochAuthenticator.slice(),
        digest: digestAppliedCommit(rotated.commitMessage),
        bodies: [],
        journal: encodeClientState(rotated.newGroup.state),
        welcome: null,
      }
    },
  })
  try {
    expect(
      (
        await port.prepareBuild(intent, async (_built, seal) => ({
          payload: seal.sealed,
          publishID: 'rotation',
          expectedHead: null,
        }))
      ).kind,
    ).toBe('saved')
    const slot = store.snapshot().control.commitOnce
    if (slot === null) throw new Error('Missing retained build')
    const journal = decodeControlJournal(slot.journal)
    expect(journal.sourceState).toEqual(row.state)
    expect(journal.source.stateVersion).toBe(row.revision)
    await host.access.readControl(async ({ handle }) => {
      await expect(handle.decrypt({ message: sealed, expectedAAD: aad })).rejects.toThrow(
        'Desired gen in the past',
      )
    })
  } finally {
    release.resolve()
  }
  await opening
  expect(store.snapshot().state).toEqual(row.state)
})

function cryptoRandomID(): string {
  return globalThis.crypto.randomUUID()
}

test.each(['simple', 'transactional'] as const)(
  '%s control loads use the supplied store and expire across release',
  async (kind) => {
    const { store, host } = await setup(`control-load-${kind}`)
    const key = store.control.key
    const access =
      kind === 'transactional'
        ? host.access
        : simpleHandleAccess({
            key,
            stateVersion: () => 0,
            handle: host.live,
            adopt: () => {},
          })
    let scope!: UnmanagedControlReadScope
    const pending = defer<ControlSnapshot>()
    const started = defer<void>()
    const supplied: ControlStore = {
      ...store.control,
      load: () => {
        started.resolve()
        return pending.promise
      },
    }
    let loading!: Promise<ControlSnapshot>
    await access.readControl(async (owned) => {
      scope = owned
      expect(await owned.loadControl(store.control)).toEqual(await store.control.load())
      const foreign = { ...supplied, key: { ...key, incarnation: 2 } }
      await expect(owned.loadControl(foreign)).rejects.toMatchObject({
        name: 'DisplacedGroupHandleError',
      })
      loading = owned.loadControl(supplied)
      await started.promise
    })
    pending.resolve(await store.control.load())
    await expect(loading).rejects.toThrow('Control read scope has ended')
    await expect(scope.loadControl(store.control)).rejects.toThrow('Control read scope has ended')
  },
)
