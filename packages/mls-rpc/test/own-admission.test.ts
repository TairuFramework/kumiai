import { encodeClientState, restoreGroup } from '@kumiai/mls'
import type { AdmissionContext, AnchorSlot } from '@kumiai/rpc'
import {
  asLogPosition,
  bindDurableClock,
  controlBatch,
  digestAppliedCommit,
  durableClockOf,
} from '@kumiai/rpc'
import {
  createPendingDrainDouble,
  testOwnAdmissionConformance,
  testReplacementAdmissionConformance,
} from '@kumiai/rpc-conformance'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import { prepareControlOccurrence } from '../../rpc/lib/control-prepare.js'
import {
  decodeControlJournal,
  encodeControlJournal,
  ownCommitTransition,
} from '../src/control-journal.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS } from '../src/mls.js'
import { admissionOf, bindAdmissionAccess } from '../src/registry/admission-configuration.js'
import {
  bindControlCandidateRestore,
  bindRegistryControlBatch,
} from '../src/registry/control-batch.js'
import { managedOwnAdmissionFixture, ownAdmissionFixture } from './fixtures/own-admission.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { portAccess } from './fixtures/port-group.js'
import {
  createRealGroup,
  persistedTestAccess,
  testGroupMLSDependencies,
} from './fixtures/real-group.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { createSealedControlAccess } from './fixtures/sealed-control-access.js'
import { restoreMemoryControlHandle } from './fixtures/sealed-memory-mls.js'
import { createTransactionalStore } from './fixtures/transactional-access.js'

const admitting = (): AdmissionContext => ({
  admit: (report) => ({
    ...report,
    basis: 'coverage',
    version: 0,
    observationHealth: 0,
    durable: { writeVersion: 0, retainedIngress: 0 },
  }),
  validate: () => true,
})
const refusing = (): AdmissionContext => ({ admit: vi.fn(() => null), validate: () => true })
afterEach(() => vi.restoreAllMocks())

for (const kind of ['simple', 'transactional'] as const) {
  testOwnAdmissionConformance({ label: kind, createFixture: () => ownAdmissionFixture(kind) })
  test(`own removal refused keeps journal and slot (${kind})`, async () => {
    const f = await ownAdmissionFixture(kind)
    const before = await f.snapshot()
    expect(before.control.commitOnce?.journal).toEqual(f.slot.journal)
    expect(before.control.commitOnce?.acceptedAs).toBe(f.proof.position)
    expect(before.control.commitOnce?.payload).toEqual(f.slot.payload)
    const admission = refusing()
    expect(await f.adopt(admission)).toMatchObject({
      applied: false,
      advanced: false,
      prerequisite: { kind: 'app-drain', report: { path: 'own' } },
    })
    expect(await f.snapshot()).toEqual(before)
    expect(await f.adopt(admitting())).toBe('installed')
    expect(f.store.snapshot().control.commitOnce).toBeNull()
    expect((await f.store.readEvidence()).source.identity?.epoch).toBe(f.candidateEpoch)
  })
  test(`own admission sees the reconciled candidate (${kind})`, async () => {
    const f = await ownAdmissionFixture(kind)
    const admission = refusing()
    vi.mocked(admission.admit).mockImplementation(() => {
      expect(f.reconciled(), 'reconciliation finished at admission').toBe(true)
      return null
    })
    await f.adopt(admission)
    expect(f.reconciled()).toBe(true)
    expect(admission.admit).toHaveBeenCalledWith(
      expect.objectContaining({ toEpoch: f.candidateEpoch }),
    )
  })
}

async function replacement(mode: 'real-mls' | 'double' = 'real-mls') {
  const group = await createRealGroup(2, crypto.randomUUID())
  const member = group.members[0]
  const responder = group.members[1]
  if (member === undefined || responder === undefined) throw new Error('Missing recovery members')
  for (const current of [member, responder])
    current.handle = await registryHandle({
      mode,
      handle: current.handle,
      options: { resolveLedgerEntries: current.slot.resolve },
    })
  const store = createTransactionalStore(member.handle)
  const access = portAccess(
    persistedTestAccess(
      {
        handle: () => member.handle,
        adopt: (next) => {
          member.handle = next
        },
      },
      store,
    ),
    mode,
  )
  createGroupCrypto({
    access,
    pending: bindDurableClock(Reflect.get(access, durableClockOf), {
      ...createPendingDrainDouble(),
      list: async () => [],
      complete: async () => {},
      persistOpened: async () => {},
    }),
  })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, store.control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  const other = createGroupMLS({
    ...testGroupMLSDependencies(
      persistedTestAccess({
        handle: () => responder.handle,
        adopt: (next) => {
          responder.handle = next
        },
      }),
    ),
    identity: responder.identity,
    entrySlot: responder.slot,
  })
  const requestID = crypto.randomUUID()
  const { request, requestKey } = await mls.createRecoveryRequest({ requestID })
  const pending = await mls.applyRecovery({
    sealed: await other.sealGroupInfo(request),
    requestID,
    requestKey,
  })
  if (pending === null || 'renewalRequired' in pending) throw new Error('Missing recovery')
  const source = (await store.readEvidence()).source
  if (source.identity === null) throw new Error('Missing recovery source')
  await store.control.apply(
    {
      putRejoin: {
        id: requestID,
        stage: 'confirmed',
        publishID: requestID,
        expectedHead: null,
        payload: pending.commit,
        payloadDigest: digestAppliedCommit(pending.commit),
        requestID,
        request,
        requestKey,
        candidate: pending.serialize(),
        candidateIdentity: pending.candidateIdentity,
        source: {
          key: source.key,
          epoch: source.identity.epoch,
          authenticator: source.identity.authenticator,
          head: null,
        },
        digest: digestAppliedCommit(pending.commit),
        epochAfter: pending.epoch,
        ledgerBefore: member.handle.ledgerTokens,
        conflictEpoch: null,
        position: asLogPosition('confirmed-recovery'),
        verdict: new Uint8Array([1]),
      },
    },
    crypto.randomUUID(),
  )
  const readable = [
    ...new Set([
      Number(member.handle.epoch),
      ...[...member.handle.state.historicalReceiverData.keys()].map(Number),
    ]),
  ].sort((a, b) => a - b)
  const install = (admission?: AdmissionContext) =>
    pending.onAccepted(
      () => ({ mutationID: requestID, changes: { deleteRejoin: true } }),
      admission,
    )
  return {
    pending,
    mls,
    store,
    install,
    readable,
    transition: digestAppliedCommit(pending.candidateIdentity.authenticator),
    snapshot: async () => structuredClone(store.snapshot()),
    beforeWrite: (fn: () => void) => {
      store.beforeWrite = fn
    },
  }
}

for (const mode of ['real-mls', 'double'] as const)
  testReplacementAdmissionConformance({
    label: `portable ${mode}`,
    createFixture: () => replacement(mode),
  })
test('replacement refused stays accepted and retries with the same recovery id', async () => {
  const f = await replacement()
  const transitions: Array<string> = []
  const admission = refusing()
  vi.mocked(admission.admit).mockImplementation((report) => {
    transitions.push(report.transition)
    return null
  })
  const before = await f.snapshot()
  expect(await f.install(admission)).toMatchObject({
    applied: false,
    advanced: false,
    prerequisite: { kind: 'app-drain' },
  })
  expect(await f.snapshot()).toEqual(before)
  expect((await f.store.control.load()).rejoin).toEqual(before.control.rejoin)
  const retry = admitting()
  const admit = retry.admit
  retry.admit = (report) => {
    transitions.push(report.transition)
    return admit(report)
  }
  await f.install(retry)
  expect(transitions).toHaveLength(2)
  expect(transitions[1]).toBe(transitions[0])
  expect((await f.store.control.load()).rejoin).toBeNull()
  expect(await f.mls.readEpoch()).toBe(f.pending.epoch)
})

for (const mode of ['real-mls', 'double'] as const) {
  for (const ownership of ['supplied', 'absent'] as const) {
    testOwnAdmissionConformance({
      label: `registry / ${mode} / ownership ${ownership}`,
      createFixture: () => managedOwnAdmissionFixture(mode, ownership),
    })
  }
}

for (const mode of ['real-mls', 'double'] as const)
  for (const gap of [false, true])
    test(`own buffered refusal keeps anchor and never skips (${mode}, gap=${gap})`, async () => {
      const f = await managedOwnAdmissionFixture(mode, 'absent')
      try {
        const before = await f.snapshot()
        const writeVersion = f.clock.current()
        const { result, skipped } = await f.prepareOccurrence(refusing(), gap)
        expect(result).toMatchObject({
          consumed: false,
          advanced: false,
          prerequisite: 'app-drain',
          report: { path: 'own' },
        })
        expect(skipped()).toBe(0)
        expect(f.clock.current(), 'refusal commits zero writes').toBe(writeVersion)
        expect(await f.snapshot()).toEqual(before)
      } finally {
        await f.dispose()
      }
    })

test('own obligated adoption without admission fails closed', async () => {
  const f = await ownAdmissionFixture()
  try {
    const before = await f.snapshot()
    await expect(f.port.adopt(f.slot.journal, await f.expected(), f.write)).rejects.toMatchObject({
      name: 'AdmissionMissingError',
    })
    expect(await f.snapshot()).toEqual(before)
  } finally {
    f.dispose()
  }
})
test('replacement obligated installation without admission fails closed', async () => {
  const f = await replacement()
  const before = await f.snapshot()
  await expect(f.install()).rejects.toMatchObject({ name: 'AdmissionMissingError' })
  expect(await f.snapshot()).toEqual(before)
})

async function rootReplacement(mode: 'real-mls' | 'double', ownership: 'supplied' | 'absent') {
  const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    ownershipContext: ownership === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
  })
  const f = group.fixture()
  const member = group.group.members[0]
  const responder = group.group.members[1]
  if (member === undefined || responder === undefined) throw new Error('Missing recovery members')
  let prepared = () => {}
  const sealed = await createSealedControlAccess(
    f.device.groups,
    group.key,
    () => {},
    () => prepared(),
    member.handle,
    (input) =>
      (mode === 'double' ? restoreMemoryControlHandle : restoreGroup)({
        ...input,
        options: f.environment.options,
      }),
  )
  bindAdmissionAccess(sealed.access, { mode: 'managed', lifecycleGeneration: 0 })
  const access = portAccess(sealed.access, mode)
  const control = f.device.groups.ports(group.key).control
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, control),
    identity: member.identity,
    entrySlot: member.slot,
  })
  const other = createGroupMLS({
    ...testGroupMLSDependencies(
      persistedTestAccess({
        handle: () => responder.handle,
        adopt: (next) => {
          responder.handle = next
        },
      }),
    ),
    identity: responder.identity,
    entrySlot: responder.slot,
  })
  const requestID = crypto.randomUUID()
  const { request, requestKey } = await mls.createRecoveryRequest({ requestID })
  const pending = await mls.applyRecovery({
    sealed: await other.sealGroupInfo(request),
    requestID,
    requestKey,
  })
  if (pending === null || 'renewalRequired' in pending) throw new Error('Missing replacement')
  return {
    journalOnly: async (admission: AdmissionContext) => {
      const current = await sealed.access.readControl(async (value) => value)
      const journal = encodeControlJournal({
        version: 1,
        source: current.source,
        checkpoint: null,
        sourceState: encodeClientState(current.handle.state),
        sourceCredential: current.handle.credential,
        sourceLedger: current.handle.ledgerTokens,
        candidate: encodeClientState(current.handle.state),
      })
      const transition = digestAppliedCommit(current.handle.state.keySchedule.epochAuthenticator)
      const result = await sealed.access
        .replace(
          current.handle,
          () => ({
            mutationID: crypto.randomUUID(),
            expected: { ...current.source, journal },
            changes: {},
          }),
          undefined,
          admission,
        )
        .catch((error: unknown) => error)
      return { result, transition }
    },
    install: (admission: AdmissionContext) =>
      pending.onAccepted(
        () => ({ mutationID: requestID, changes: { deleteRejoin: true } }),
        admission,
      ),
    transition: digestAppliedCommit(pending.candidateIdentity.authenticator),
    readable: [
      ...new Set([
        Number(member.handle.epoch),
        ...[...member.handle.state.historicalReceiverData.keys()].map(Number),
      ]),
    ].sort((a, b) => a - b),
    snapshot: () => f.inspectRows(),
    beforeWrite: (fn: () => void) => {
      prepared = fn
    },
    dispose: group.close,
  }
}
for (const mode of ['real-mls', 'double'] as const)
  for (const ownership of ['supplied', 'absent'] as const)
    testReplacementAdmissionConformance({
      label: `root persistence / ${mode} / ownership ${ownership}`,
      createFixture: () => rootReplacement(mode, ownership),
    })

for (const mode of ['real-mls', 'double'] as const)
  for (const ownership of ['supplied', 'absent'] as const)
    for (const kind of ['journal', 'reference'] as const)
      test(`managed ${kind} adoption converts write-tick refusal (${mode}, ${ownership})`, async () => {
        const f = await managedOwnAdmissionFixture(mode, ownership)
        try {
          const adopt = await f.prepareCommandAdopt(kind)
          const before = await f.snapshot()
          const context = admitting()
          context.validate = () => false
          expect(await adopt(context).catch((error: unknown) => error)).toMatchObject({
            applied: false,
            advanced: false,
            prerequisite: { kind: 'app-drain', report: { path: 'own' } },
          })
          expect(await f.snapshot()).toEqual(before)
          expect(await adopt(admitting())).toBe('installed')
        } finally {
          await f.dispose()
        }
      })

test('own transition without an applied row derives from the saved candidate', async () => {
  const f = await ownAdmissionFixture()
  try {
    const write = {
      ...f.write,
      expected: { ...(await f.expected()), journal: f.slot.journal },
      changes: {},
    }
    const candidate = decodeControlJournal(f.slot.journal).candidate
    const expected = toB64U(sha256(candidate))
    expect(ownCommitTransition(write)).toBe(expected)
    expect(ownCommitTransition({ ...write, mutationID: 'another-attempt' })).toBe(expected)
  } finally {
    f.dispose()
  }
})

for (const kind of ['simple', 'transactional'] as const)
  test(`journal without occurrence uses replacement identity (${kind})`, async () => {
    const f = await ownAdmissionFixture(kind)
    try {
      const source = await f.access.readControl(async ({ source }) => source)
      const next = await f.restoreCandidate(decodeControlJournal(f.slot.journal).candidate)
      const admission = refusing()
      await expect(
        f.access.replace(
          next,
          () => ({
            ...f.write,
            expected: { ...source, journal: f.slot.journal },
          }),
          undefined,
          admission,
        ),
      ).rejects.toMatchObject({ name: 'EvictionRefused' })
      expect(admission.admit).toHaveBeenCalledWith(
        expect.objectContaining({
          path: 'replacement',
          transition: digestAppliedCommit(next.state.keySchedule.epochAuthenticator),
        }),
      )
      expect(f.reconciled()).toBe(false)
    } finally {
      f.dispose()
    }
  })

for (const gap of [false, true])
  test(`standalone buffered own refusal restores rows without skipping (gap=${gap})`, async () => {
    const f = await ownAdmissionFixture('simple', true)
    try {
      const slot = f.slot
      const payload = slot.payload
      let anchor: AnchorSlot | null = {
        anchor: { epoch: slot.epoch, secret: new Uint8Array(32).fill(9) },
      }
      const anchorStore = {
        load: async () => structuredClone(anchor),
        save: async (value: AnchorSlot) => {
          anchor = structuredClone(value)
        },
      }
      bindControlCandidateRestore(f.access, f.restoreCandidate)
      bindRegistryControlBatch(f.access, {
        key: f.store.control.key,
        entryLabelKey: f.access,
        run: async (input) => {
          const value = await input.prepare({
            execution: { admission: admissionOf(input) },
            access: f.access,
            control: f.store.control,
            anchor: anchorStore,
            saveBuilt: f.store.saveBuilt,
            sourceScope: {
              assertLive: () => {},
              call: (fn) => fn(),
              onRevoke: () => () => {},
              authority: (value) => value,
              protect: (handle) => handle,
            },
          })
          return { value, epoch: slot.epoch, control: await f.store.control.load(), anchor }
        },
      })
      const mls = createGroupMLS({
        ...testGroupMLSDependencies(f.access, f.store.control),
        identity: f.member.identity,
        entrySlot: f.member.slot,
      })
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing standalone batch')
      const before = structuredClone(f.store.snapshot())
      const beforeAnchor = await anchorStore.load()
      const skip = vi.fn()
      const skipped = () => skip.mock.calls.length
      const admission = refusing()
      const result = await batch.run({
        source: 'standalone-own',
        admission,
        prepare: async (scope) => {
          const stage = scope.stageControl
          scope.stageControl = (...args) => {
            if (args[2] !== undefined) skip()
            stage(...args)
          }
          return prepareControlOccurrence({
            scope,
            page: {
              topicID: 'commits',
              after: null,
              generation: 0,
              result: {
                head: f.proof.position,
                oldest: null,
                gap,
                messages: [
                  {
                    topicID: 'commits',
                    sequenceID: f.proof.position,
                    senderDID: f.member.identity.id,
                    payload,
                  },
                ],
              },
            },
            index: 0,
            localDID: f.member.identity.id,
            ownCommitDigest: mls.ownCommitDigest,
            adoption: () => {
              throw new Error('Own occurrence must use its saved journal')
            },
            newID: () => crypto.randomUUID(),
          })
        },
      })
      expect(result.value).toMatchObject({
        consumed: false,
        advanced: false,
        prerequisite: 'app-drain',
        report: { path: 'own' },
      })
      expect(admission.admit).toHaveBeenCalledTimes(1)
      expect(skipped()).toBe(0)
      await f.store.settled()
      expect(f.store.snapshot()).toMatchObject({
        control: before.control,
        state: before.state,
        ledger: before.ledger,
        anchorSlot: before.anchorSlot,
        checkpoints: before.checkpoints,
      })
      expect(await anchorStore.load()).toEqual(beforeAnchor)
    } finally {
      f.dispose()
    }
  })

for (const mode of ['real-mls', 'double'] as const)
  test(`journal without occurrence uses replacement identity (sealed ${mode})`, async () => {
    const f = await rootReplacement(mode, 'absent')
    try {
      const admission = refusing()
      const { result, transition } = await f.journalOnly(admission)
      expect(result).toMatchObject({ name: 'EvictionRefused' })
      expect(admission.admit).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'replacement', transition }),
      )
    } finally {
      await f.dispose()
    }
  })
