import { commitKeyRotation, encodeClientState, restoreGroup } from '@kumiai/mls'
import type { AdmissionContext, ReadyControlScope } from '@kumiai/rpc'
import {
  asLogPosition,
  bindDurableClock,
  controlBatch,
  digestAppliedCommit,
  durableClockOf,
  encodeCommitFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { testReceivedAdmissionConformance } from '@kumiai/rpc-conformance'
import { afterEach, expect, test, vi } from 'vitest'

import { prepareControlOccurrence } from '../../rpc/lib/control-prepare.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS } from '../src/mls.js'
import {
  AdmissionMissingError,
  admissionOf,
  setAdmission,
} from '../src/registry/admission-configuration.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import {
  buildRealCommit,
  createRealGroup,
  persistedTestAccess,
  testGroupMLSDependencies,
} from './fixtures/real-group.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { createTransactionalStore } from './fixtures/transactional-access.js'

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
    const position = asLogPosition(String(epoch).padStart(5, '0'))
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
        const f = await managed(ownership, mode, true)
        return {
          mls: f.mls,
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
