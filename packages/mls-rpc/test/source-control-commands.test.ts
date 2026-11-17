import { Buffer } from 'node:buffer'
import { randomIdentity } from '@kokuin/token'
import * as Mls from '@kumiai/mls'
import { createKeyPackageBundle, GroupHandle } from '@kumiai/mls'
import type { LogHub } from '@kumiai/rpc'
import {
  asLogPosition,
  bindDurableClock,
  type CommitContext,
  ControlWriteNotCommittedError,
  controlBatch,
  digestAppliedCommit,
  durableClockOf,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
  PeerRemovedError,
  type ReadyControlScope,
} from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import { createRegistryAppPublication } from '../src/app-publication.js'
import { createControlBuildPort, createPersistenceBuildSaver } from '../src/control-build.js'
import { createControlValidationPort } from '../src/control-validation.js'
import * as cryptoCommands from '../src/crypto.js'
import { entryCapability } from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import { ReentrantOwnershipError, StorageOutcomeUnknownError } from '../src/persistence-errors.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { deferred } from '../src/runtime.js'
import { testAdmission } from './fixtures/admission.js'
import { authoringAccessFixture, rotationIntent } from './fixtures/authoring-access.js'
import {
  createAsyncLocalOwnershipContext,
  createRetainingOwnershipContext,
  openedDeliveryContext,
} from './fixtures/ownership-context.js'
import { testHandleAccess } from './fixtures/real-group.js'
import {
  createRegistryFixture,
  registryFixtureObserveRestoredControl,
} from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { memoryModel } from './fixtures/sealed-memory-mls.js'
import { flushReady } from './fixtures/source-executor.js'
import { createVersionedGroupPeerWithControlWalk as createGroupPeerWithControlWalk } from './fixtures/versioned-peer.js'

afterEach(() => vi.restoreAllMocks())

test.each(
  (['real-mls', 'double'] as const).flatMap((mode) =>
    [false, true].flatMap((context) =>
      ['ordinary', 'batched'].flatMap((path) =>
        (['commit', 'sealedEntries'] as const).map((field) => ({ mode, context, path, field })),
      ),
    ),
  ),
)(
  '$path admission detaches Buffer $field ($mode, context=$context)',
  async ({ mode, context, path, field }) => {
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      ownershipContext: context ? createAsyncLocalOwnershipContext() : undefined,
    })
    try {
      const f = group.fixture()
      const author = group.group.committer
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local member')
      const token = await Mls.signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'Buffer admission',
        },
      })
      const commit = Buffer.from(
        mode === 'real-mls'
          ? (await Mls.commitLedgerEntries({ group: author.handle, tokens: [token] })).commitMessage
          : memoryModel(author.handle).buildCommit([token]),
      )
      const sender = cryptoCommands.createGroupCrypto({
        access: testHandleAccess({ handle: () => author.handle, adopt: async () => {} }),
      })
      const sealedEntries = Buffer.from(
        (await sender.sealEntries(encodeLedgerEntries([token]))).sealed,
      )
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'buffer-admission' },
      })
      const apply = () => {
        const pending =
          path === 'ordinary'
            ? mls.processCommit({ admission: testAdmission, commit, context: { sealedEntries } })
            : undefined
        if (pending !== undefined) {
          const admitted = { commit, sealedEntries }
          admitted[field].fill(0)
          return pending
        }
        const batch = controlBatch(mls)
        if (batch === undefined) throw new Error('Missing control batch')
        return batch
          .run({
            source: 'buffer-admission',
            prepare: (scope) => {
              const pending = scope.prepareCommit({
                admission: testAdmission,
                commit,
                context: { sealedEntries },
              })
              const admitted = { commit, sealedEntries }
              admitted[field].fill(0)
              return pending
            },
          })
          .then((result) => result.value)
      }
      await expect(apply(), 'admitted Buffer bytes survive caller mutation').resolves.toMatchObject(
        { applied: true, advanced: true },
      )
      expect(await f.device.groups.loadState(group.key)).toMatchObject({
        ledger: expect.arrayContaining([token]),
      })
    } finally {
      await group.close()
    }
  },
)

test.each(
  (['real-mls', 'double'] as const).flatMap((mode) =>
    [false, true].flatMap((context) =>
      ['ordinary', 'batched'].map((path) => ({ mode, context, path })),
    ),
  ),
)(
  '$path adoption result getters cannot enter a root ($mode, context=$context)',
  async ({ mode, context, path }) => {
    const { group, f, mls, commit } = await terminalFixture(context, mode)
    let nested: Promise<unknown> | undefined
    let entered = false
    let getterCalls = 0
    try {
      const capability = entryCapability(f.device.groups)
      if (capability === null) throw new Error('Missing capability')
      const input: CommitContext = {
        adoption: (staged) => ({
          mutationID: crypto.randomUUID(),
          get changes() {
            getterCalls++
            try {
              nested = capability.read(group.key.groupID, async () => {
                entered = true
              })
            } catch (error) {
              nested = Promise.reject(error)
            }
            void nested.catch(() => {})
            return {
              commitOnce: null,
              cursor: { position: asLogPosition('01'), epoch: staged.epochAfter },
              putApplied: [
                {
                  epoch: staged.epochAfter,
                  digest: digestAppliedCommit(commit),
                  payloadDigest: 'getter-removal',
                  sequenceID: asLogPosition('01'),
                  opID: null,
                  removed: staged.removed,
                },
              ],
            }
          },
        }),
      }
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing control batch')
      const pending =
        path === 'ordinary'
          ? mls.processCommit({ admission: testAdmission, commit, context: input })
          : batch
              .run({
                source: 'adoption-getters',
                prepare: (scope) =>
                  scope.prepareCommit({ admission: testAdmission, commit, context: input }),
              })
              .then((result) => result.value)
      await expect(pending).resolves.toMatchObject({ applied: true, advanced: false })
      expect(getterCalls, 'returned adoption getters are evaluated').toBeGreaterThan(0)
      await expect(
        nested,
        'adoption getters retain the callback root guard',
      ).rejects.toBeInstanceOf(ReentrantOwnershipError)
      expect(entered, 'a getter cannot enqueue a root for later execution').toBe(false)
    } finally {
      await Promise.allSettled([nested])
      await group.close()
    }
  },
)

function assertPublicData(value: unknown): void {
  if (value === null || value === undefined) return
  expect(typeof value, 'callbacks must never receive private authority').not.toBe('function')
  if (typeof value !== 'object' || value instanceof Uint8Array) return
  expect(
    Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype,
    'callbacks receive plain data only',
  ).toBe(true)
  for (const item of Object.values(value)) assertPublicData(item)
}

function frame(commit: Uint8Array, sealed: Uint8Array) {
  return {
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
    }),
    publishID: 'contained-control',
    expectedHead: null,
  }
}

test('managed invitation creation needs no raw source handle', async () => {
  const f = await authoringAccessFixture('registry', 'committer')
  try {
    const access = await f.fixture.registry.access(f.key.groupID)
    expect(access.createInvite, 'managed invitation must accept public parameters').toBeTypeOf(
      'function',
    )
    const recipient = randomIdentity()
    const { invite } = await access.createInvite({
      recipientDID: recipient.id,
      permission: 'member',
    })
    const bundle = await createKeyPackageBundle({ identity: recipient })
    const intent = { ...rotationIntent, id: 'invite', kind: 'invite' as const }
    await f.control().apply({ putOperations: [intent] }, 'enqueue-invite')
    const build = createControlBuildPort({
      access: f.access,
      control: f.control(),
      resolveBuild: async () => ({ kind: 'invite', keyPackage: bundle.publicPackage, invite }),
      now: () => 1,
      newID: () => crypto.randomUUID(),
    })
    expect(
      await build.prepareBuild(intent, async (built, entries) => {
        expect(built).not.toHaveProperty('journal')
        expect(entries.sealed).toBeInstanceOf(Uint8Array)
        return frame(built.commit, entries.sealed)
      }),
    ).toMatchObject({ kind: 'saved' })
    const saved = (await f.control().load()).commitOnce
    expect(saved?.welcome?.recipients).toEqual([recipient.id])
    expect(saved?.opID).toBe('invite')
  } finally {
    await f.close()
  }
})

test('framing callback receives no private authority', async () => {
  const f = await authoringAccessFixture('registry')
  try {
    await f.control().apply({ putOperations: [rotationIntent] }, 'enqueue')
    const result = await f.port().prepareBuild(rotationIntent, async (built, entries) => {
      assertPublicData(built)
      assertPublicData(entries)
      expect(built, 'framing must never receive the candidate journal').not.toHaveProperty(
        'journal',
      )
      expect(entries, 'framing receives presealed data, never a sealing closure').toEqual({
        sealed: expect.any(Uint8Array),
        epoch: f.access.epoch(),
      })
      const entry = entryCapability(f.fixture.device.groups)
      if (entry === null) throw new Error('Missing entry')
      // A root read completing here proves framing runs after the build releases G.
      await entry.read(f.key.groupID, async (reads) => reads.lifetime())
      return frame(built.commit, entries.sealed)
    })
    expect(result.kind).toBe('saved')
  } finally {
    await f.close()
  }
})

test('control build owns every async private continuation', async () => {
  const f = await authoringAccessFixture('registry')
  const entered = deferred<void>()
  const release = deferred<void>()

  const build = Mls.commitKeyRotation
  vi.spyOn(Mls, 'commitKeyRotation').mockImplementation(async (...args) => {
    entered.resolve()
    await release.promise
    return build(...args)
  })
  let work: Promise<unknown> | undefined
  let competitor: Promise<unknown> | undefined
  try {
    await f.control().apply({ putOperations: [rotationIntent] }, 'enqueue')
    work = f
      .port()
      .prepareBuild(rotationIntent, async (built, entries) => frame(built.commit, entries.sealed))
    await entered.promise
    let admitted = false
    const entry = entryCapability(f.fixture.device.groups)
    if (entry === null) throw new Error('Missing entry')
    competitor = entry.read(f.key.groupID, async () => {
      admitted = true
    })
    await flushReady()
    expect(admitted, 'G must cover the suspended private derivation').toBe(false)
    release.resolve()
    await Promise.all([work, competitor])
  } finally {
    release.resolve()
    await Promise.allSettled([work, competitor])
    await f.close()
  }
})

test('validation facade cannot retain usable private authority', async () => {
  const f = await authoringAccessFixture('registry')
  try {
    await f.control().apply({ putOperations: [rotationIntent] }, 'enqueue')
    await f
      .port()
      .prepareBuild(rotationIntent, async (built, entries) => frame(built.commit, entries.sealed))
    const stored = (await f.control().load()).commitOnce
    if (stored === null) throw new Error('Missing build')
    const payload = stored.payload
    const saved = { ...stored, payload, payloadDigest: toB64U(sha256(payload)) }
    const validation = createControlValidationPort({
      access: f.access,
      identity: f.member.identity,
      options: f.fixture.environment.options,
      restoreCandidate: f.restoreCandidate,
    })
    const facade = await validation.restoreValidation(saved)
    expect(facade).not.toBeNull()
    expect(await facade?.verifyOwn(saved)).toBe(true)
    await f.reconstruct()
    const restores = vi.spyOn(GroupHandle.prototype, 'readCommitHeader')
    await expect(facade?.readCommitHeader(new Uint8Array([1]))).rejects.toMatchObject({
      name: 'DisplacedGroupHandleError',
    })
    await expect(facade?.verifyOwn(saved)).rejects.toMatchObject({
      name: 'DisplacedGroupHandleError',
    })
    expect(restores).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

async function terminalFixture(context: boolean, mode: 'real-mls' | 'double' = 'real-mls') {
  const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    ...(context ? { ownershipContext: createAsyncLocalOwnershipContext() } : {}),
  })
  const f = group.fixture()
  const mls = await createRegistryGroupMLS({
    registry: f.registry,
    key: group.key,
    recovery: f.environment,
    identity: f.identity,
    entrySlot: createLedgerEntrySlot(),
    target: { targetID: 'hub', topicID: 'terminal-control' },
  })
  const commit = await group.prepareCommit(0)
  const remove = async (port = mls) => {
    const batch = controlBatch(port)
    if (batch === undefined) throw new Error('Missing control batch')
    return batch.run({
      source: 'terminal-control',
      admission: testAdmission,
      prepare: async (scope) => {
        const epoch = await scope.readEpoch()
        const snapshot = scope.control()
        return scope.prepareCommit({
          admission: testAdmission,
          commit,
          context: {
            adoption: (staged) => ({
              mutationID: crypto.randomUUID(),
              changes: {
                commitOnce: null,
                deleteOperations: snapshot.operations.map((op) => op.id),
                cursor: { position: asLogPosition('01'), epoch: staged.epochAfter },
                putApplied: [
                  {
                    epoch,
                    digest: digestAppliedCommit(commit),
                    payloadDigest: 'removed',
                    sequenceID: asLogPosition('01'),
                    opID: null,
                    removed: staged.removed,
                  },
                ],
              },
            }),
          },
        })
      },
    })
  }
  return { group, f, mls, remove, commit }
}

test.each(
  (['real-mls', 'double'] as const).flatMap((mode) =>
    [false, true].map((context) => ({ mode, context })),
  ),
)(
  'terminal adoption persists frozen data without new crypto ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, f, mls, remove } = await terminalFixture(context, mode)
    try {
      const epoch = group.access().epoch()
      const entryDerivations = vi.spyOn(cryptoCommands, 'deriveEntryKey')
      await cryptoCommands
        .createGroupCrypto({ access: group.access() })
        .sealEntries(new Uint8Array([0]))
      expect(entryDerivations, 'calibrate private derivation with this adapter').toHaveBeenCalled()
      let submittedRestores: number | undefined
      const primitives = vi.spyOn(GroupHandle.prototype, 'exportSecret')
      f.onPhase('work', () => {
        submittedRestores = f.restores()
        primitives.mockClear()
        entryDerivations.mockClear()
      })
      expect((await remove()).value).toMatchObject({ applied: true, advanced: false })
      expect(submittedRestores).toBeDefined()
      expect(
        f.restores() - (submittedRestores ?? 0),
        'terminal submission can persist only frozen data',
      ).toBe(0)
      expect(
        primitives,
        'terminal submission cannot initiate a new source primitive',
      ).not.toHaveBeenCalled()
      expect(
        entryDerivations,
        'terminal submission cannot derive another entry key',
      ).not.toHaveBeenCalled()
      const state = await f.device.groups.loadState(group.key)
      expect(state).toMatchObject({ terminal: true, epoch })
      const control = await f.device.groups.ports(group.key).control.load()
      expect(control.applied).toMatchObject([{ epoch, removed: true }])
      const before = f.restores()
      primitives.mockClear()
      await expect(mls.readCommitHeader(new Uint8Array([1]))).rejects.toBeInstanceOf(
        PeerRemovedError,
      )
      await expect(
        group.access().createInvite({ recipientDID: randomIdentity().id, permission: 'member' }),
      ).rejects.toBeInstanceOf(PeerRemovedError)
      expect(f.restores() - before, 'postclosure private restore delta').toBe(0)
      expect(primitives, 'postclosure primitive delta').not.toHaveBeenCalled()
    } finally {
      await group.close()
    }
  },
)

test('framing removal refuses save under the original source binding', async () => {
  const { group, f, remove } = await terminalFixture(false)
  try {
    const access = group.access()
    const intent = { ...rotationIntent, deadline: Date.now() + 30_000 }
    const control = f.device.groups.ports(group.key).control
    await control.apply({ putOperations: [intent] }, 'enqueue')
    const builder = createControlBuildPort({
      access,
      control,
      resolveBuild: async () => ({ kind: 'rotation' }),
      now: Date.now,
      newID: () => crypto.randomUUID(),
    })
    const work = builder.prepareBuild(intent, async (built, entries) => {
      await remove()
      return frame(built.commit, entries.sealed)
    })
    await expect(work).rejects.toMatchObject({
      name: expect.stringMatching(/PeerRemovedError|DisplacedGroupHandleError/),
    })
    expect((await control.load()).commitOnce).toBeNull()
  } finally {
    await group.close()
  }
})

test('rollback build and adoption retry revalidate frozen data', async () => {
  const f = await authoringAccessFixture('registry')
  try {
    await f.control().apply({ putOperations: [rotationIntent] }, 'enqueue')
    let saves = 0
    f.fixture.onPhase('before-work', () => {
      saves++
      throw new ControlWriteNotCommittedError('Definite rollback')
    })
    const framing = vi.fn(async (built, entries) => frame(built.commit, entries.sealed))
    expect(await f.port().prepareBuild(rotationIntent, framing)).toMatchObject({ kind: 'saved' })
    expect(saves).toBe(1)
    expect(framing).toHaveBeenCalledTimes(1)
    const saved = (await f.control().load()).commitOnce
    expect(saved?.payload).toEqual(
      framing.mock.results[0]?.value === undefined
        ? undefined
        : (await framing.mock.results[0].value).payload,
    )
  } finally {
    await f.close()
  }
})

test('managed builders refuse raw group callbacks', async () => {
  const f = await authoringAccessFixture('registry')
  try {
    expect(() =>
      // @ts-expect-error Managed builders reject arbitrary raw callbacks.
      createControlBuildPort({
        access: f.access,
        control: f.control(),
        build: f.build,
        restoreCandidate: f.restoreCandidate,
        saveBuilt: createPersistenceBuildSaver({
          persistence: f.fixture.device.groups,
          key: f.key,
        }),
        now: () => 1,
        newID: () => crypto.randomUUID(),
      }),
    ).toThrow(TypeError)
  } finally {
    await f.close()
  }
})

test.each(['real-mls', 'double'] as const)(
  'public invite build uses the contained command in each adapter (%s)',
  async (mode) => {
    const groupID = crypto.randomUUID()
    const f = await createRegistryFixture({
      mode,
      groupID,
      setup: 'seeded',
      backgroundMaintenance: 'gated',
    })
    try {
      const raw = await f.registry.access(groupID)
      const access = raw
      const recipient = randomIdentity()
      const { invite } = await raw.createInvite({
        recipientDID: recipient.id,
        permission: 'member',
      })
      const bundle = await createKeyPackageBundle({ identity: recipient })
      const control = f.device.groups.ports(raw.key).control
      const op = { ...rotationIntent, id: 'public-invite', kind: 'invite' as const }
      await control.apply({ putOperations: [op] }, 'enqueue-public-invite')
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async () => ({ kind: 'invite', invite, keyPackage: bundle.publicPackage }),
        now: () => 1,
        newID: () => crypto.randomUUID(),
      })
      const result = await builder.prepareBuild(op, async (built, entries) => {
        expect(built).not.toHaveProperty('journal')
        expect(entries).toEqual({ sealed: expect.any(Uint8Array), epoch: 0 })
        return frame(built.commit, entries.sealed)
      })
      expect(result.kind, JSON.stringify(result)).toBe('saved')
      expect((await control.load()).commitOnce?.welcome?.recipients).toEqual([recipient.id])
    } finally {
      await f.close()
    }
  },
)

test.each(['real-mls', 'double'] as const)(
  'a build refusal retained from another operation cannot settle a later build (%s)',
  async (mode) => {
    const groupID = crypto.randomUUID()
    const host = createRetainingOwnershipContext()
    const f = await createRegistryFixture({
      mode,
      groupID,
      setup: 'seeded',
      backgroundMaintenance: 'gated',
      ownershipContext: host.port,
    })
    try {
      const access = await f.registry.access(groupID)
      const control = f.device.groups.ports(access.key).control
      const absent = { ...rotationIntent, id: 'absent-rotation' }
      const queued = { ...rotationIntent, id: 'queued-rotation' }
      let fail: unknown
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async (op) => {
          if (op.id === queued.id && fail !== undefined) throw fail
          return { kind: 'rotation' }
        },
        now: () => 1,
        newID: () => crypto.randomUUID(),
      })
      const framing = async (built: { commit: Uint8Array }, entries: { sealed: Uint8Array }) =>
        frame(built.commit, entries.sealed)
      host.forget()
      const refused = await builder.prepareBuild(absent, framing)
      expect(refused.kind).not.toBe('saved')
      const retained = host.retained('BuildRefused')
      await control.apply({ putOperations: [queued] }, 'enqueue-queued')
      const before = await control.load()
      const rows = await f.inspectRows()
      fail = retained
      await expect(builder.prepareBuild(queued, framing)).rejects.toBe(retained)
      expect(await control.load()).toEqual(before)
      expect(await f.inspectRows()).toEqual(rows)
      expect((await control.load()).commitOnce).toBeNull()
      expect(await builder.prepareBuild(absent, framing)).toEqual(refused)
      fail = undefined
      expect((await builder.prepareBuild(queued, framing)).kind).toBe('saved')
      expect((await control.load()).commitOnce?.opID).toBe(queued.id)
    } finally {
      await f.close()
    }
  },
)

test.each(['real-mls', 'double'] as const)(
  'adoption rollback retries with fresh owned preparation (%s)',
  async (mode) => {
    const groupID = crypto.randomUUID()
    const f = await createRegistryFixture({
      mode,
      groupID,
      setup: 'seeded',
      backgroundMaintenance: 'gated',
    })
    try {
      const raw = await f.registry.access(groupID)
      const access = raw
      const { expected, write } = await f.acceptedOrdinary(raw)
      const journal = write.expected?.journal
      const occurrence = write.expected?.occurrence
      if (journal === undefined || occurrence === undefined)
        throw new Error('Missing accepted build')
      const { createControlAdoptionPort } = await import('../src/control-adoption.js')
      const port = createControlAdoptionPort({
        access,
        control: f.device.groups.ports(raw.key).control,
        restoreCandidate: async () => {
          throw new Error('Managed adoption must use its private restorer')
        },
      })
      const before = await f.device.groups.loadState(raw.key)
      const fault = new ControlWriteNotCommittedError('Definite adoption rollback')
      f.onPhase('before-work', () => {
        throw fault
      })
      await expect(port.adopt(journal, { ...expected, occurrence }, write)).rejects.toBe(fault)
      expect(await f.device.groups.loadState(raw.key)).toEqual(before)
      expect(await port.adopt(journal, { ...expected, occurrence }, write)).toBe('installed')
      expect(await f.device.groups.loadState(raw.key)).toMatchObject({ epoch: 1 })
      expect((await f.device.groups.ports(raw.key).control.load()).commitOnce).toBeNull()
      const after = await f.inspectRows()
      const current = await access.read().then((snapshot) => snapshot.source)
      expect(await port.adopt(journal, { ...current, occurrence }, write)).toBe('noop')
      expect(await f.inspectRows()).toEqual(after)
    } finally {
      await f.close()
    }
  },
)

test('closing rollback requires fresh authority and refuses the old facade before crypto', async () => {
  const { group, f, mls, remove, commit } = await terminalFixture(false)
  try {
    expect(await mls.readCommitHeader(commit)).not.toBeNull()
    const fault = f.armNextWorkFault('pending')
    const removal = remove().catch((error: unknown) => error)
    await Promise.race([
      fault.rejected,
      removal.then((error) => {
        throw error ?? new Error('Missing pending removal')
      }),
    ])
    await fault.finish('rollback')
    expect(await removal).toBeInstanceOf(StorageOutcomeUnknownError)
    expect(await f.device.groups.loadState(group.key)).toMatchObject({ terminal: false })
    const restores = f.restores()
    await expect(mls.readCommitHeader(commit)).rejects.toMatchObject({
      name: expect.stringMatching(/PeerRemovedError|DisplacedGroupHandleError/),
    })
    await expect(mls.readEpoch()).rejects.toMatchObject({
      name: expect.stringMatching(/PeerRemovedError|DisplacedGroupHandleError/),
    })
    expect(f.restores() - restores, 'a superseded facade must not restore after rollback').toBe(0)
    const fresh = await createRegistryGroupMLS({
      registry: f.registry,
      key: group.key,
      recovery: f.environment,
      identity: f.identity,
      entrySlot: createLedgerEntrySlot(),
      target: { targetID: 'hub', topicID: 'fresh-terminal-control' },
    })
    expect(await fresh.readCommitHeader(commit)).not.toBeNull()
    expect((await remove(fresh)).value).toMatchObject({ applied: true, advanced: false })
    expect(await f.device.groups.loadState(group.key)).toMatchObject({ terminal: true })
  } finally {
    await group.close()
  }
})

test('rotation and revoke retain leases and independent obligations', async () => {
  const f = await authoringAccessFixture('registry', 'committer')
  const entered = deferred<void>()
  const release = deferred<void>()
  let work: Promise<unknown> | undefined
  let competitor: Promise<unknown> | undefined
  try {
    const owed = {
      opID: 'independent-welcome',
      welcome: new Uint8Array([9]),
      recipients: [randomIdentity().id],
    }
    const op = { ...rotationIntent, id: 'proof', kind: 'ledger' as const, revokes: true }
    await f.control().apply({ putOperations: [op], putWelcomes: [owed] }, 'enqueue-proof')
    const native = Mls.revokeWithProof
    vi.spyOn(Mls, 'revokeWithProof').mockImplementation(async (...args) => {
      entered.resolve()
      await release.promise
      return native(...args)
    })
    const builder = createControlBuildPort({
      access: f.access,
      control: f.control(),
      resolveBuild: async () => ({
        kind: 'revoke',
        input: { deny: [randomIdentity().id], log: { chain: [], events: [] } },
      }),
      now: () => 1,
      newID: () => crypto.randomUUID(),
    })
    work = builder.prepareBuild(op, async () => {
      throw new Error('Refused proof cannot frame')
    })
    expect(
      await Promise.race([
        entered.promise.then(() => true),
        work.then(
          () => false,
          () => false,
        ),
      ]),
      'revoke must consume its resolved public input',
    ).toBe(true)
    const entry = entryCapability(f.fixture.device.groups)
    if (entry === null) throw new Error('Missing entry')
    let admitted = false
    competitor = entry.read(f.key.groupID, async () => {
      admitted = true
    })
    await flushReady()
    expect(admitted, 'revoke retains G through its asynchronous proof').toBe(false)
    release.resolve()
    expect(await work).toMatchObject({ kind: 'rejected', operation: op })
    await competitor
    await f
      .control()
      .apply(
        { deleteOperations: [op.id], putOperations: [{ ...rotationIntent, seq: 2 }] },
        'enqueue-rotation',
      )
    expect(
      await f
        .port()
        .prepareBuild({ ...rotationIntent, seq: 2 }, async (built, entries) =>
          frame(built.commit, entries.sealed),
        ),
    ).toMatchObject({ kind: 'saved' })
    const built = (await f.control().load()).commitOnce
    expect(built).toMatchObject({ publishID: 'contained-control', enqueuedAt: 0, deadline: 30_000 })
    await f.reconstruct()
    expect((await f.control().load()).commitOnce).toEqual(built)
    await expect(f.control().apply({ commitOnce: null }, 'hub-claim')).rejects.toMatchObject({
      name: 'ControlStoreInvariantError',
    })
    const retained = await f.control().load()
    expect(retained.commitOnce).toEqual(built)
    expect(retained.welcomes).toContainEqual(owed)
  } finally {
    release.resolve()
    await Promise.allSettled([work, competitor])
    await f.close()
  }
})

test('managed build persists imported handshake normalisation before framing', async () => {
  const f = await authoringAccessFixture('registry')
  try {
    const stored = await f.stored()
    const handle = await f.restoreStored(stored.state)
    const own = handle.state.secretTree.leafNodes[handle.state.privatePath.leafIndex * 2]
    const generation = own?.handshake.generation ?? 0
    handle.state.handshakeReservation = { epoch: handle.epoch, generation, consumed: false }
    await f.rawSave(handle, stored.version)
    await f.control().apply({ putOperations: [rotationIntent] }, 'enqueue-normalise')
    expect(
      await f.port().prepareBuild(rotationIntent, async (built, entries) => {
        const saved = Mls.decodeClientState((await f.stored()).state)
        expect(saved?.handshakeReservation).toBeUndefined()
        expect(
          saved?.secretTree.leafNodes[handle.state.privatePath.leafIndex * 2]?.handshake.generation,
        ).toBeGreaterThan(generation)
        return frame(built.commit, entries.sealed)
      }),
    ).toMatchObject({ kind: 'saved' })
  } finally {
    await f.close()
  }
})

test.each(['control.load', 'control.readControl'])(
  'unregistered %s refuses before private work',
  async (command) => {
    const f = await authoringAccessFixture('registry')
    try {
      const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
      const source = registrySourceExecutor(f.fixture.registry)
      const binding = await source.control.admit(f.key, 'source')
      const before = f.fixture.restores()
      await expect(
        source.executor.execute({
          binding,
          command: command as 'source.inspect',
          input: undefined,
        }),
      ).rejects.toMatchObject({ name: 'GroupStateConflictError' })
      expect(f.fixture.restores() - before, 'unregistered roots cannot restore private state').toBe(
        0,
      )
    } finally {
      await f.close()
    }
  },
)

test('managed builds honour the configured seal runtime and fresh mutation ID', async () => {
  const f = await authoringAccessFixture('registry')
  try {
    const { createRuntime } = await import('@sozai/runtime')
    const runtime = createRuntime()
    let nonces = 0
    const configured = {
      ...runtime,
      getRandomValues: ((value) => {
        nonces++
        return runtime.getRandomValues(value)
      }) as typeof runtime.getRandomValues,
    }
    const entry = entryCapability(f.fixture.device.groups)
    if (entry === null) throw new Error('Missing entry')
    await f.control().apply({ putOperations: [rotationIntent] }, 'enqueue-configured')
    const builder = createControlBuildPort({
      access: f.access,
      control: f.control(),
      resolveBuild: async () => ({ kind: 'rotation' }),
      runtime: configured,
      now: () => 1,
      newID: () => {
        entry.assertRoot()
        return 'configured-save'
      },
    })
    expect(
      await builder.prepareBuild(rotationIntent, async (built, entries) =>
        frame(built.commit, entries.sealed),
      ),
    ).toMatchObject({ kind: 'saved' })
    expect(nonces, 'the owned entry seal must use the configured runtime').toBe(1)
    expect(await f.control().lastMutation()).toBe('configured-save')
  } finally {
    await f.close()
  }
})

test.each(
  [false, true].flatMap((context) =>
    ['suite', 'build', 'entry-seal'].map((phase) => ({ context, phase })),
  ),
)(
  'removal waits through owned control $phase work (context=$context)',
  async ({ context, phase }) => {
    const { group, f, remove } = await terminalFixture(context)
    const entered = deferred<void>()
    const release = deferred<void>()
    let work: Promise<unknown> | undefined
    let removal: Promise<unknown> | undefined
    try {
      const { controlCommands } = await import('../src/registry/source-control-commands.js')
      const { registryFixtureObserveRestoredControl } = await import('./fixtures/registry.js')
      let armed = true
      const pause = async () => {
        if (armed) {
          armed = false
          entered.resolve()
          await release.promise
        }
      }
      if (phase === 'build') {
        const native = Mls.commitKeyRotation
        vi.spyOn(Mls, 'commitKeyRotation').mockImplementation(async (...args) => {
          await pause()
          return native(...args)
        })
      } else
        registryFixtureObserveRestoredControl(f, (handle) => {
          if (phase === 'entry-seal') {
            const native = handle.exportSecret.bind(handle)
            handle.exportSecret = async (...args) => {
              await pause()
              return native(...args)
            }
          } else {
            const suite = handle.context.cipherSuite
            handle.context.cipherSuite = {
              ...suite,
              kdf: {
                ...suite.kdf,
                expand: async (...args) => {
                  await pause()
                  return suite.kdf.expand(...args)
                },
              },
            }
          }
        })
      const control = f.device.groups.ports(group.key).control
      const op = { ...rotationIntent, deadline: Date.now() + 30_000 }
      await control.apply({ putOperations: [op] }, 'enqueue-owned-build')
      const commands = controlCommands(group.access())
      if (commands === undefined) throw new Error('Missing commands')
      work = commands.execute(
        'control.build',
        { op, input: { kind: 'rotation' } },
        { now: Date.now() },
      )
      expect(
        await Promise.race([
          entered.promise.then(() => true),
          work.then(
            () => false,
            () => false,
          ),
        ]),
      ).toBe(true)
      const before = f.restores()
      let removed = false
      removal = remove().then((result) => {
        removed = true
        return result
      })
      await flushReady()
      expect(removed, 'terminal adoption must wait for the complete private command').toBe(false)
      expect(f.restores() - before, 'removal cannot privately restore while control owns G').toBe(0)
      release.resolve()
      const [built] = await Promise.all([work, removal])
      assertPublicData(built)
      expect(await f.device.groups.loadState(group.key)).toMatchObject({ terminal: true })
    } finally {
      release.resolve()
      await Promise.allSettled([work, removal])
      await group.close()
    }
  },
)

test.each(['queued', 'private-await'] as const)(
  'control commands honour cancellation at %s',
  async (phase) => {
    const f = await authoringAccessFixture('registry')
    const release = deferred<void>()
    const entered = deferred<void>()
    let work: Promise<unknown> | undefined
    try {
      const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
      const source = registrySourceExecutor(f.fixture.registry)
      const binding = await source.control.admit(f.key, 'source')
      const op = { ...rotationIntent, deadline: Date.now() + 30_000 }
      await f.control().apply({ putOperations: [op] }, 'enqueue-cancelled')
      const controller = new AbortController()
      const reason = new Error('Cancelled control command')
      if (phase === 'queued') controller.abort(reason)
      else {
        const native = Mls.commitKeyRotation
        vi.spyOn(Mls, 'commitKeyRotation').mockImplementation(async (...args) => {
          entered.resolve()
          await release.promise
          return native(...args)
        })
      }
      const before = f.fixture.restores()
      work = source.executor.execute({
        binding,
        command: 'control.build',
        input: { op, input: { kind: 'rotation' } },
        signal: controller.signal,
      })
      if (phase === 'private-await') {
        await entered.promise
        controller.abort(reason)
        release.resolve()
      }
      await expect(work).rejects.toBe(reason)
      if (phase === 'queued') expect(f.fixture.restores() - before).toBe(0)
      expect((await f.control().load()).commitOnce).toBeNull()
    } finally {
      release.resolve()
      await Promise.allSettled([work])
      await f.close()
    }
  },
)

test.each(
  (['real-mls', 'double'] as const).flatMap((mode) =>
    [false, true].map((context) => ({ mode, context })),
  ),
)(
  'unwarmed source port cannot follow closing rollback ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, f, mls, remove, commit } = await terminalFixture(context, mode)
    try {
      // remove opens its batch; the other port has never requested a source adapter.
      const closer = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'hub', topicID: 'closing-port' },
      })
      const fault = f.armNextWorkFault('pending')
      const removal = remove(closer).catch((error: unknown) => error)
      await Promise.race([
        fault.rejected,
        removal.then((error) => {
          throw error ?? new Error('Missing pending removal')
        }),
      ])
      await fault.finish('rollback')
      expect(await removal).toBeInstanceOf(StorageOutcomeUnknownError)
      const before = f.restores()
      const outcome = await mls.readCommitHeader(commit).then(
        () => 'revived',
        (error: Error) => error.name,
      )
      expect(outcome, 'an unwarmed port must retain its construction generation').toMatch(
        /PeerRemovedError|DisplacedGroupHandleError/,
      )
      await expect(mls.readEpoch()).rejects.toMatchObject({
        name: expect.stringMatching(/PeerRemovedError|DisplacedGroupHandleError/),
      })
      expect(f.restores() - before, 'stale lazy admission must precede private restoration').toBe(0)
      const fresh = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'hub', topicID: 'fresh-port' },
      })
      expect(await fresh.readCommitHeader(commit)).not.toBeNull()
      expect((await remove(fresh)).value).toMatchObject({ applied: true })
    } finally {
      await group.close()
    }
  },
)

test.each(
  (['real-mls', 'double'] as const).flatMap((mode) =>
    [false, true].flatMap((context) =>
      ['ordinary', 'batched'].map((path) => ({ mode, context, path })),
    ),
  ),
)(
  '$path named-entry commit uses one source owner ($mode, context=$context)',
  async ({ mode, context, path }) => {
    const label = 'private-delivered-entry-label'
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      entryLabel: label,
      ownershipContext: context ? createAsyncLocalOwnershipContext() : undefined,
    })
    const release = deferred<void>()
    const entered = deferred<void>()
    let work: Promise<unknown> | undefined
    let competitor: Promise<unknown> | undefined
    try {
      const f = group.fixture()
      const author = group.group.committer
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local')
      const token = await Mls.signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'owned delivery',
        },
      })
      const authored =
        mode === 'real-mls'
          ? await Mls.commitLedgerEntries({ group: author.handle, tokens: [token] })
          : undefined
      const commit = authored?.commitMessage ?? memoryModel(author.handle).buildCommit([token])
      const sender = cryptoCommands.createGroupCrypto({
        access: testHandleAccess({ handle: () => author.handle, adopt: async () => {} }),
        entryLabel: label,
      })
      cryptoCommands.createGroupCrypto({ access: group.access(), entryLabel: label })
      const { sealed } = await sender.sealEntries(encodeLedgerEntries([token]))
      let removalCommit: Uint8Array
      if (authored !== undefined) {
        removalCommit = (
          await Mls.removeMember({
            group: authored.newGroup,
            leafIndex: local.handle.state.privatePath.leafIndex,
          })
        ).commitMessage
      } else {
        const model = memoryModel(author.handle)
        await model.adopt(commit)
        removalCommit = model.buildCommit([], { removes: [local.identity.id] })
      }

      const mls = await createRegistryGroupMLS({
        entryLabel: label,
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'owned-commits' },
      })
      await mls.readCommitHeader(commit)
      const executor = registrySourceExecutor(f.registry).executor
      const execute = vi.spyOn(executor, 'execute')
      const capability = entryCapability(f.device.groups)
      if (capability === null) throw new Error('Missing capability')
      const run = vi.spyOn(capability, 'run')
      const read = vi.spyOn(capability, 'read')
      let derives = 0
      registryFixtureObserveRestoredControl(f, (handle) => {
        const native = handle.exportSecret.bind(handle)
        handle.exportSecret = async (...args) => {
          if (args[0].label === label) {
            expect(
              () => capability.assertRoot(),
              'private entry callbacks must refuse executor roots',
            ).toThrow()
            derives++
            entered.resolve()
            await release.promise
          }
          return native(...args)
        }
      })
      const input = {
        sealedEntries: sealed,
        adoption: (staged: { epochAfter: number }) => ({
          mutationID: crypto.randomUUID(),
          changes: { cursor: { position: asLogPosition('01'), epoch: staged.epochAfter } },
        }),
      }
      let retained: ReadyControlScope | undefined
      work =
        path === 'ordinary'
          ? mls.processCommit({ admission: testAdmission, commit, context: input })
          : controlBatch(mls)?.run({
              source: 'owned-delivery',
              prepare: async (scope) => {
                retained = scope
                await scope.exportSecret({ label: 'batch-topic' })
                return scope.prepareCommit({ admission: testAdmission, commit, context: input })
              },
            })
      const milestone = await Promise.race([
        entered.promise.then(() => 'derive'),
        work?.then(
          () => 'settled',
          () => 'rejected',
        ),
      ])
      expect(execute.mock.calls.length, 'only ordinary admission executes a command').toBe(
        path === 'ordinary' ? 1 : 0,
      )
      expect(run.mock.calls.length, 'the complete application uses one G owner').toBe(1)
      expect(read.mock.calls.length, 'the private body cannot acquire another G read owner').toBe(0)
      expect(milestone, 'valid delivered bodies must reach the private entry derivation').toBe(
        'derive',
      )
      let admitted = false
      const restores = f.restores()
      competitor = mls
        .processCommit({
          admission: testAdmission,
          commit: removalCommit,
          context: {
            adoption: (staged) => ({
              mutationID: crypto.randomUUID(),
              changes: {
                commitOnce: null,
                cursor: { position: asLogPosition('02'), epoch: staged.epochAfter },
                putApplied: [
                  {
                    epoch: staged.epochAfter,
                    digest: digestAppliedCommit(removalCommit),
                    payloadDigest: 'removal',
                    sequenceID: asLogPosition('02'),
                    opID: null,
                    removed: staged.removed,
                  },
                ],
              },
            }),
          },
        })
        .then((result) => {
          admitted = true
          expect(result).toMatchObject({ applied: true, advanced: false })
        })
      await flushReady()
      expect(admitted, 'removal cannot enter during the private derivation').toBe(false)
      expect(f.restores() - restores, 'removal cannot restore while the commit owns G').toBe(0)
      commit.fill(0)
      sealed.fill(0)
      release.resolve()
      const result = await work
      expect(path === 'ordinary' ? result : (result as { value: unknown }).value).toMatchObject({
        applied: true,
        advanced: true,
      })
      await competitor
      expect(derives).toBe(1)
      expect(await f.device.groups.loadState(group.key)).toMatchObject({
        ledger: expect.arrayContaining([token]),
        terminal: true,
      })
      expect((await f.device.groups.ports(group.key).control.load()).cursor?.position).toBe('02')
      if (path === 'batched') {
        const before = derives
        if (retained === undefined) throw new Error('Missing retained scope')
        await expect(retained.exportSecret({ label })).rejects.toThrow('scope has ended')
        await expect(
          retained.prepareCommit({
            admission: testAdmission,
            commit: new Uint8Array(),
            context: {},
          }),
        ).rejects.toThrow('scope has ended')
        expect(derives).toBe(before)
      }
    } finally {
      release.resolve()
      await Promise.allSettled([work, competitor])
      await group.close()
    }
  },
)

test.each(
  (['real-mls', 'double'] as const).flatMap((mode) =>
    [false, true].flatMap((context) =>
      [false, true].map((buffered) => ({ mode, context, buffered })),
    ),
  ),
)(
  'peer applies delivered entries through its selected owner ($mode, context=$context, buffered=$buffered)',
  async ({ mode, context, buffered }) => {
    const label = 'peer-delivered-entry-label'
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      entryLabel: label,
      ownershipContext: context ? createAsyncLocalOwnershipContext() : undefined,
    })
    let peer: ReturnType<typeof createGroupPeerWithControlWalk>['peer'] | undefined
    try {
      const f = group.fixture()
      const author = group.group.committer
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local')
      const removed = group.group.members[1]
      if (removed === undefined) throw new Error('Missing removal target')
      const token = await Mls.signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: author.identity.id,
          value: 'peer delivery',
        },
      })
      const commit =
        mode === 'double'
          ? memoryModel(author.handle).buildCommit([token], { removes: [removed.identity.id] })
          : (
              await Mls.removeMember({
                group: author.handle,
                leafIndex: removed.handle.state.privatePath.leafIndex,
                ledgerEntries: [token],
              })
            ).commitMessage
      const cryptoPort = cryptoCommands.createGroupCrypto({
        access: group.access(),
        entryLabel: label,
      })
      const { sealed } = await cryptoCommands
        .createGroupCrypto({
          access: testHandleAccess({ handle: () => author.handle, adopt: async () => {} }),
          entryLabel: label,
        })
        .sealEntries(encodeLedgerEntries([token]))
      const mls = await createRegistryGroupMLS({
        entryLabel: label,
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: local.slot,
        target: { targetID: 'hub', topicID: 'peer-commits' },
      })
      const { FakeHub } = (await import(
        new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
      )) as { FakeHub: new () => LogHub }
      const hub = new FakeHub()
      const ports = f.device.groups.ports(group.key)
      const port = buffered ? mls : bindDurableClock(Reflect.get(mls, durableClockOf), { ...mls })
      const created = createGroupPeerWithControlWalk({
        sourceWire: await f.registry.sourceWire(group.key),
        hub,
        crypto: cryptoPort,
        mls: port,
        localDID: f.identity.id,
        completion: createHandlerCompletion({ persistence: f.device.groups, key: group.key }),
        openedDeliveryContext,
        protocols: {},
        handlers: {},
        control: ports.control,
        anchorStore: ports.anchor,
        appCursorStore: ports.cursor,
        appOutbox: ports.outbox,
        appPublication: createRegistryAppPublication(group.access()),
        appOutboxLimit: 4,
        validation: createControlValidationPort({
          access: group.access(),
          identity: f.identity,
          options: f.environment.options,
          restoreCandidate: async () => {
            throw new Error('No own candidate')
          },
        }),
        readEvidence: () => f.device.groups.readEvidence(group.key),
        prepareBuild: bindDurableClock(Reflect.get(group.access(), durableClockOf), async () => {
          throw new Error('No own build')
        }),
        adopt: bindDurableClock(Reflect.get(group.access(), durableClockOf), async () => {
          throw new Error('No own adoption')
        }),
        deliverWelcome: async () => {},
      })
      peer = created.peer
      await peer.replay()
      const execute = vi.spyOn(registrySourceExecutor(f.registry).executor, 'execute')
      const process = vi.spyOn(port, 'processCommit')
      const rootOpen = vi.spyOn(cryptoPort, 'openEntries')
      await hub.publish({
        senderDID: author.identity.id,
        topicID: (await import('@kumiai/rpc')).commitTopic(await mls.exportRecoverySecret()),
        retain: 'log',
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
        }),
      })
      await peer.replay()
      expect(await f.device.groups.loadState(group.key)).toMatchObject({
        ledger: expect.arrayContaining([token]),
      })
      expect((await ports.control.load()).cursor).toMatchObject({ position: expect.any(String) })
      const roster = (await mls.rosterEntries()).map((member) => member.did)
      expect(roster).toContain(local.identity.id)
      expect(roster).not.toContain(removed.identity.id)
      expect(
        execute.mock.calls.filter(([request]) => request.command === 'control.processCommit'),
      ).toHaveLength(buffered ? 0 : 1)
      expect(process).toHaveBeenCalledTimes(buffered ? 0 : 1)
      expect(
        rootOpen,
        'the peer cannot reopen executor roots from commit application',
      ).not.toHaveBeenCalled()
    } finally {
      await peer?.dispose()
      await peer?.drained()
      await group.close()
    }
  },
)
