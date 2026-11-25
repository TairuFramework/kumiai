import {
  commitKeyRotation,
  decodeClientState,
  encodeClientState,
  type GroupHandle,
  restoreGroup,
} from '@kumiai/mls'
import type {
  AdmissionContext,
  AdoptionWrite,
  AnchorStore,
  AppCursorStore,
  GroupTransaction,
  LogHub,
  ReadyControlScope,
  SubmitHook,
} from '@kumiai/rpc'
import {
  asLogPosition,
  bindDurableClock,
  commitTopic,
  controlBatch,
  digestAppliedCommit,
  durableClockOf,
  EvictionRefused,
  encodeCommitFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import {
  createMemoryAppOutbox,
  createMemorySourceWire,
  createPendingDrainDouble,
  testReceivedAdmissionConformance,
} from '@kumiai/rpc-conformance'
import { afterEach, expect, test, vi } from 'vitest'

import { prepareControlOccurrence } from '../../rpc/lib/control-prepare.js'
import type * as epochRuntime from '../../rpc/lib/peer-epoch.js'
import type { PersistContext, UnmanagedHandleAccess } from '../src/access.js'
import { simpleHandleAccess } from '../src/access.js'
import { createRegistryAppPublication } from '../src/app-publication.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto } from '../src/crypto.js'
import { bindEvictionFencing } from '../src/eviction-fencing.js'
import { registerEvictionSettlement } from '../src/eviction-report.js'
import { bindEvictionSubmission, runSubmitHooks, SubmissionFenceError } from '../src/index.js'
import { createGroupMLS } from '../src/mls.js'
import {
  AdmissionMissingError,
  admissionOf,
  bindAdmissionAccess,
  setAdmission,
} from '../src/registry/admission-configuration.js'
import { createRecoveryContinuationPort } from '../src/registry/continuation.js'
import { sourceControlConfiguration } from '../src/registry/source-control-commands.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { createRegistryPeer } from '../src/registry-peer.js'
import { trackEvictionSubmission } from '../src/submission-tracker.js'
import {
  createAsyncLocalOwnershipContext,
  openedDeliveryContext,
} from './fixtures/ownership-context.js'
import {
  buildRealCommit,
  createRealGroup,
  createTestCompletion,
  persistedTestAccess,
  testGroupMLSDependencies,
} from './fixtures/real-group.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import {
  createTransactionalAccess,
  createTransactionalStore,
} from './fixtures/transactional-access.js'
import { createVersionedGroupPeerWithControlWalk } from './fixtures/versioned-peer.js'

const capturedEpoch = vi.hoisted(() => ({
  sealError: undefined as undefined | (() => Error | undefined),
  seal: undefined as undefined | epochRuntime.EpochRuntime['sealForSegment'],
}))
vi.mock('../../rpc/lib/peer-epoch.js', async (original) => {
  const module = await original<typeof epochRuntime>()
  return {
    ...module,
    createEpochRuntime: (
      params: Parameters<
        typeof module.createEpochRuntime<Record<never, never>, GroupTransaction>
      >[0],
    ) => {
      capturedEpoch.sealError = params.sealError
      const runtime = module.createEpochRuntime<Record<never, never>, GroupTransaction>(params)
      capturedEpoch.seal = runtime.sealForSegment
      return runtime
    },
  }
})

const keyRetention = { retainKeysForEpochs: 2 }
const refusing = (): AdmissionContext => ({ admit: vi.fn(() => null), validate: () => true })
const admitting = (): AdmissionContext => ({
  admit: vi.fn((report) => ({
    basis: 'coverage',
    ...report,
    version: 0,
    observationHealth: 0,
    durable: { writeVersion: 0, retainedIngress: 0 },
  })),
  validate: () => true,
})

afterEach(() => vi.restoreAllMocks())

async function portable(pending = false, separateAccess = false) {
  const group = await createRealGroup(1, crypto.randomUUID())
  for (const member of [group.committer, ...group.members]) {
    member.handle = await restoreGroup({
      state: structuredClone(member.handle.state),
      credential: member.handle.credential,
      ledgerEntries: member.handle.ledgerTokens,
      options: { keyRetention, resolveLedgerEntries: member.slot.resolve },
    })
  }
  const member = group.members[0]
  if (member === undefined) throw new Error('Missing member')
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
  if (pending)
    createGroupCrypto({
      access,
      pending: bindDurableClock(Reflect.get(access, durableClockOf), {
        ...createPendingDrainDouble(),
        list: async () => [],
        complete: async () => {},
        persistOpened: async () => {},
      }),
    })
  const mlsAccess = separateAccess
    ? bindDurableClock(Reflect.get(access, durableClockOf), { ...access })
    : access
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(mlsAccess, store.control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  let authorBefore = group.committer.handle
  const commits: Array<Uint8Array> = []
  for (let i = 0; i < 3; i++) {
    if (i === 2) authorBefore = group.committer.handle
    const next = await commitKeyRotation(group.committer.handle)
    group.committer.handle = next.newGroup
    commits.push(next.commitMessage)
  }
  const withinRetention = refusing()
  for (const commit of commits.slice(0, 2)) {
    expect(
      await mls.processCommit({ commit, context: {}, admission: withinRetention }),
    ).toMatchObject({ applied: true })
  }
  expect(withinRetention.admit).not.toHaveBeenCalled()
  const commit = commits[2]
  if (commit === undefined) throw new Error('Missing lagged commit')
  const writes = vi.fn()
  store.beforeWrite = writes
  return { group, member, store, access, mls, commit, writes, authorBefore }
}

test('received commit refused leaves state, stateVersion, journal and cursor unchanged', async () => {
  const f = await portable()
  const before = f.store.snapshot()
  const live = encodeClientState(f.member.handle.state)
  const admission = refusing()
  const result = await f.mls.processCommit({ commit: f.commit, context: {}, admission })
  expect(result).toMatchObject({
    applied: false,
    advanced: false,
    prerequisite: { kind: 'app-drain' },
  })
  expect(f.store.snapshot()).toEqual(before)
  expect(encodeClientState(f.member.handle.state)).toEqual(live)
  const reloaded = await restoreGroup({
    state: structuredClone(f.member.handle.state),
    credential: f.member.handle.credential,
    ledgerEntries: f.member.handle.ledgerTokens,
    options: { keyRetention },
  })
  expect(encodeClientState(reloaded.state)).toEqual(live)
  expect(
    await f.mls.processCommit({ commit: f.commit, context: {}, admission: admitting() }),
  ).toMatchObject({ applied: true, advanced: true })
})

test('refusal runs no fallback save', async () => {
  const f = await portable()
  await f.mls.processCommit({ commit: f.commit, context: {}, admission: refusing() })
  expect(f.writes).toHaveBeenCalledTimes(0)
})

test('self-removal reports every readable epoch', async () => {
  const f = await portable()
  // The outstanding ordinary commit remains unapplied at the receiver.
  const author = f.group.committer
  author.handle = await restoreGroup({
    state: structuredClone(f.authorBefore.state),
    credential: author.handle.credential,
    ledgerEntries: f.member.handle.ledgerTokens,
    options: { keyRetention },
  })
  const readable = [
    Number(f.member.handle.epoch),
    ...f.member.handle.state.historicalReceiverData.keys(),
  ]
    .map(Number)
    .sort((a, b) => a - b)
  const commit = await buildRealCommit(f.group, { removes: 0 })
  const admission = refusing()
  const before = encodeClientState(f.member.handle.state)
  const result = await f.mls.processCommit({ commit, context: {}, admission })
  expect(admission.admit).toHaveBeenCalledWith(
    expect.objectContaining({ removal: true, evicted: readable }),
  )
  expect(result).toMatchObject({ prerequisite: { kind: 'app-drain' } })
  expect(encodeClientState(f.member.handle.state)).toEqual(before)
})

test('sparse history report is exact', async () => {
  const f = await portable()
  const state = f.member.handle.state
  const oldest = Math.min(...[...state.historicalReceiverData.keys()].map(Number))
  const held = state.historicalReceiverData.get(BigInt(oldest))
  if (held === undefined) throw new Error('Missing history')
  state.historicalReceiverData.set(0n, held)
  state.historicalReceiverData.delete(BigInt(oldest + 1))
  const admission = refusing()
  await f.mls.processCommit({ commit: f.commit, context: {}, admission })
  expect(admission.admit).toHaveBeenCalledWith(
    expect.objectContaining({
      fromEpoch: Number(state.groupContext.epoch),
      toEpoch: Number(state.groupContext.epoch) + 1,
      removal: false,
      evicted: [0],
    }),
  )
})

test('invalid commit never calls admit', async () => {
  const f = await portable()
  const admission = refusing()
  expect(
    await f.mls.processCommit({ commit: new Uint8Array([0]), context: {}, admission }),
  ).toMatchObject({ applied: false, advanced: false })
  expect(admission.admit).not.toHaveBeenCalled()
  expect(f.writes).not.toHaveBeenCalled()
})

test('invalid commit with an authenticated header never calls admit', async () => {
  const f = await portable()
  const commit = f.commit.slice()
  const last = commit.at(-1)
  if (last === undefined) throw new Error('Missing commit bytes')
  commit[commit.length - 1] = last ^ 1
  expect(await f.member.handle.readCommitHeader(commit)).toMatchObject({
    epoch: f.member.handle.epoch,
    committerDID: f.group.committer.identity.id,
  })
  const before = encodeClientState(f.member.handle.state)
  const admission = refusing()
  await expect(f.mls.processCommit({ commit, context: {}, admission })).resolves.toMatchObject({
    applied: false,
    advanced: false,
    refusal: 'invalid',
  })
  expect(admission.admit).not.toHaveBeenCalled()
  expect(f.writes).not.toHaveBeenCalled()
  expect(encodeClientState(f.member.handle.state)).toEqual(before)
})

test('portable retained-handler access without admission refuses before persistence', async () => {
  const f = await portable(true)
  await expect(f.mls.processCommit({ commit: f.commit, context: {} })).rejects.toThrow(
    AdmissionMissingError,
  )
  expect(f.writes).not.toHaveBeenCalled()
})

test('portable pending storage added during processing requires admission at persist', async () => {
  const f = await portable()
  const process = f.member.handle.processMessage.bind(f.member.handle)
  vi.spyOn(f.member.handle, 'processMessage').mockImplementation((input) => {
    createGroupCrypto({
      access: f.access,
      pending: bindDurableClock(Reflect.get(f.access, durableClockOf), {
        ...createPendingDrainDouble(),
        list: async () => [],
        complete: async () => {},
        persistOpened: async () => {},
      }),
    })
    return process(input)
  })
  await expect(f.mls.processCommit({ commit: f.commit, context: {} })).rejects.toThrow(
    AdmissionMissingError,
  )
  expect(f.writes).not.toHaveBeenCalled()
})

test('portable retained-handler admission follows the durable owner across access facades', async () => {
  const f = await portable(true, true)
  await expect(f.mls.processCommit({ commit: f.commit, context: {} })).rejects.toThrow(
    AdmissionMissingError,
  )
  expect(f.writes).not.toHaveBeenCalled()
})

test('portable access without pending storage still admits', async () => {
  const f = await portable()
  await expect(f.mls.processCommit({ commit: f.commit, context: {} })).resolves.toMatchObject({
    applied: true,
    advanced: true,
  })
  expect(f.writes).toHaveBeenCalledTimes(1)
})

test.each(['self-removal', 'retention eviction'] as const)(
  'unobligated two-argument persist applies received %s',
  async (transition) => {
    const f = await portable()
    const clock = Reflect.get(f.store, durableClockOf)
    const access = simpleHandleAccess({
      key: f.store.control.key,
      stateVersion: () => f.store.snapshot().revision,
      handle: () => f.member.handle,
      adopt: bindDurableClock(clock, (next) => {
        f.member.handle = next
      }),
      persist: bindDurableClock(clock, (current: GroupHandle, write: AdoptionWrite | undefined) =>
        f.store.save(
          f.store.snapshot().revision,
          encodeClientState(current.state),
          current.ledgerTokens,
          undefined,
          write,
        ),
      ),
    })
    const mls = createGroupMLS({
      ...testGroupMLSDependencies(access, f.store.control),
      identity: f.member.identity,
      entrySlot: f.member.slot,
    })
    let commit = f.commit
    if (transition === 'self-removal') {
      const author = f.group.committer
      author.handle = await restoreGroup({
        state: structuredClone(f.authorBefore.state),
        credential: author.handle.credential,
        ledgerEntries: f.member.handle.ledgerTokens,
        options: { keyRetention },
      })
      commit = await buildRealCommit(f.group, { removes: 0 })
    }
    const epoch = access.epoch()
    const revision = f.store.snapshot().revision
    const oldest = Math.min(...[...f.member.handle.state.historicalReceiverData.keys()].map(Number))
    expect(Number.isFinite(oldest)).toBe(true)

    await expect(mls.processCommit({ commit, context: {} })).resolves.toMatchObject({
      applied: true,
      advanced: transition === 'retention eviction',
      epochBefore: epoch,
      epochAfter: transition === 'retention eviction' ? epoch + 1 : epoch,
    })

    const row = f.store.snapshot()
    expect(row.revision).toBe(revision + 1)
    expect(row.state).toEqual(encodeClientState(f.member.handle.state))
    if (transition === 'self-removal') {
      expect(decodeClientState(row.state)?.groupActiveState.kind).toBe('removedFromGroup')
      expect(await mls.rosterEntries()).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ did: f.member.identity.id })]),
      )
    } else {
      expect(access.epoch()).toBe(epoch + 1)
      expect(f.member.handle.state.historicalReceiverData.has(BigInt(oldest))).toBe(false)
    }
    expect(f.writes).toHaveBeenCalledTimes(1)
  },
)

async function managed(
  ownership: 'supplied' | 'absent',
  mode: 'real-mls' | 'double' = 'real-mls',
  removal = false,
) {
  const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    options: { keyRetention },
    ownershipContext: ownership === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
  })
  const f = group.fixture()
  const member = group.group.members[0]
  if (member === undefined) throw new Error('Missing local member')
  const mls = await createRegistryGroupMLS({
    registry: f.registry,
    key: group.key,
    recovery: f.environment,
    identity: f.identity,
    entrySlot: member.slot,
    target: { targetID: 'hub', topicID: 'commits' },
  })
  const commits: Array<Uint8Array> = []
  for (let i = 0; i < 3; i++)
    commits.push(await group.prepareCommit(removal && i === 2 ? 0 : undefined))
  const input = (commit: Uint8Array) => {
    const epoch = group.access().epoch()
    const position = asLogPosition(String(epoch).padStart(12, '0'))
    return {
      commit,
      context: {
        adoption: (staged: { epochAfter: number; removed: boolean }) => ({
          mutationID: crypto.randomUUID(),
          changes: {
            cursor: { position, epoch: staged.epochAfter },
            putApplied: [
              {
                epoch,
                digest: digestAppliedCommit(commit),
                payloadDigest: digestAppliedCommit(commit),
                sequenceID: position,
                opID: null,
                removed: staged.removed,
              },
            ],
          },
        }),
      },
    }
  }
  for (const commit of commits.slice(0, 2))
    expect(await mls.processCommit({ ...input(commit), admission: admitting() })).toMatchObject({
      applied: true,
    })
  const commit = commits[2]
  if (commit === undefined) throw new Error('Missing commit')
  return { group, f, mls, input: input(commit) }
}

for (const ownership of ['supplied', 'absent'] as const) {
  test(`managed evicting persist without admission throws AdmissionMissingError (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const before = await f.f.inspectRows()
      await expect(f.mls.processCommit(f.input)).rejects.toThrow(AdmissionMissingError)
      expect(await f.f.inspectRows()).toEqual(before)
    } finally {
      await f.group.close()
    }
  })
  test(`buffered managed eviction without admission fails closed (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const batch = controlBatch(f.mls)
      if (batch === undefined) throw new Error('Missing public batch')
      const before = await f.f.inspectRows()
      await expect(
        batch.run({ source: 'received', prepare: (scope) => scope.prepareCommit(f.input) }),
      ).rejects.toThrow(AdmissionMissingError)
      expect(await f.f.inspectRows()).toEqual(before)
    } finally {
      await f.group.close()
    }
  })
  test(`batch owner admission overrides inner admission (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const batch = controlBatch(f.mls)
      if (batch === undefined) throw new Error('Missing public batch')
      const outer = refusing()
      const inner = admitting()
      const before = await f.f.inspectRows()
      await expect(
        batch.run({
          source: 'received',
          admission: outer,
          prepare: (scope) => scope.prepareCommit({ ...f.input, admission: inner }),
        }),
      ).resolves.toMatchObject({ value: { applied: false, prerequisite: { kind: 'app-drain' } } })
      expect(outer.admit).toHaveBeenCalledTimes(1)
      expect(inner.admit).not.toHaveBeenCalled()
      expect(await f.f.inspectRows()).toEqual(before)
    } finally {
      await f.group.close()
    }
  })
  test(`stored build configuration does not retain admission callbacks (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const executor = registrySourceExecutor(f.f.registry).executor
      const execute = vi.spyOn(executor, 'execute')
      await f.mls.processCommit({ ...f.input, admission: refusing() })
      const request = execute.mock.calls.find(
        ([request]) => request.command === 'control.processCommit',
      )?.[0]
      if (request === undefined) throw new Error('Missing control request')
      expect(admissionOf(request)).toBeDefined()
      expect(sourceControlConfiguration(request)).not.toHaveProperty('admission')
    } finally {
      await f.group.close()
    }
  })
  test(`non-refusal anchor re-save retains its durable write semantics (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const ports = f.f.device.groups.ports(f.group.key)
      await ports.anchor.save({
        anchor: { secret: new Uint8Array(32).fill(8), epoch: f.group.access().epoch() },
      })
      const before = (await f.f.device.groups.load(f.group.key.groupID))?.revision
      const batch = controlBatch(f.mls)
      if (batch === undefined) throw new Error('Missing public batch')
      await batch.run({
        source: 'anchor-touch',
        prepare: async (scope) => {
          const anchor = scope.anchor()
          if (anchor === null) throw new Error('Missing anchor')
          scope.stageAnchor(anchor)
        },
      })
      expect((await f.f.device.groups.load(f.group.key.groupID))?.revision).toBe(Number(before) + 1)
    } finally {
      await f.group.close()
    }
  })
  test.each(['header-unavailable', 'pending-mismatch', 'validation-unavailable'] as const)(
    `unconsumed recovery records the gap without consuming the occurrence (${ownership}, %s)`,
    async (reason) => {
      const f = await managed(ownership)
      try {
        const ports = f.f.device.groups.ports(f.group.key)
        const epoch = f.group.access().epoch()
        if (reason === 'pending-mismatch')
          await ports.anchor.save({
            anchor: { secret: new Uint8Array(32).fill(9), epoch },
            pending: {
              epochBefore: epoch,
              epochAfter: epoch + 1,
              rosterBefore: [],
              forced: false,
              advance: 'unresolved',
              landed: true,
            },
          })
        const before = await ports.control.load()
        const batch = controlBatch(f.mls)
        if (batch === undefined) throw new Error('Missing public batch')
        const result = await batch.run({
          source: 'gapped-recovery',
          prepare: async (scope) => {
            if (reason === 'header-unavailable')
              scope.readCommitHeader = async () => {
                const error = new Error('Validation source unavailable')
                error.name = 'CommitValidationUnavailableError'
                throw error
              }
            if (reason === 'validation-unavailable')
              scope.prepareCommit = async () => ({
                applied: false,
                advanced: false,
                validation: 'unavailable',
                epochBefore: epoch,
                epochAfter: epoch,
              })
            return prepareControlOccurrence({
              scope,
              index: 0,
              localDID: f.f.identity.id,
              ownCommitDigest: f.mls.ownCommitDigest,
              newID: () => crypto.randomUUID(),
              adoption: () => f.input.context.adoption,
              page: {
                topicID: 'commits',
                after: null,
                generation: 0,
                result: {
                  head: '99999',
                  oldest: null,
                  gap: true,
                  messages: [
                    {
                      topicID: 'commits',
                      sequenceID: '99999',
                      senderDID: f.group.group.committer.identity.id,
                      payload: encodeHandshakeFrame({
                        kind: HANDSHAKE_KIND.commit,
                        payload: encodeCommitFrame({
                          commit: f.input.commit,
                          sealedEntries: new Uint8Array(),
                        }),
                      }),
                    },
                  ],
                },
              },
            })
          },
        })
        expect(result.value).toMatchObject({ consumed: false, prerequisite: 'recovery' })
        expect((await ports.control.load()).cursor).toEqual({ ...before.cursor, incomplete: true })
        expect(f.group.access().epoch()).toBe(epoch)
      } finally {
        await f.group.close()
      }
    },
  )
  test(`refusal callback propagates through the received-direct chain (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const before = await f.f.inspectRows()
      const admission = refusing()
      await expect(f.mls.processCommit({ ...f.input, admission })).resolves.toMatchObject({
        applied: false,
        advanced: false,
        prerequisite: { kind: 'app-drain' },
      })
      expect(admission.admit).toHaveBeenCalledTimes(1)
      expect(await f.f.inspectRows()).toEqual(before)
    } finally {
      await f.group.close()
    }
  })
  test(`refusal callback propagates through the received-buffered chain (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const batch = controlBatch(f.mls)
      if (batch === undefined) throw new Error('Missing public batch')
      const before = await f.f.inspectRows()
      const admission = refusing()
      const request = {
        source: 'received',
        admission,
        prepare: (scope: ReadyControlScope) => scope.prepareCommit(f.input),
      }
      await expect(batch.run(Object.freeze(request))).resolves.toMatchObject({
        value: { applied: false, prerequisite: { kind: 'app-drain' } },
      })
      expect(admissionOf(request)).toBeUndefined()
      expect(admission.admit).toHaveBeenCalledTimes(1)
      expect(await f.f.inspectRows()).toEqual(before)
    } finally {
      await f.group.close()
    }
  })
  test(`buffered prepare preserves admission on an inner request (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const batch = controlBatch(f.mls)
      if (batch === undefined) throw new Error('Missing public batch')
      const admission = refusing()
      const input = { ...f.input }
      setAdmission(input, admission)
      const before = await f.f.inspectRows()
      await expect(
        batch.run({ source: 'received', prepare: (scope) => scope.prepareCommit(input) }),
      ).resolves.toMatchObject({ value: { applied: false, prerequisite: { kind: 'app-drain' } } })
      expect(admission.admit).toHaveBeenCalledTimes(1)
      expect(await f.f.inspectRows()).toEqual(before)
    } finally {
      await f.group.close()
    }
  })
  test.each([false, true])(
    `buffered refusal unwinds anchor.pending and skips the !applied branch (${ownership}, gap=%s)`,
    async (gap) => {
      const f = await managed(ownership)
      try {
        const ports = f.f.device.groups.ports(f.group.key)
        const epoch = f.group.access().epoch()
        await ports.anchor.save({
          anchor: { secret: new Uint8Array(32).fill(7), epoch },
          pending: {
            epochBefore: epoch - 1,
            epochAfter: epoch,
            rosterBefore: (await f.mls.rosterEntries()).map((entry) => entry.did),
            forced: false,
            advance: 'landed-rotation',
            landed: true,
          },
        })
        const batch = controlBatch(f.mls)
        if (batch === undefined) throw new Error('Missing public batch')
        const rowsBefore = await f.f.inspectRows()
        const original = await ports.anchor.load()
        const control = await ports.control.load()
        const skipped = vi.fn()
        const admission = refusing()
        const result = await batch.run({
          source: 'buffered',
          admission,
          prepare: async (scope) => {
            const stage = scope.stageControl
            scope.stageControl = (...args) => {
              skipped()
              stage(...args)
            }
            const result = await prepareControlOccurrence({
              scope,
              page: {
                topicID: 'commits',
                after: null,
                generation: 0,
                result: {
                  head: '99999',
                  oldest: null,
                  gap,
                  messages: [
                    {
                      topicID: 'commits',
                      sequenceID: '99999',
                      senderDID: f.group.group.committer.identity.id,
                      payload: encodeHandshakeFrame({
                        kind: HANDSHAKE_KIND.commit,
                        payload: encodeCommitFrame({
                          commit: f.input.commit,
                          sealedEntries: new Uint8Array(),
                        }),
                      }),
                    },
                  ],
                },
              },
              index: 0,
              localDID: f.f.identity.id,
              ownCommitDigest: f.mls.ownCommitDigest,
              newID: () => crypto.randomUUID(),
              adoption: () => f.input.context.adoption,
            })
            expect(skipped).not.toHaveBeenCalled()
            expect(scope.anchor()).toEqual(original)
            return result
          },
        })
        expect(result.value).toMatchObject({
          consumed: false,
          prerequisite: 'app-drain',
          report: expect.objectContaining({ path: 'received' }),
        })
        expect(skipped).not.toHaveBeenCalled()
        expect(await ports.anchor.load()).toEqual(original)
        expect(await ports.control.load()).toEqual(control)
        expect(await f.f.inspectRows()).toEqual(rowsBefore)
      } finally {
        await f.group.close()
      }
    },
  )
}

for (const mode of ['real-mls', 'double'] as const) {
  for (const ownership of ['supplied', 'absent'] as const) {
    testReceivedAdmissionConformance({
      label: `registry / ${mode} / ownership context ${ownership}`,
      createFixture: async () => {
        const f = await managed(ownership, mode)
        return {
          obligated: true,
          observePersist: (observe) => f.f.onPhase('finalise', observe),
          mls: {
            ...f.mls,
            processCommit: (input: Parameters<typeof f.mls.processCommit>[0]) =>
              f.mls.processCommit({ ...input, context: { ...f.input.context, ...input.context } }),
          },
          commit: { commit: f.input.commit, context: {} },
          snapshot: () => f.group.fixture().inspectRows(),
          restart: async () => {
            await f.group.reopen()
            const fixture = f.group.fixture()
            const member = f.group.group.members[0]
            if (member === undefined) throw new Error('Missing local member')
            return await createRegistryGroupMLS({
              registry: fixture.registry,
              key: f.group.key,
              recovery: fixture.environment,
              identity: fixture.identity,
              entrySlot: member.slot,
              target: { targetID: 'hub', topicID: 'commits' },
            })
          },
          dispose: f.group.close,
        }
      },
    })
  }
}

const { FakeHub } = (await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub }

for (const buffered of [false, true]) {
  test(`real RegistryPeer admits received retention eviction and removal (buffered=${buffered})`, async () => {
    const f = await managed('absent')
    let owner: Awaited<ReturnType<typeof createRegistryPeer>> | undefined
    try {
      const hub = new FakeHub()
      const ports = f.f.device.groups.ports(f.group.key)
      owner = await createRegistryPeer({
        registry: f.f.registry,
        key: f.group.key,
        recovery: f.f.environment,
        target: { targetID: 'hub', topicID: 'commits' },
        continuation: createRecoveryContinuationPort({
          registry: f.f.registry,
          persistence: f.f.device.groups,
        }),
        createMLS: async () => f.mls,
        createPeer: async (_key, options) =>
          createVersionedGroupPeerWithControlWalk({
            ...options,
            hub,
            crypto: f.group.receiver(),
            mls: buffered
              ? options.mls
              : bindDurableClock(Reflect.get(options.mls, durableClockOf), { ...options.mls }),
            localDID: f.f.identity.id,
            protocols: {},
            handlers: {},
            control: ports.control,
            anchorStore: ports.anchor,
            appCursorStore: ports.cursor,
            appOutbox: ports.outbox,
            appPublication: createRegistryAppPublication(f.group.access()),
            appOutboxLimit: 4,
            validation: createControlValidationPort({
              access: f.group.access(),
              identity: f.f.identity,
              options: f.f.environment.options,
              restoreCandidate: async () => {
                throw new Error('No own candidate')
              },
            }),
            readEvidence: () => f.f.device.groups.readEvidence(f.group.key),
            prepareBuild: bindDurableClock(
              Reflect.get(f.group.access(), durableClockOf),
              async () => {
                throw new Error('No own build')
              },
            ),
            adopt: bindDurableClock(Reflect.get(f.group.access(), durableClockOf), async () => {
              throw new Error('No own adoption')
            }),
            deliverWelcome: async () => {},
          }).peer,
      })
      await owner.ready
      const peer = owner.peer()
      if (peer === null) throw new Error('Missing installed peer')
      await peer.replay()
      const topicID = commitTopic(await f.mls.exportRecoverySecret())
      const publish = async (commit: Uint8Array) =>
        hub.publish({
          topicID,
          senderDID: f.group.group.committer.identity.id,
          retain: 'log',
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
          }),
        })
      const epoch = f.group.access().epoch()
      for (let i = 0; i < 4; i++) await publish(new Uint8Array([0]))
      await publish(f.input.commit)
      await expect(peer.replay()).resolves.toBeDefined()
      expect(await f.f.device.groups.loadState(f.group.key)).toMatchObject({ epoch: epoch + 1 })
      await publish(await f.group.prepareCommit(0))
      await expect(peer.replay()).resolves.toBeDefined()
      expect(await f.f.device.groups.loadState(f.group.key)).toMatchObject({ terminal: true })
      expect((await ports.control.load()).applied).toEqual(
        expect.arrayContaining([expect.objectContaining({ removed: true })]),
      )
    } finally {
      owner?.dispose()
      await owner?.drained()
      await f.group.close()
    }
  })
}

for (const pending of [false, true]) {
  testReceivedAdmissionConformance({
    label: `portable / pending=${pending}`,
    createFixture: async () => {
      const f = await portable(pending)
      return {
        obligated: pending,
        mls: f.mls,
        commit: { commit: f.commit, context: {} },
        observePersist: (observe) => {
          f.store.beforeWrite = observe
        },
        snapshot: async () => f.store.snapshot(),
        restart: async () => {
          const row = f.store.snapshot()
          const state = decodeClientState(row.state)
          if (state === undefined) throw new Error('Missing durable client state')
          f.member.handle = await restoreGroup({
            state,
            credential: f.member.handle.credential,
            ledgerEntries: row.ledger,
            options: { keyRetention, resolveLedgerEntries: f.member.slot.resolve },
          })
          return createGroupMLS({
            ...testGroupMLSDependencies(f.access, f.store.control),
            identity: f.member.identity,
            entrySlot: f.member.slot,
          })
        },
      }
    },
  })
}

test.each(['fenced', 'missing-fence', 'swallowed-refusal'] as const)(
  'pending-backed portable peer preserves anchor safety when host persist is %s',
  async (persist) => {
    const f = await portable(true)
    if (persist === 'swallowed-refusal') {
      const processCommit = f.mls.processCommit
      vi.spyOn(f.mls, 'processCommit').mockImplementation((input) => {
        if (input.admission === undefined) throw new Error('Missing peer admission')
        return processCommit({
          ...input,
          admission: { ...input.admission, validate: () => false },
        })
      })
    }
    const clock = Reflect.get(f.access, durableClockOf)
    const { createMemoryAnchorStore } = (await import(
      new URL('../../rpc/test/fixtures/anchor.ts', import.meta.url).href
    )) as { createMemoryAnchorStore(): AnchorStore }
    const { createMemoryAppCursorStore } = (await import(
      new URL('../../rpc/test/fixtures/app-cursor.ts', import.meta.url).href
    )) as { createMemoryAppCursorStore(): AppCursorStore }
    const cryptoPort = createGroupCrypto({
      access: f.access,
      pending: bindDurableClock(clock, {
        ...createPendingDrainDouble(),
        list: async () => [],
        complete: async () => {},
        persistOpened: async () => {},
      }),
    })
    const hub = new FakeHub()
    const anchorStore = bindDurableClock(clock, createMemoryAnchorStore())
    const { peer, controlWalk } = createVersionedGroupPeerWithControlWalk({
      hub,
      sourceWire: createMemorySourceWire(),
      crypto: cryptoPort,
      mls: f.mls,
      localDID: f.member.identity.id,
      protocols: {},
      handlers: {},
      completion: createTestCompletion(f.store.control.key, cryptoPort.pending),
      openedDeliveryContext,
      control: f.store.control,
      anchorStore,
      appCursorStore: bindDurableClock(clock, createMemoryAppCursorStore()),
      appOutbox: bindDurableClock(
        clock,
        createMemoryAppOutbox({ key: f.store.control.key, snapshot: () => null }),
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
        identity: f.member.identity,
        options: { keyRetention },
        restoreCandidate: async () => {
          throw new Error('No own candidate')
        },
      }),
      readEvidence: () => f.store.readEvidence(),
      prepareBuild: bindDurableClock(clock, async () => {
        throw new Error('No own build')
      }),
      adopt: bindDurableClock(clock, async () => {
        throw new Error('No own adoption')
      }),
      deliverWelcome: async () => {},
    })
    try {
      await peer.replay()
      const topicID = commitTopic(await f.mls.exportRecoverySecret())
      const publish = (commit: Uint8Array) =>
        hub.publish({
          topicID,
          senderDID: f.group.committer.identity.id,
          retain: 'log',
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
          }),
        })
      const epoch = f.access.epoch()
      if (persist !== 'fenced') {
        const save = f.store.save
        let refusal: unknown
        // Both host violations can land bytes despite the access layer rejecting afterwards.
        vi.spyOn(f.store, 'save').mockImplementation(
          async (expected, state, ledger, record, write, fence) => {
            if (persist === 'swallowed-refusal') {
              try {
                fence?.()
              } catch (error) {
                refusal = error
              }
            }
            await save(expected, state, ledger, record, write)
          },
        )
        await publish(f.commit)
        const result = await controlWalk.walkCommits().catch((error: unknown) => error)
        if (persist === 'swallowed-refusal') {
          expect(refusal).toBeInstanceOf(EvictionRefused)
        }
        expect(result).toBeInstanceOf(SubmissionFenceError)
        if (persist === 'swallowed-refusal') {
          expect(result).toMatchObject({
            message: 'Persist resolved after its submission fence refused',
            cause: refusal,
          })
        } else {
          expect(result).toMatchObject({
            message: 'Persist resolved without calling its submission fence',
          })
        }
        expect(Number(decodeClientState(f.store.snapshot().state)?.groupContext.epoch)).toBe(
          epoch + 1,
        )
        expect(f.access.epoch()).toBe(epoch)
        expect((await anchorStore.load())?.pending).toMatchObject({
          epochBefore: epoch,
          epochAfter: epoch + 1,
        })
        expect(capturedEpoch.sealError?.()?.message).toBe(
          'app anchor unavailable after failed epoch advance',
        )
        if (capturedEpoch.seal === undefined) throw new Error('Missing epoch seal')
        await expect(capturedEpoch.seal('chat', new Uint8Array([1]))).rejects.toThrow(
          'app anchor unavailable after failed epoch advance',
        )
        return
      }
      await publish(f.commit)
      await peer.replay()
      expect(f.access.epoch()).toBe(epoch + 1)
      await publish(await buildRealCommit(f.group, { removes: 0 }))
      await peer.replay()
      expect((await f.store.readEvidence()).terminal).toBe(true)
    } finally {
      await peer.dispose()
      await peer.drained()
    }
  },
)

test('received admission is revalidated after portable asynchronous write preparation', async () => {
  const f = await portable(true)
  const before = structuredClone(f.store.snapshot())
  let observing = true
  const admission = admitting()
  admission.validate = vi.fn((_token, context) => {
    expect(context.startVersion(f.member.handle.groupID)).toBe(
      Reflect.get(f.store, durableClockOf).current(),
    )
    return observing
  })
  f.store.beforeWrite = () => {
    observing = false
  }
  const result = await f.mls
    .processCommit({ commit: f.commit, context: {}, admission })
    .catch((error: unknown) => error)
  expect(result).toMatchObject({
    applied: false,
    advanced: false,
    prerequisite: { kind: 'app-drain' },
  })
  expect(admission.validate).toHaveBeenCalledTimes(1)
  expect(f.store.snapshot()).toEqual(before)
})

for (const ownership of ['supplied', 'absent'] as const) {
  test(`registry fence observes asynchronous preparation (${ownership})`, async () => {
    const f = await managed(ownership)
    try {
      const before = await f.f.inspectRows()
      let observing = true
      const admission = admitting()
      admission.validate = vi.fn((_token, context) => {
        expect(context.startVersion(f.group.key.groupID)).toBe(
          Reflect.get(f.group.access(), durableClockOf).current(),
        )
        return observing
      })
      f.f.onPhase('effects', () => {
        observing = false
      })
      const outcome = await f.mls
        .processCommit({ ...f.input, admission })
        .catch((error: unknown) => error)
      expect(outcome).toMatchObject({
        applied: false,
        advanced: false,
        prerequisite: { kind: 'app-drain', report: expect.objectContaining({ path: 'received' }) },
      })
      expect(admission.validate).toHaveBeenCalledTimes(1)
      expect(await f.f.inspectRows()).toEqual(before)
    } finally {
      await f.group.close()
    }
  })
}

test('obligated portable access without persist revalidates before accepting eviction', async () => {
  const f = await portable(true)
  const clock = Reflect.get(f.access, durableClockOf)
  const access = simpleHandleAccess({
    key: { groupID: f.member.handle.groupID, incarnation: 1 },
    stateVersion: () => f.store.snapshot().revision,
    handle: () => f.member.handle,
    adopt: bindDurableClock(clock, (next) => {
      f.member.handle = next
    }),
  })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, f.store.control),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const before = encodeClientState(f.member.handle.state)
  const beforeRows = structuredClone(f.store.snapshot())
  const admission = admitting()
  admission.validate = vi.fn((_token, context) => {
    expect(context.startVersion(f.member.handle.groupID)).toBe(clock.current())
    return false
  })
  const result = await mls.processCommit({ commit: f.commit, context: {}, admission })
  expect(result).toMatchObject({
    applied: false,
    advanced: false,
    prerequisite: { kind: 'app-drain' },
  })
  expect(admission.validate).toHaveBeenCalledTimes(1)
  expect(encodeClientState(f.member.handle.state)).toEqual(before)
  expect(f.store.snapshot()).toEqual(beforeRows)
})

test('portable persist resolving without its fence fails through persist rollback', async () => {
  const f = await portable(true)
  const clock = Reflect.get(f.access, durableClockOf)
  const persistHost = vi.fn(async () => {})
  const access = simpleHandleAccess({
    key: { groupID: f.member.handle.groupID, incarnation: 1 },
    stateVersion: () => f.store.snapshot().revision,
    handle: () => f.member.handle,
    adopt: bindDurableClock(clock, (next) => {
      f.member.handle = next
    }),
    persist: bindDurableClock(clock, persistHost),
  })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, f.store.control),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const before = encodeClientState(f.member.handle.state)
  const beforeRows = structuredClone(f.store.snapshot())
  const admission = admitting()
  admission.validate = vi.fn(() => true)
  const result = await mls
    .processCommit({ commit: f.commit, context: {}, admission })
    .catch((error: unknown) => error)
  expect(result).toBeInstanceOf(SubmissionFenceError)
  expect(result).toMatchObject({ name: 'SubmissionFenceError' })
  expect(persistHost).toHaveBeenCalledTimes(1)
  expect(admission.validate).not.toHaveBeenCalled()
  expect(encodeClientState(f.member.handle.state)).toEqual(before)
  expect(f.store.snapshot()).toEqual(beforeRows)
})

test('custom received access that skips fencing is refused before persistence', async () => {
  const f = await portable(true)
  const mutate = vi.fn()
  const access = {
    ...f.access,
    mutate: new Proxy(f.access.mutate, {
      apply(target, receiver, args) {
        mutate()
        return Reflect.apply(target, receiver, args)
      },
    }),
  }
  bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, f.store.control),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const before = f.store.snapshot()
  await expect(
    mls.processCommit({ commit: f.commit, context: {}, admission: admitting() }),
  ).rejects.toMatchObject({ name: 'SubmissionFenceError' })
  expect(mutate).not.toHaveBeenCalled()
  expect(f.store.snapshot()).toEqual(before)
})

test('compliant custom received access runs and settles the exported submission hook', async () => {
  const f = await portable(true)
  const host = await createTransactionalAccess(f.member, f.store)
  const access = bindEvictionFencing(host.access)
  bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, f.store.control),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const admission = { ...admitting(), validate: vi.fn(() => true), settled: vi.fn() }
  expect(await mls.processCommit({ commit: f.commit, context: {}, admission })).toMatchObject({
    applied: true,
  })
  expect(admission.validate).toHaveBeenCalledTimes(1)
  expect(admission.settled).toHaveBeenCalledTimes(1)
})

async function deferredReceived(fence: boolean, failWrite = false) {
  const f = await portable(true)
  const events: Array<string> = []
  const callbacks = { committed: [] as Array<() => void>, rolledBack: [] as Array<() => void> }
  const access: UnmanagedHandleAccess = {
    ...f.access,
    async mutate(fn) {
      const row = f.store.snapshot()
      const state = decodeClientState(row.state)
      if (state === undefined) throw new Error('Missing source state')
      const working = await restoreGroup({
        state,
        credential: f.member.handle.credential,
        ledgerEntries: row.ledger,
        options: { keyRetention, resolveLedgerEntries: f.member.slot.resolve },
      })
      let staged: { candidate: GroupHandle; ctx?: PersistContext } | undefined
      const hooks: Array<SubmitHook> = []
      try {
        const result = await fn(working, async (candidate, ctx) => {
          staged = { candidate, ctx }
          if (ctx?.submit !== undefined && fence)
            bindEvictionSubmission(
              {
                onSubmit: (hook) => hooks.push(hook),
                onCommit: (callback) => callbacks.committed.push(callback),
                onRollback: (callback) => callbacks.rolledBack.push(callback),
              },
              ctx.submit,
            )
          events.push('persist-resolved')
        })
        events.push('callback-resolved')
        if (staged !== undefined && fence) {
          await f.store.save(
            row.revision,
            encodeClientState(staged.candidate.state),
            staged.candidate.ledgerTokens,
            undefined,
            undefined,
            () => {
              runSubmitHooks(hooks, {
                startVersion: () => Reflect.get(f.access, durableClockOf).current(),
              })
              events.push('fenced')
              if (failWrite) throw new Error('Root write rejected')
            },
            staged.ctx?.appDrainTransition,
          )
          f.member.handle = staged.candidate
          for (const callback of callbacks.committed) callback()
        }
        events.push('mutate-resolved')
        return result
      } catch (error) {
        for (const callback of callbacks.rolledBack) callback()
        throw error
      }
    },
  }
  bindDurableClock(Reflect.get(f.access, durableClockOf), access)
  bindEvictionFencing(access)
  bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, f.store.control),
    identity: f.member.identity,
    entrySlot: f.member.slot,
  })
  const admission = {
    ...admitting(),
    validate: vi.fn(() => true),
    settled: vi.fn(() => {
      events.push('settled')
    }),
  }
  return { ...f, mls, admission, events }
}

test('two-phase received custom access fences after persist and callback resolve', async () => {
  const f = await deferredReceived(true)
  const before = await f.mls.readEpoch()
  expect(
    await f.mls.processCommit({ commit: f.commit, context: {}, admission: f.admission }),
  ).toMatchObject({ applied: true, advanced: true })
  expect(await f.mls.readEpoch()).toBe(before + 1)
  expect(f.events).toEqual([
    'persist-resolved',
    'callback-resolved',
    'fenced',
    'mutate-resolved',
    'settled',
  ])
  expect(f.admission.validate).toHaveBeenCalledTimes(1)
  expect(f.admission.settled).toHaveBeenCalledTimes(1)
})

test('declared two-phase received custom access that never fences is refused', async () => {
  const f = await deferredReceived(false)
  const before = f.store.snapshot()
  await expect(
    f.mls.processCommit({ commit: f.commit, context: {}, admission: f.admission }),
  ).rejects.toMatchObject({ name: 'SubmissionFenceError' })
  expect(f.store.snapshot()).toEqual(before)
  expect(f.admission.validate).not.toHaveBeenCalled()
  expect(f.admission.settled).toHaveBeenCalledTimes(1)
})

test('two-phase received write rejection settles after root rollback', async () => {
  const f = await deferredReceived(true, true)
  const before = f.store.snapshot()
  await expect(
    f.mls.processCommit({ commit: f.commit, context: {}, admission: f.admission }),
  ).rejects.toThrow('Root write rejected')
  expect(f.store.snapshot()).toEqual(before)
  expect(f.admission.settled).toHaveBeenCalledTimes(1)
  expect(f.events.at(-1)).toBe('settled')
})

test('a failed later submission fence remains refused after an earlier successful close', () => {
  const failure = new Error('later root validation refused')
  let valid = true
  const submit = trackEvictionSubmission({
    validate() {
      if (!valid) throw failure
    },
    close() {},
  })
  const context = { startVersion: () => 0 }
  submit.submit.validate?.(context)
  submit.submit.close?.()
  valid = false
  expect(() => submit.submit.validate?.(context)).toThrow(failure)
  expect(() => submit.assertComplete()).toThrow(SubmissionFenceError)
  submit.settle('rolled-back')
})

test.each([
  { failure: undefined, previouslyClosed: false },
  { failure: null, previouslyClosed: false },
  { failure: undefined, previouslyClosed: true },
  { failure: null, previouslyClosed: true },
])(
  'a later $failure validator rejection keeps the submission fence refused (previously closed: $previouslyClosed)',
  ({ failure, previouslyClosed }) => {
    let valid = true
    const close = vi.fn()
    const tracker = trackEvictionSubmission({
      validate() {
        if (!valid) throw failure
      },
      close,
    })
    const context = { startVersion: () => 0 }
    tracker.submit.validate?.(context)
    if (previouslyClosed) tracker.submit.close?.()
    close.mockClear()
    valid = false
    let rejected = false
    try {
      tracker.submit.validate?.(context)
    } catch (error) {
      rejected = true
      expect(error).toBe(failure)
    }
    expect(rejected).toBe(true)
    tracker.submit.close?.()
    expect(close).not.toHaveBeenCalled()
    expect(() => tracker.assertComplete()).toThrow(SubmissionFenceError)
    try {
      tracker.assertComplete()
    } catch (error) {
      expect(error).toBeInstanceOf(SubmissionFenceError)
      expect(error).toHaveProperty('cause', failure)
    }
    tracker.settle('rolled-back')
  },
)

test('root commit and rollback callbacks settle one submission hook exactly once', () => {
  const hook: SubmitHook = {}
  const settled = vi.fn()
  registerEvictionSettlement(hook, settled)
  const committed: Array<() => void> = []
  const rolledBack: Array<() => void> = []
  bindEvictionSubmission(
    {
      onSubmit() {},
      onCommit: (callback) => committed.push(callback),
      onRollback: (callback) => rolledBack.push(callback),
    },
    hook,
  )
  committed[0]?.()
  rolledBack[0]?.()
  committed[0]?.()
  expect(settled).toHaveBeenCalledExactlyOnceWith('committed')
})
