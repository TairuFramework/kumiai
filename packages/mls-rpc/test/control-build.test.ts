import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitKeyRotation,
  createInvite,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  encodeGroupAnchor,
  GroupRestoreError as InvalidCandidateError,
  restoreGroup,
} from '@kumiai/mls'
import {
  type AdoptionExpected,
  applyChanges,
  asLogPosition,
  bindDurableClock,
  type ControlSlot,
  ControlWriteNotCommittedError,
  digestAppliedCommit,
  forkEventID,
  type GroupCrypto,
  type HostBuilt,
  type Operation,
  recoveryUnavailableEventID,
  StorageOutcomeUnknownError,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createControlBuildPort, createPersistenceBuildSaver } from '../src/control-build.js'
import { controlCompatible } from '../src/control-compat.js'
import { decodeControlJournal, encodeControlJournal } from '../src/control-journal.js'
import { groupDurableVersion } from '../src/durable-clock.js'
import { memoryFaults } from '../src/memory-faults.js'
import { createMemoryGroupPersistence } from '../src/memory-group-persistence.js'
import { createIncarnationStores } from '../src/memory-incarnation-stores.js'
import { createMemoryTransaction } from '../src/memory-transaction.js'
import { createOwnerQueues } from '../src/owner-queue.js'
import {
  DisplacedGroupHandleError,
  GroupStateConflictError,
  PersistencePhaseError,
  ReentrantOwnershipError,
} from '../src/persistence-errors.js'
import type { OwnershipContextPort } from '../src/persistence-types.js'
import { createDeterministicAtRestCodec } from './fixtures/at-rest.js'
import { preparedTransition } from './fixtures/closing.js'
import { createRetainingOwnershipContext } from './fixtures/ownership-context.js'
import { createRealGroup, type RealMember } from './fixtures/real-group.js'
import {
  installSeed,
  makeStorageSeed,
  nextChange,
  writeInstallationCheckpoint,
} from './fixtures/storage-seed.js'
import { createTransactionalStore } from './fixtures/transactional-access.js'

const intent: Operation & { stage: 'intent' } = {
  id: 'operation',
  kind: 'rotation',
  revokes: false,
  body: new Uint8Array(),
  seq: 1,
  enqueuedAt: 1,
  deadline: 30_001,
  stage: 'intent',
}

async function setup(member?: RealMember, ownershipContext?: OwnershipContextPort) {
  const key = { groupID: 'build', incarnation: 1 }
  const db = createMemoryTransaction({ rows: {} })
  let inTransaction = false
  const atRest = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(67) })
  const groups = createMemoryGroupPersistence({
    owners: createOwnerQueues(),
    db: {
      ...db,
      async transact(scope, work, options) {
        return db.transact(
          scope,
          async (tx) => {
            inTransaction = true
            try {
              return await work(tx)
            } finally {
              inTransaction = false
            }
          },
          options,
        )
      },
    },
    atRest,
    providerID: 'build',
    ownershipContext,
  })
  let seed = await makeStorageSeed({
    id: key.groupID,
    incarnation: 1,
    epoch: 0,
    mode: 'real-mls',
  })
  if (member !== undefined) {
    const handle = member.handle
    const epoch = Number(handle.epoch)
    const authenticator = handle.state.keySchedule.epochAuthenticator.slice()
    seed = {
      ...seed,
      state: {
        ...seed.state,
        epoch,
        epochAuthenticator: authenticator,
        state: encodeClientState(handle.state),
        credential: handle.credential,
        ledger: handle.ledgerTokens,
      },
      trust: {
        ...seed.trust,
        genesisAnchor: encodeGroupAnchor(handle.anchor),
        installed: { ...key, epoch, authenticator },
        signerTree: structuredClone(handle.state.ratchetTree),
        registry: structuredClone(handle.registry),
        credential: handle.credential,
        ledger: handle.ledgerTokens,
        spentEpochAuthenticators: [authenticator],
      },
      confirmedTranscriptHash: handle.state.groupContext.confirmedTranscriptHash.slice(),
    }
  }
  await installSeed(groups, seed, 'seed')
  if (seed.state.state === null) throw new Error('missing seed state')
  const state = decodeClientState(seed.state.state)
  if (state == null) throw new Error('missing state')
  let handle = await restoreGroup({
    state,
    credential: seed.trust.credential,
    ledgerEntries: seed.state.ledger,
  })
  const control = groups.ports(key).control
  await control.apply(
    { putOperations: [intent], cursor: { position: null, epoch: seed.state.epoch } },
    'intent',
  )
  const access = bindDurableClock(
    groupDurableVersion(groups, key.groupID),
    simpleHandleAccess({
      key,
      handle: () => handle,
      adopt: () => {},
      stateVersion: async () => {
        const state = await groups.loadState(key)
        if (state === null) throw new Error('missing state row')
        return state.version
      },
    }),
  )
  let nestedAccessCalls = 0
  let owned = false
  const read = access.read
  const readControl = access.readControl
  access.read = (fn) => {
    if (owned) {
      nestedAccessCalls++
      throw new Error('nested access')
    }
    return read(fn)
  }
  access.readControl = (fn) => {
    if (owned) {
      nestedAccessCalls++
      throw new Error('nested control access')
    }
    return readControl(async (scope) => {
      owned = true
      try {
        return await fn(scope)
      } finally {
        owned = false
      }
    })
  }
  const cryptoTransactions: Array<boolean> = []
  const runtime = createRuntime()
  const sealRuntime = {
    ...runtime,
    getRandomValues: ((bytes) => {
      cryptoTransactions.push(inTransaction)
      return runtime.getRandomValues(bytes)
    }) as typeof runtime.getRandomValues,
  }
  const saver = createPersistenceBuildSaver({ persistence: groups, key })
  let buildCalls = 0
  let frameCalls = 0
  const build = async (_op: Operation, supplied: typeof handle): Promise<HostBuilt> => {
    expect(inTransaction).toBe(false)
    expect(supplied).not.toBe(handle)
    expect(supplied.state).not.toBe(handle.state)
    expect(supplied.state.keySchedule.epochAuthenticator).toEqual(
      handle.state.keySchedule.epochAuthenticator,
    )
    buildCalls++
    const rotation = await commitKeyRotation(supplied)
    return {
      commit: rotation.commitMessage,
      epoch: Number(handle.epoch),
      incarnation: 1,
      authenticatorBefore: handle.state.keySchedule.epochAuthenticator.slice(),
      digest: digestAppliedCommit(rotation.commitMessage),
      bodies: ['body'],
      journal: encodeClientState(rotation.newGroup.state),
      welcome: null,
    }
  }
  const framed = { payload: new Uint8Array([1, 2, 3]), publishID: 'publish', expectedHead: null }
  const frame = async (
    _built: Omit<HostBuilt, 'journal'>,
    seal: Awaited<ReturnType<GroupCrypto['sealEntries']>>,
  ) => {
    expect(inTransaction).toBe(false)
    frameCalls++
    const result = seal
    expect(result.epoch).toBe(seed.state.epoch)
    return framed
  }
  const make = (saveBuilt = saver, now = () => 10, builder = build) =>
    createControlBuildPort({
      access,
      control,
      build: builder,
      saveBuilt: bindDurableClock(groupDurableVersion(groups, key.groupID), saveBuilt),
      now,
      newID: () => crypto.randomUUID(),
      runtime: sealRuntime,
      restoreCandidate: async (bytes) => {
        const state = decodeClientState(bytes)
        if (state === undefined) throw new InvalidCandidateError('Invalid candidate')
        return restoreGroup({
          state,
          credential: handle.credential,
          ledgerEntries: handle.ledgerTokens,
        })
      },
    })
  const source = async (): Promise<AdoptionExpected> =>
    access.readControl(async (scope) => scope.source)
  const slot = async (): Promise<ControlSlot> => ({
    opID: intent.id,
    kind: intent.kind,
    revokes: intent.revokes,
    enqueuedAt: intent.enqueuedAt,
    deadline: intent.deadline,
    epoch: seed.state.epoch,
    incarnation: 1,
    authenticatorBefore: handle.state.keySchedule.epochAuthenticator.slice(),
    digest: 'commit',
    payloadDigest: 'full-payload',
    ...framed,
    head: null,
    bodies: [],
    welcome: null,
    journal: encodeControlJournal({
      version: 1,
      source: await source(),
      checkpoint: null,
      sourceState: encodeClientState(handle.state),
      sourceCredential: handle.credential,
      sourceLedger: handle.ledgerTokens,
      candidate: new Uint8Array([7]),
    }),
  })
  return {
    key,
    db,
    groups,
    atRest,
    seed,
    setHandle: (next: typeof handle) => {
      handle = next
    },
    control,
    access,
    saver,
    make,
    source,
    slot,
    frame,
    framed,
    get handle() {
      return handle
    },
    counts: () => ({ buildCalls, frameCalls }),
    nestedAccessCalls: () => nestedAccessCalls,
    cryptoTransactions,
  }
}

test('raw built-save rejects changed version', async () => {
  const host = await setup()
  const built = await host.slot()
  const expected = await host.source()
  await host.control.apply(
    { putOutcomes: [{ id: 'other', opID: null, at: 3, kind: 'unknown' }] },
    'version',
  )
  const before = host.db.snapshot()
  expect(await host.saver(intent, built, expected, 'stale')).toBe('moved')
  expect(host.db.snapshot()).toEqual(before)
  expect(await host.control.lastMutation()).toBe('version')
})

test('version-only preparation retry refreshes under owned access', async () => {
  const host = await setup()
  let attempts = 0
  let secondExpected: AdoptionExpected | undefined
  let freshVersion: number | undefined
  const prematureOutcomes: Array<unknown> = []
  const publications: Array<Parameters<typeof fetch>> = []
  const network = vi.spyOn(globalThis, 'fetch').mockImplementation(async (...request) => {
    publications.push(request)
    throw new Error('Unexpected publication during preparation')
  })
  const port = host.make(async (op, slot, expected, id) => {
    attempts++
    if (attempts === 1) {
      await host.control.apply({ putOutcomes: [] }, 'bump')
      const state = await host.groups.loadState(host.key)
      if (state === null) throw new Error('Missing refreshed state')
      freshVersion = state.version
    } else secondExpected = expected
    prematureOutcomes.push(...(await host.control.load()).outcomes)
    return host.saver(op, slot, expected, id)
  })
  try {
    expect((await port.prepareBuild(intent, host.frame)).kind).toBe('saved')
    expect(attempts).toBe(2)
    expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
    const saved = await host.control.load()
    if (saved.commitOnce === null) throw new Error('missing slot')
    expect(saved.commitOnce?.payload).toEqual(host.framed.payload)
    expect(saved.commitOnce?.publishID).toBe(host.framed.publishID)
    expect(secondExpected?.stateVersion).toBeGreaterThan(
      decodeControlJournal(saved.commitOnce.journal).source.stateVersion,
    )
    prematureOutcomes.push(...saved.outcomes)
    expect(secondExpected?.stateVersion).toBe(freshVersion)
    expect(host.nestedAccessCalls()).toBe(0)
    expect(prematureOutcomes).toEqual([])
    expect(publications).toEqual([])
  } finally {
    network.mockRestore()
  }
})

test('proposal between build and save moves the build', async () => {
  const host = await setup()
  const entered = defer<void>()
  const release = defer<void>()
  let attempts = 0
  const port = host.make(async (op, slot, expected, id) => {
    attempts++
    if (attempts === 1) {
      entered.resolve()
      await release.promise
    }
    return host.saver(op, slot, expected, id)
  })
  const preparing = port.prepareBuild(intent, host.frame)
  try {
    await entered.promise
    const stored = await host.groups.loadState(host.key)
    if (stored === null || stored.deleted || stored.state === null)
      throw new Error('Missing stored state')
    const state = decodeClientState(stored.state)
    if (state === undefined) throw new Error('Invalid stored state')
    const bare = await restoreGroup({
      state,
      credential: stored.credential,
      ledgerEntries: stored.ledger,
    })
    const own = 2 * state.privatePath.leafIndex
    const generation = state.secretTree.leafNodes[own]?.handshake.generation ?? 0
    await bare.proposeSelfRemoval()
    expect(bare.state.secretTree.leafNodes[own]?.handshake.generation).toBe(generation + 1)
    await host.groups.transition(
      await nextChange(host.groups, host.key.groupID, 'own-proposal'),
      async (stores) => {
        await stores.incarnation(1).state.save(
          { ...stored, version: stored.version + 1, state: encodeClientState(bare.state) },
          {
            key: host.key,
            stateVersion: stored.version,
            identity: {
              ...host.key,
              epoch: stored.epoch,
              authenticator: stored.epochAuthenticator,
            },
          },
        )
      },
    )
    host.setHandle(bare)
    release.resolve()
    expect((await preparing).kind).toBe('moved')
    expect(attempts).toBe(1)
    expect((await host.control.load()).commitOnce).toBeNull()
    expect((await host.control.load()).operations).toEqual([intent])
  } finally {
    release.resolve()
    await preparing
  }
})

test.each([
  { progress: 'app receive', kind: 'saved', attempts: 2 },
  { progress: 'processed commit', kind: 'moved', attempts: 1 },
] as const)('$progress between build and save gives $kind', async (row) => {
  const real = await createRealGroup(1, 'build')
  const member = real.members[0]
  if (member === undefined) throw new Error('Missing receiver')
  const host = await setup(member)
  let attempts = 0
  let freshVersion: number | undefined
  let retriedVersion: number | undefined
  let prepared: ControlSlot | undefined
  const port = host.make(async (op, slot, expected, id) => {
    attempts++
    if (attempts === 1) {
      prepared = structuredClone(slot)
      const stored = await host.groups.loadState(host.key)
      if (stored === null || stored.deleted || stored.state === null)
        throw new Error('Missing stored state')
      const state = decodeClientState(stored.state)
      if (state === undefined) throw new Error('Invalid stored state')
      const bare = await restoreGroup({
        state,
        credential: stored.credential,
        ledgerEntries: stored.ledger,
      })
      if (row.progress === 'app receive') {
        const opened = await bare.decrypt({
          message: await real.committer.handle.encrypt({ plaintext: new Uint8Array([42]) }),
        })
        expect(opened.payload).toEqual(new Uint8Array([42]))
      } else {
        const rotation = await commitKeyRotation(real.committer.handle)
        await bare.processMessage({ message: rotation.commitMessage })
        expect(bare.epoch).toBe(BigInt(stored.epoch + 1))
      }
      const next = {
        ...stored,
        version: stored.version + 1,
        epoch: Number(bare.epoch),
        epochAuthenticator: bare.state.keySchedule.epochAuthenticator.slice(),
        state: encodeClientState(bare.state),
      }
      expect(next.state).not.toEqual(stored.state)
      const change = await nextChange(
        host.groups,
        host.key.groupID,
        'receive-between-build-and-save',
      )
      await host.groups.transition(change, async (stores) => {
        await stores.incarnation(1).state.save(next, {
          key: host.key,
          stateVersion: stored.version,
          identity: {
            ...host.key,
            epoch: stored.epoch,
            authenticator: stored.epochAuthenticator,
          },
        })
        if (row.progress === 'processed commit') {
          const trust = await stores.trust.load()
          if (trust === null) throw new Error('Missing trust')
          await stores.trust.save({
            ...trust,
            installed: { ...host.key, epoch: next.epoch, authenticator: next.epochAuthenticator },
          })
          await writeInstallationCheckpoint(stores, {
            key: host.key,
            handle: bare,
            mutationID: change.mutationID,
            stateVersion: next.version,
          })
        }
      })
      host.setHandle(bare)
      freshVersion = next.version
    } else {
      retriedVersion = expected.stateVersion
      expect(slot).toEqual(prepared)
    }
    return host.saver(op, slot, expected, id)
  })
  expect((await port.prepareBuild(intent, host.frame)).kind).toBe(row.kind)
  expect(attempts).toBe(row.attempts)
  expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
  const saved = await host.control.load()
  if (row.kind === 'saved') {
    expect(retriedVersion).toBe(freshVersion)
    expect(saved.commitOnce).toEqual(prepared)
    expect(saved.operations).toEqual([])
  } else {
    expect(saved.commitOnce).toBeNull()
    expect(saved.operations).toEqual([intent])
  }
})

test.each([
  'key',
  'epoch',
  'authenticator',
  'checkpoint',
  'cursor epoch',
  'queue',
  'missing',
  'deleted',
] as const)('raw built-save rejects a moved guard without access refresh: %s', async (move) => {
  const host = await setup()
  const built = await host.slot()
  const source = await host.source()
  if (source.identity === null) throw new Error('Missing identity')
  const expected = move === 'key' ? { ...source, key: { ...source.key, groupID: 'other' } } : source
  const transition = host.groups.transition
  host.groups.transition = (change, work) =>
    transition(change, async (stores) =>
      work({
        ...stores,
        incarnation: (incarnation) => {
          const rows = stores.incarnation(incarnation)
          return {
            ...rows,
            state: {
              ...rows.state,
              load: async () => {
                const state = await rows.state.load()
                if (state === null || state.deleted) throw new Error('Missing state')
                if (move === 'missing') return null
                if (move === 'deleted') return { ...state, deleted: true }
                if (move === 'epoch') return { ...state, epoch: state.epoch + 1 }
                if (move === 'authenticator')
                  return { ...state, epochAuthenticator: new Uint8Array([0]) }
                return state
              },
            },
            control: {
              ...rows.control,
              load: async () => {
                const snapshot = await rows.control.load()
                if (move === 'checkpoint')
                  snapshot.cursor = { position: asLogPosition('2'), epoch: 0 }
                if (move === 'cursor epoch') snapshot.cursor = { position: null, epoch: 1 }
                if (move === 'queue') snapshot.operations = [{ ...intent, id: 'first', seq: 0 }]
                return snapshot
              },
            },
          }
        },
      }),
    )
  const before = host.db.snapshot()
  const marker = await host.control.lastMutation()
  expect(await host.saver(intent, built, expected, 'moved')).toBe('moved')
  expect(host.db.snapshot()).toEqual(before)
  expect(await host.control.lastMutation()).toBe(marker)
  expect(host.counts()).toEqual({ buildCalls: 0, frameCalls: 0 })
})

test('preparation framing does not reenter access', async () => {
  const host = await setup()
  const nested = () => {
    throw new Error('nested access')
  }
  const readControl = host.access.readControl
  const read = host.access.read
  const guarded: typeof readControl = (fn) =>
    readControl(async (scope) => {
      host.access.read = nested
      host.access.readControl = nested
      try {
        return await fn(scope)
      } finally {
        host.access.read = read
        host.access.readControl = guarded
      }
    })
  host.access.readControl = guarded
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
})

test('same-source direct and queued preparation share one slot', async () => {
  const host = await setup()
  const port = host.make()
  expect((await port.prepareBuild(intent, host.frame)).kind).toBe('saved')
  const second = { ...intent, id: 'second', seq: 2 }
  await host.control.apply({ deleteOperations: [intent.id], putOperations: [second] }, 'next')
  const result = await port.prepareBuild(second, host.frame)
  expect(result).toEqual({ kind: 'occupied', operation: second })
  expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
})

test('rolled-back save retries prepared bytes without another build', async () => {
  const host = await setup()
  const attempts: Array<ControlSlot> = []
  const port = host.make(async (op, slot, expected, id) => {
    attempts.push(structuredClone(slot))
    if (attempts.length === 1) {
      const transition = host.groups.transition
      host.groups.transition = (change, work) => {
        host.groups.transition = transition
        memoryFaults(host.db).failNext('before-commit')
        return transition(change, work)
      }
    }
    return host.saver(op, slot, expected, id)
  })
  expect((await port.prepareBuild(intent, host.frame)).kind).toBe('saved')
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).toEqual(attempts[0])
  expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
})

test('built-save first logical operation write rolls back with slot', async () => {
  const host = await setup()
  const built = await host.slot()
  const expected = await host.source()
  const before = host.db.snapshot()
  memoryFaults(host.db).failNext('after-first-write')
  await expect(host.saver(intent, built, expected, 'rollback')).rejects.toThrow()
  expect(host.db.snapshot()).toEqual(before)
  expect((await host.control.load()).operations).toEqual([intent])
})

test('preparation and framing run outside provider transactions', async () => {
  const host = await setup()
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  const slot = (await host.control.load()).commitOnce
  if (slot === null) throw new Error('missing slot')
  expect(host.cryptoTransactions).toEqual([false])
  const journal = decodeControlJournal(slot.journal)
  expect(journal.sourceState).toEqual(encodeClientState(host.handle.state))
  expect(journal.checkpoint).toBe(slot.head)
  expect(decodeClientState(journal.candidate)?.keySchedule.epochAuthenticator).toEqual(
    journal.candidateAuthenticator,
  )
})

test('expired saved intent returns without construction or settlement', async () => {
  const host = await setup()
  expect(
    (await host.make(undefined, () => intent.deadline).prepareBuild(intent, host.frame)).kind,
  ).toBe('expired')
  expect(host.counts()).toEqual({ buildCalls: 0, frameCalls: 0 })
  expect((await host.control.load()).operations).toEqual([intent])
})

async function advance(host: Awaited<ReturnType<typeof setup>>, clear: boolean, raw = false) {
  const copied = decodeClientState(encodeClientState(host.handle.state))
  if (copied === undefined) throw new Error('Invalid source')
  const bare = await restoreGroup({
    state: copied,
    credential: host.handle.credential,
    ledgerEntries: host.handle.ledgerTokens,
  })
  const rotated = await commitKeyRotation(bare)
  const previous = await host.groups.loadState(host.key)
  const trust = await host.groups.loadTrust(host.key.groupID)
  if (previous === null || previous.deleted || trust === null) throw new Error('Missing source')
  const state = {
    ...previous,
    version: previous.version + 1,
    epoch: Number(rotated.newGroup.epoch),
    epochAuthenticator: rotated.newGroup.state.keySchedule.epochAuthenticator.slice(),
    state: encodeClientState(rotated.newGroup.state),
  }
  const change = await nextChange(host.groups, host.key.groupID, crypto.randomUUID())
  await host.groups.transition(change, async (stores) => {
    await stores.incarnation(1).state.save(state)
    await stores.trust.save({
      ...trust,
      installed: { ...host.key, epoch: state.epoch, authenticator: state.epochAuthenticator },
    })
    await writeInstallationCheckpoint(stores, {
      key: host.key,
      handle: rotated.newGroup,
      mutationID: change.mutationID,
      stateVersion: state.version,
    })
    if (clear) {
      const control = raw
        ? createIncarnationStores({ tx: stores.tx, key: host.key, atRest: host.atRest }).control
        : stores.incarnation(1).control
      await control.apply({ commitOnce: null }, change.mutationID)
    }
  })
  host.setHandle(rotated.newGroup)
}

test('source consumption refuses a transaction that leaves its live build behind', async () => {
  const host = await setup()
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  const before = host.db.snapshot()
  await expect(advance(host, false)).rejects.toThrow(
    'Source consumption requires atomic control closure',
  )
  expect(host.db.snapshot()).toEqual(before)
  await expect(host.control.apply({ commitOnce: null }, 'plain-clear')).rejects.toThrow()
  expect(host.db.snapshot()).toEqual(before)
})

test('owning adoption clears with trust co-written before control', async () => {
  const host = await setup()
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  await advance(host, true)
  expect((await host.control.load()).commitOnce).toBeNull()
})

test('owning adoption clears a slot built after the first epoch', async () => {
  const host = await setup()
  await advance(host, false)
  await host.control.apply({ cursor: { position: asLogPosition('1'), epoch: 1 } }, 'later-cursor')
  const built = await host.slot()
  const source = await host.source()
  built.epoch = 1
  built.authenticatorBefore = host.handle.state.keySchedule.epochAuthenticator.slice()
  built.head = asLogPosition('1')
  built.journal = encodeControlJournal({
    ...decodeControlJournal(built.journal),
    checkpoint: built.head,
  })
  expect(await host.saver(intent, built, source, 'later-build')).toBe('saved')
  await advance(host, true)
  expect((await host.control.load()).commitOnce).toBeNull()
})

test.each(['putOperations', 'putOutcomes'] as const)(
  'retirement clear cannot carry %s',
  async (field) => {
    const host = await setup()
    expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
    const before = host.db.snapshot()
    const change = await nextChange(host.groups, host.key.groupID, 'retire-with-writes')
    await expect(
      preparedTransition(
        host.groups,
        change,
        async (reads) => {
          const life = await reads.lifetime()
          if (life === null) throw new Error('Missing lifetime')
          return {
            states: [],
            lifetime: {
              ...life,
              activeIncarnation: null,
              revision: life.revision + 1,
              mutationID: change.mutationID,
            },
          }
        },
        async (stores) => {
          const life = await stores.lifetime.load()
          if (life === null) throw new Error('Missing lifetime')
          await stores.lifetime.save({
            ...life,
            activeIncarnation: null,
            revision: life.revision + 1,
            mutationID: change.mutationID,
          })
          await stores.incarnation(1).control.apply(
            {
              commitOnce: null,
              [field]:
                field === 'putOperations'
                  ? [intent]
                  : [{ id: 'bad', opID: null, at: 1, kind: 'unknown' }],
            },
            change.mutationID,
          )
        },
      ),
    ).rejects.toMatchObject({ name: 'DisplacedGroupHandleError' })
    expect(host.db.snapshot()).toEqual(before)
  },
)

test('owning retirement releases only its retained slot', async () => {
  const host = await setup()
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  const change = await nextChange(host.groups, host.key.groupID, 'retire')
  await preparedTransition(
    host.groups,
    change,
    async (reads) => {
      const life = await reads.lifetime()
      if (life === null) throw new Error('Missing lifetime')
      return {
        states: [],
        lifetime: {
          ...life,
          activeIncarnation: null,
          revision: life.revision + 1,
          mutationID: change.mutationID,
        },
      }
    },
    async (stores) => {
      const life = await stores.lifetime.load()
      if (life === null) throw new Error('Missing lifetime')
      await stores.lifetime.save({
        ...life,
        activeIncarnation: null,
        revision: life.revision + 1,
        mutationID: change.mutationID,
      })
      await stores.incarnation(1).control.apply({ commitOnce: null }, change.mutationID)
    },
  )
  await expect(
    host.groups.transition(
      await nextChange(host.groups, host.key.groupID, 'plain-retired'),
      async (stores) => {
        await stores.incarnation(1).control.apply({ commitOnce: null }, 'plain-retired')
      },
    ),
  ).rejects.toMatchObject({ name: 'DisplacedGroupHandleError' })
  expect((await host.control.load()).commitOnce).toBeNull()
})

test('owning retirement closes the current build while preserving independent obligations', async () => {
  const host = await setup()
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  const obligation = {
    opID: 'previous-invite',
    welcome: new Uint8Array([9]),
    recipients: ['recipient'],
  }
  await host.control.apply({ putWelcomes: [obligation] }, 'owed')
  const change = await nextChange(host.groups, host.key.groupID, 'retire-source')
  await preparedTransition(
    host.groups,
    change,
    async (reads) => {
      const life = await reads.lifetime()
      if (life === null) throw new Error('Missing lifetime')
      return {
        states: [],
        lifetime: {
          ...life,
          activeIncarnation: null,
          revision: life.revision + 1,
          mutationID: change.mutationID,
        },
      }
    },
    async (stores) => {
      const life = await stores.lifetime.load()
      if (life === null) throw new Error('Missing lifetime')
      await stores.lifetime.save({
        ...life,
        activeIncarnation: null,
        revision: life.revision + 1,
        mutationID: change.mutationID,
      })
      await stores.incarnation(1).control.apply({ commitOnce: null }, change.mutationID)
    },
  )
  expect((await host.control.load()).commitOnce).toBeNull()
  expect((await host.control.load()).welcomes).toEqual([obligation])
})

test.each([
  { later: false, reopen: false },
  { later: false, reopen: true },
  { later: true, reopen: false },
  { later: true, reopen: true },
])(
  'real-provider absent cursor requires original installation: later=$later reopen=$reopen',
  async ({ later, reopen }) => {
    const host = await setup()
    await host.control.apply({ cursor: null }, 'absent-cursor')
    if (later) await advance(host, false)
    const groups = reopen
      ? createMemoryGroupPersistence({
          db: host.db,
          owners: createOwnerQueues(),
          atRest: host.atRest,
          providerID: 'build',
        })
      : host.groups
    const control = groups.ports(host.key).control
    const source = await host.source()
    const built = await host.slot()
    built.epoch = Number(host.handle.epoch)
    const before = host.db.snapshot()
    const marker = await control.lastMutation()
    expect((await control.load()).cursor).toBeNull()
    expect(
      await createPersistenceBuildSaver({ persistence: groups, key: host.key })(
        intent,
        built,
        source,
        'absent-cursor-build',
      ),
    ).toBe(later ? 'moved' : 'saved')
    if (later) {
      expect(host.db.snapshot()).toEqual(before)
      expect(await control.lastMutation()).toBe(marker)
    } else {
      expect((await control.load()).commitOnce).toEqual(built)
      expect((await control.load()).cursor).toBeNull()
    }
  },
)

test.each([false, true])(
  'transactional build with absent cursor requires retained initial identity: later=%s',
  async (later) => {
    const host = await setup()
    let store = createTransactionalStore(host.handle)
    if (later) {
      const copied = decodeClientState(encodeClientState(host.handle.state))
      if (copied === undefined) throw new Error('Invalid source')
      const bare = await restoreGroup({
        state: copied,
        credential: host.handle.credential,
        ledgerEntries: host.handle.ledgerTokens,
      })
      const rotated = await commitKeyRotation(bare)
      await store.save(
        store.snapshot().revision,
        encodeClientState(rotated.newGroup.state),
        rotated.newGroup.ledgerTokens,
      )
      host.setHandle(rotated.newGroup)
      store = await store.fork()
    }
    await store.control.apply({ putOperations: [intent] }, 'intent')
    const source = { ...(await host.source()), stateVersion: store.snapshot().revision }
    const slot = await host.slot()
    slot.epoch = Number(host.handle.epoch)
    slot.journal = encodeControlJournal({ ...decodeControlJournal(slot.journal), source })
    const before = structuredClone(store.snapshot())
    expect(await store.saveBuilt(intent, slot, source, 'null-build')).toBe(
      later ? 'moved' : 'saved',
    )
    if (later) expect(store.snapshot()).toEqual(before)
  },
)

test.each([
  new DisplacedGroupHandleError('displaced'),
  new ReentrantOwnershipError('reentrant'),
  new PersistencePhaseError('phase'),
  new GroupStateConflictError('conflict'),
  Object.assign(new Error('foreign conflict'), { name: 'GroupStateConflictError' }),
])('ambiguous resolver immediately propagates $name', async (fatal) => {
  const host = await setup()
  const original = host.groups.transition
  let resolves = 0
  host.groups.transition = async (change, work) => {
    await original(change, async (stores) =>
      work({
        ...stores,
        tx: { ...stores.tx, onCommit: () => {}, onRollback: () => {} },
        incarnation: (incarnation) => {
          const rows = stores.incarnation(incarnation)
          return { ...rows, control: { ...rows.control, apply: async () => {} } }
        },
      }),
    )
    throw new StorageOutcomeUnknownError('ambiguous backend')
  }
  host.groups.resolve = async () => {
    resolves++
    if (resolves === 1) throw fatal
    return 'committed'
  }
  const error = await host
    .saver(intent, await host.slot(), await host.source(), 'unknown')
    .catch((error: unknown) => error)
  expect(error).toBe(fatal)
  expect(resolves).toBe(1)
})

test('deterministic reducer rejection surfaces without retry or expiry', async () => {
  const host = await setup()
  let rejection: unknown
  try {
    applyChanges(await host.control.load(), { commitOnce: await host.slot() })
  } catch (error) {
    rejection = error
  }
  expect(rejection).toBeInstanceOf(Error)
  const original = host.groups.transition
  let attempts = 0
  host.groups.transition = (change, work) =>
    original(change, async (stores) => {
      attempts++
      return work({
        ...stores,
        incarnation: (incarnation) => {
          const rows = stores.incarnation(incarnation)
          return {
            ...rows,
            control: {
              ...rows.control,
              apply: async () => {
                throw rejection
              },
            },
          }
        },
      })
    })
  const before = host.db.snapshot()
  let now = 10
  const error = await host
    .make(undefined, () => {
      now += 10_000
      return now
    })
    .prepareBuild(intent, host.frame)
    .catch((error: unknown) => error)
  expect(error).toBe(rejection)
  expect(attempts).toBe(1)
  expect(host.db.snapshot()).toEqual(before)
})

test('save rollback retries have backoff and a finite attempt bound', async () => {
  const host = await setup()
  vi.useFakeTimers()
  try {
    const at: Array<number> = []
    const first = defer<void>()
    const failure = new ControlWriteNotCommittedError('rollback')
    const preparing = host
      .make(async () => {
        at.push(Date.now())
        first.resolve()
        if (at.length > 8) throw new Error('retry bound exceeded')
        throw failure
      })
      .prepareBuild(intent, host.frame)
      .catch((error: unknown) => error)
    await first.promise
    await vi.runAllTimersAsync()
    expect(await preparing).toBe(failure)
    expect(at).toHaveLength(8)
    expect(at.slice(1).map((time, i) => time - (at[i] ?? time))).toEqual([
      100, 200, 400, 800, 1600, 3200, 6400,
    ])
    expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
  } finally {
    vi.useRealTimers()
  }
})

test.each(['fake', 'real'] as const)(
  'save retry yields to other work with %s timers',
  async (timers) => {
    const host = await setup()
    if (timers === 'fake') vi.useFakeTimers()
    try {
      const order: Array<string> = []
      const first = defer<void>()
      const failure = new ControlWriteNotCommittedError('rollback')
      const preparing = host
        .make(async () => {
          order.push('attempt')
          if (order.length === 1) {
            first.resolve()
            throw failure
          }
          throw new TypeError('stop retry')
        })
        .prepareBuild(intent, host.frame)
        .catch((error: unknown) => error)
      await first.promise
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          order.push('other work')
          resolve()
        }, 0)
        if (timers === 'fake') void vi.advanceTimersByTimeAsync(0)
      })
      expect(order).toEqual(['attempt', 'other work'])
      if (timers === 'fake') await vi.advanceTimersByTimeAsync(100)
      expect(await preparing).toBeInstanceOf(TypeError)
      expect(order).toEqual(['attempt', 'other work', 'attempt'])
      if (timers === 'fake') expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  },
)

test('malformed journal surfaces before entering a transition', async () => {
  const host = await setup()
  const slot = await host.slot()
  slot.journal = new Uint8Array([0])
  const transition = vi.spyOn(host.groups, 'transition')
  await expect(host.saver(intent, slot, await host.source(), 'malformed')).rejects.toThrow()
  expect(transition).not.toHaveBeenCalled()
})

test('rolled-back storage write retries the same prepared bytes', async () => {
  const host = await setup()
  let attempts = 0
  const prepared: Array<ControlSlot> = []
  const port = host.make(async (op, built, expected, id) => {
    attempts++
    prepared.push(structuredClone(built))
    if (attempts === 1) {
      const transition = host.groups.transition
      host.groups.transition = (change, work) => {
        host.groups.transition = transition
        return transition(change, async (stores) => {
          memoryFaults(host.db).failNext('after-first-write')
          return work(stores)
        })
      }
    }
    return host.saver(op, built, expected, id)
  })
  expect((await port.prepareBuild(intent, host.frame)).kind).toBe('saved')
  expect(attempts).toBe(2)
  expect(prepared[1]).toEqual(prepared[0])
  expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
})

test.each(['key', 'epoch', 'authenticator', 'checkpoint', 'cursor epoch', 'queue'] as const)(
  'built-save rejects an identity checkpoint or queue move: %s',
  async (move) => {
    const host = await setup()
    let before: ReturnType<typeof host.db.snapshot> | undefined
    const port = host.make(async (op, slot, captured, id) => {
      let expected = captured
      const identity = captured.identity
      if (identity === null) throw new Error('Missing identity')
      if (move === 'key') expected = { ...expected, key: { ...expected.key, groupID: 'other' } }
      if (move === 'epoch') expected = { ...expected, identity: { ...identity, epoch: 1 } }
      if (move === 'authenticator')
        expected = {
          ...expected,
          identity: { ...identity, authenticator: new Uint8Array([0]) },
        }
      if (move === 'checkpoint')
        await host.control.apply({ cursor: { position: asLogPosition('2'), epoch: 0 } }, 'move')
      if (move === 'cursor epoch')
        await host.control.apply({ cursor: { position: null, epoch: 1 } }, 'move')
      if (move === 'queue')
        await host.control.apply({ putOperations: [{ ...intent, id: 'first', seq: 0 }] }, 'move')
      before = host.db.snapshot()
      return host.saver(op, slot, expected, id)
    })
    expect((await port.prepareBuild(intent, host.frame)).kind).toBe('moved')
    expect(host.db.snapshot()).toEqual(before)
    expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
  },
)

test.each(['fork-halted', 'recovery-unavailable'] as const)(
  'field-only %s refuses preparation and raw saved build without crypto',
  async (reason) => {
    const f = await setup()
    const slot = await f.slot()
    await f.control.apply(
      reason === 'fork-halted'
        ? {
            forkHalt: {
              eventID: forkEventID(f.key),
              detectedAt: 1,
              evidence: {
                kind: 'unexplained-own-commit',
                epoch: 0,
                position: '1',
                digest: 'foreign',
              },
            },
          }
        : {
            recoveryUnavailable: {
              ...f.key,
              id: recoveryUnavailableEventID(f.key),
              kind: 'group:recovery-unavailable',
              reason: 'trust-unreadable',
            },
          },
      'hold',
    )
    const expected = await f.source()
    const before = f.db.snapshot()
    const calls = f.cryptoTransactions.length
    expect((await f.make().prepareBuild(intent, f.frame)).kind).toBe('occupied')
    expect(await f.saver(intent, slot, expected, 'held-save')).toBe('moved')
    expect(f.counts()).toEqual({ buildCalls: 0, frameCalls: 0 })
    expect(f.cryptoTransactions).toHaveLength(calls)
    expect(f.db.snapshot()).toEqual(before)
  },
)

test('build retry ignores an unreferenced source proposal', async () => {
  const real = await createRealGroup(1, 'build')
  const proposer = real.members[0]
  if (proposer === undefined) throw new Error('Missing proposer')
  const host = await setup(real.committer)
  const bare = await restoreGroup({
    state: structuredClone(host.handle.state),
    credential: host.handle.credential,
    ledgerEntries: host.handle.ledgerTokens,
  })
  const proposal = await proposer.handle.proposeSelfRemoval()
  await bare.processMessage({ message: proposal.frame })
  const saveState = async () => {
    const stored = await host.groups.loadState(host.key)
    if (stored === null || stored.deleted) throw new Error('Missing source')
    await host.groups.transition(
      await nextChange(host.groups, host.key.groupID, crypto.randomUUID()),
      async (stores) => {
        await stores.incarnation(1).state.save(
          { ...stored, version: stored.version + 1, state: encodeClientState(bare.state) },
          {
            key: host.key,
            stateVersion: stored.version,
            identity: {
              ...host.key,
              epoch: stored.epoch,
              authenticator: stored.epochAuthenticator,
            },
          },
        )
      },
    )
    host.setHandle(bare)
  }
  await saveState()
  const before = structuredClone(bare.state)
  const newcomer = randomIdentity()
  const bundle = await createKeyPackageBundle({ identity: newcomer })
  const { invite } = await createInvite({
    group: bare,
    identity: real.committer.identity,
    recipientDID: newcomer.id,
    permission: 'member',
  })
  let attempts = 0
  const port = host.make(
    async (op, slot, expected, id) => {
      if (++attempts === 1) {
        await bare.decrypt({
          message: await real.committer.handle.encrypt({ plaintext: new Uint8Array([42]) }),
        })
        bare.state.unappliedProposals = {}
        expect(controlCompatible(before, bare.state)).toBe(false)
        expect(controlCompatible(before, bare.state, [])).toBe(true)
        await saveState()
      }
      return host.saver(op, slot, expected, id)
    },
    () => 10,
    async (_op, supplied) => {
      const result = await commitInvite({
        group: supplied,
        keyPackage: bundle.publicPackage,
        invite,
      })
      return {
        commit: result.commitMessage,
        digest: digestAppliedCommit(result.commitMessage),
        epoch: Number(supplied.epoch),
        incarnation: 1,
        authenticatorBefore: supplied.state.keySchedule.epochAuthenticator.slice(),
        bodies: invite.ledgerEntries,
        journal: encodeClientState(result.newGroup.state),
        welcome: { bytes: result.welcomeMessage, recipients: [newcomer.id] },
      }
    },
  )
  expect((await port.prepareBuild(intent, host.frame)).kind).toBe('saved')
  expect(attempts).toBe(2)
  const slot = (await host.control.load()).commitOnce
  if (slot === null) throw new Error('Missing slot')
  expect(decodeControlJournal(slot.journal).referencedProposals).toEqual([])
})

test('a moved preparation sentinel retained from another save cannot settle a later save', async () => {
  const retaining = createRetainingOwnershipContext()
  const host = await setup(undefined, retaining.port)
  const built = await host.slot()
  const expected = await host.source()
  const stale = { ...built, opID: 'not-queued' }
  const before = host.db.snapshot()
  retaining.forget()
  expect(await host.saver({ ...intent, id: 'not-queued' }, stale, expected, 'stale')).toBe('moved')
  expect(host.db.snapshot()).toEqual(before)
  const retained = retaining.retained('PreparationMoved')
  // Five runs precede the save transition (lifetime pre-read); the sixth is inside it.
  retaining.throwOnNextRun(retained, 5)
  await expect(host.saver(intent, built, expected, 'replayed')).rejects.toBe(retained)
  expect(host.db.snapshot()).toEqual(before)
  expect((await host.control.load()).commitOnce).toBeNull()
  expect(await host.saver(intent, built, expected, 'genuine')).toBe('saved')
  expect((await host.control.load()).commitOnce?.opID).toBe(intent.id)
})

test('an occupied slot sentinel retained from another save cannot settle a later save', async () => {
  const retaining = createRetainingOwnershipContext()
  const host = await setup(undefined, retaining.port)
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  const queued: Operation = { ...intent, id: 'later', seq: 2 }
  await host.control.apply({ putOperations: [queued] }, 'queue')
  const built = { ...(await host.slot()), opID: queued.id }
  const expected = await host.source()
  const before = host.db.snapshot()
  retaining.forget()
  expect(await host.saver(queued, built, expected, 'occupied')).toBe('occupied')
  expect(host.db.snapshot()).toEqual(before)
  const retained = retaining.retained('SlotOccupied')
  // Five runs precede the save transition (lifetime pre-read); the sixth is inside it.
  retaining.throwOnNextRun(retained, 5)
  await expect(host.saver(queued, built, expected, 'replayed')).rejects.toBe(retained)
  expect(host.db.snapshot()).toEqual(before)
  expect(await host.saver(queued, built, expected, 'genuine')).toBe('occupied')
  expect(host.db.snapshot()).toEqual(before)
})

test('an existing live build blocks every queued intent without rebuilding', async () => {
  const host = await setup()
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  const queued: Operation = { ...intent, id: 'later', seq: 2 }
  await host.control.apply({ putOperations: [queued] }, 'queue')
  const before = await host.control.load()
  expect((await host.make().prepareBuild(queued, host.frame)).kind).toBe('occupied')
  expect(await host.control.load()).toEqual(before)
  expect(host.counts()).toEqual({ buildCalls: 1, frameCalls: 1 })
})

test.each(['kind', 'revokes', 'enqueuedAt', 'deadline'] as const)(
  'raw provider save refuses copied owner metadata mismatch: %s',
  async (field) => {
    const host = await setup()
    const slot = await host.slot()
    if (field === 'kind') slot.kind = 'invite'
    if (field === 'revokes') slot.revokes = true
    if (field === 'enqueuedAt') slot.enqueuedAt++
    if (field === 'deadline') slot.deadline++
    const before = host.db.snapshot()
    expect(await host.saver(intent, slot, await host.source(), 'wrong-owner')).toBe('moved')
    expect(host.db.snapshot()).toEqual(before)
  },
)

test('transport clearing refuses a live build before discarding incarnation transport state', async () => {
  const host = await setup()
  expect((await host.make().prepareBuild(intent, host.frame)).kind).toBe('saved')
  await host.groups.ports(host.key).anchor.save({
    anchor: {
      epoch: Number(host.handle.epoch),
      secret: crypto.getRandomValues(new Uint8Array(32)),
    },
  })
  const before = host.db.snapshot()
  const change = await nextChange(host.groups, host.key.groupID, 'clear-live-transport')
  await expect(
    host.groups.transition(change, async (stores) => {
      await stores.incarnation(host.key.incarnation).clearTransport()
    }),
  ).rejects.toMatchObject({ name: 'GroupStateConflictError' })
  expect(host.db.snapshot()).toEqual(before)
  expect((await host.control.load()).commitOnce?.opID).toBe(intent.id)
})
