import { commitLedgerEntries, decodeClientState, restoreGroup, signLedgerEntry } from '@kumiai/mls'
import {
  asLogPosition,
  type ControlValidation,
  closeControlBuild,
  controlBatch,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  FrameTooLargeError,
  HANDSHAKE_KIND,
  OperationRejectedError,
  type ReadyControlScope,
} from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { type OperationDeps, stepOperation } from '../../rpc/lib/control/operations.js'
import { prepareControlOccurrence } from '../../rpc/lib/control-prepare.js'
import { autoRotationRequest } from '../src/auto-rotation.js'
import { createControlBuildPort } from '../src/control-build.js'
import { decodeControlJournal } from '../src/control-journal.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto, deriveEntryKey, sealEntries } from '../src/crypto.js'
import { entryCapability } from '../src/entry-capability.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import {
  type RegistryControlBatchEntry,
  registryControlBatch,
} from '../src/registry/control-batch.js'
import { controlCommands } from '../src/registry/source-control-commands.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { deferred } from '../src/runtime.js'
import { rotationIntent } from './fixtures/authoring-access.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import type { registryFixtureRestore } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { memoryModel, restoreMemoryControlHandle } from './fixtures/sealed-memory-mls.js'
import { flushReady } from './fixtures/source-executor.js'
import { closurePrivateReferences } from './fixtures/validation-retention.js'

const modes = (['real-mls', 'double'] as const).flatMap((mode) =>
  [false, true].map((context) => ({ mode, context })),
)
const entryLabel = 'validation-frame-local-entries'
const restoreCandidate = async (): Promise<never> => {
  throw new Error('Managed validation must use its owned restorer')
}
function frame(commit: Uint8Array, sealed: Uint8Array) {
  return {
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
    }),
    publishID: 'source-control-regression',
    expectedHead: null,
  }
}

async function fixture(
  mode: 'real-mls' | 'double',
  context: boolean,
  configureBatch?: (batch: RegistryControlBatchEntry) => void,
) {
  const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    entryLabel,
    ...(context ? { ownershipContext: createAsyncLocalOwnershipContext() } : {}),
  })
  const f = group.fixture()
  const access = group.access()
  const control = f.device.groups.ports(group.key).control
  createGroupCrypto({ access: group.access(), entryLabel })
  const privateBatch = registryControlBatch(access)
  if (privateBatch === undefined) throw new Error('Missing private batch')
  configureBatch?.(privateBatch)
  const mls = await createRegistryGroupMLS({
    entryLabel,
    registry: f.registry,
    key: group.key,
    recovery: f.environment,
    identity: f.identity,
    entrySlot: createLedgerEntrySlot(),
    target: { targetID: 'hub', topicID: 'source-control-regression' },
  })
  const builder = createControlBuildPort({
    access,
    control,
    resolveBuild: async () => ({ kind: 'rotation' }),
    entryLabel,
    now: () => 1,
    newID: () => crypto.randomUUID(),
  })
  const build = async () => {
    await control.apply({ putOperations: [rotationIntent] }, crypto.randomUUID())
    expect(
      await builder.prepareBuild(rotationIntent, async (built, entries) =>
        frame(built.commit, entries.sealed),
      ),
    ).toMatchObject({ kind: 'saved' })
    const built = (await control.load()).commitOnce
    if (built === null) throw new Error('Missing live build')
    return built
  }
  return { group, f, access, control, mls, builder, build }
}

function providerRestore(f: Awaited<ReturnType<typeof fixture>>['f'], mode: 'real-mls' | 'double') {
  return async (record: Parameters<ReturnType<typeof registryFixtureRestore>>[0]) => {
    const state = decodeClientState(record.state)
    if (state === undefined) throw new Error('Invalid fixture state')
    return (mode === 'double' ? restoreMemoryControlHandle : restoreGroup)({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options: f.environment.options,
    })
  }
}

test.each(modes)(
  'replayed read-only control results propagate as foreign errors ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, f, mls } = await fixture(mode, context)
    const capability = entryCapability(f.device.groups)
    if (capability === null) throw new Error('Missing entry capability')
    const run = capability.run
    try {
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      let foreign: unknown
      capability.run = (...args) =>
        run(...args).catch((error: unknown) => {
          foreign = error
          throw error
        })
      const first = await batch.run({ source: 'read-result-source', prepare: async () => 'first' })
      expect(first.value).toBe('first')
      expect(foreign).toBeInstanceOf(Error)
      expect(foreign).toMatchObject({ message: 'Read-only control result' })
      capability.run = run
      const before = await f.inspectRows()
      await expect(
        batch.run({
          source: 'read-result-replay',
          prepare: async () => {
            throw foreign
          },
        }),
      ).rejects.toBe(foreign)
      expect(await f.inspectRows()).toEqual(before)
    } finally {
      capability.run = run
      await group.close()
    }
  },
)

test.each(
  modes.flatMap((item) =>
    [false, true].flatMap((batch) =>
      [false, true].map((withheld) => ({ ...item, batch, withheld })),
    ),
  ),
)(
  'validation uses only delivered entry bodies ($mode, context=$context, batch=$batch, withheld=$withheld)',
  async ({ mode, context, batch, withheld }) => {
    const { group, f, access, mls, build } = await fixture(mode, context)
    try {
      const built = await build()
      const foreign = group.group.committer
      const token = await signLedgerEntry({
        identity: foreign.identity,
        entry: {
          type: 'note',
          groupID: group.key.groupID,
          subject: foreign.identity.id,
          value: 'delivered',
        },
      })
      const commit =
        mode === 'real-mls'
          ? (await commitLedgerEntries({ group: foreign.handle, tokens: [token] })).commitMessage
          : memoryModel(foreign.handle).buildCommit([token])
      const key = await deriveEntryKey({ handle: foreign.handle, label: entryLabel })
      const sealed = sealEntries({ key, entries: encodeLedgerEntries([token]) })
      key.fill(0)
      // A tempting host resolver must never compensate for a withheld delivered blob.
      group.group.members[0]?.slot.install(async () => (withheld ? [token] : []))
      const delivered = {
        payload: frame(commit, withheld ? new Uint8Array() : sealed).payload,
        position: asLogPosition('01'),
        senderDID: foreign.identity.id,
      }
      const validate = async (port: ReturnType<typeof createControlValidationPort>) => {
        const validation = await port.restoreValidation(built)
        if (validation === null) throw new Error('Missing validation facade')
        const header = await validation.readCommitHeader(commit)
        return validation.validateFrame(delivered, built, header)
      }
      const result = batch
        ? (
            await controlBatch(mls)?.run({
              source: 'frame-local-validation',
              prepare: async (scope) => validate(scope.validation),
            })
          )?.value
        : await validate(
            createControlValidationPort({
              access,
              identity: f.identity,
              options: f.environment.options,
              entryLabel,
              restoreCandidate,
            }),
          )
      expect(result, 'both validation routes must return a classification').toBeDefined()
      if (withheld)
        expect(['invalid', 'unavailable'], 'a withheld blob must be explicitly refused').toContain(
          result?.kind,
        )
      else expect(result?.kind, 'validation must use the delivered blob').toBe('valid')
    } finally {
      await group.close()
    }
  },
)

const refusals = [
  { name: 'FrameTooLargeError', make: () => new FrameTooLargeError({ rawBytes: 1_000_000 }) },
  { name: 'OperationRejectedError', make: () => new OperationRejectedError('operation refused') },
  {
    name: 'CommitRejectedError',
    make: () => Object.assign(new Error('commit refused'), { name: 'CommitRejectedError' }),
  },
]
test.each(
  modes.flatMap((item) =>
    ['resolve', 'frame'].flatMap((where) =>
      refusals.map((fault) => ({ ...item, where, ...fault })),
    ),
  ),
)(
  'deterministic refusal settles the intent ($mode, context=$context, $where, $name)',
  async ({ mode, context, where, make }) => {
    const { group, access, control } = await fixture(mode, context)
    try {
      const fault = make()
      await control.apply({ putOperations: [rotationIntent] }, crypto.randomUUID())
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async () => {
          if (where === 'resolve') throw fault
          return { kind: 'rotation' }
        },
        now: () => 1,
        newID: () => crypto.randomUUID(),
      })
      const framed = async (): Promise<never> => {
        throw fault
      }
      const result = await builder.prepareBuild(rotationIntent, framed).catch((error) => error)
      expect(
        result,
        'deterministic resolution/framing refusal must become a rejected result',
      ).toMatchObject({ kind: 'rejected', reason: fault.message })
      const unreachable = async (): Promise<never> => {
        throw new Error('Unexpected operation path')
      }
      const deps: OperationDeps = {
        control,
        prepareBuild: builder.prepareBuild,
        frame: framed,
        haltFork: unreachable,
        safetyHold: () => null,
        adopt: unreachable,
        readEvidence: unreachable,
        readHead: unreachable,
        publish: unreachable,
        pullToHead: async () => {},
        now: () => 1,
        newID: () => crypto.randomUUID(),
        emit: vi.fn(),
      }
      expect(await stepOperation(deps, rotationIntent)).toBeNull()
      expect((await control.load()).operations, 'rejection must remove the unbuilt intent').toEqual(
        [],
      )
      expect((await control.load()).outcomes).toMatchObject([
        { opID: rotationIntent.id, kind: 'rejected', reason: fault.message },
      ])
    } finally {
      await group.close()
    }
  },
)

test.each(modes.flatMap((item) => ['resolve', 'frame'].map((where) => ({ ...item, where }))))(
  'unrelated callback failures keep their identity ($mode, context=$context, $where)',
  async ({ mode, context, where }) => {
    const { group, access, control } = await fixture(mode, context)
    try {
      await control.apply({ putOperations: [rotationIntent] }, crypto.randomUUID())
      const fault = new Error('local provider failed')
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async () => {
          if (where === 'resolve') throw fault
          return { kind: 'rotation' }
        },
        now: () => 1,
        newID: () => crypto.randomUUID(),
      })
      await expect(
        builder.prepareBuild(rotationIntent, async () => {
          throw fault
        }),
      ).rejects.toBe(fault)
      expect((await control.load()).operations).toEqual([rotationIntent])
    } finally {
      await group.close()
    }
  },
)

test.each(modes)(
  'nonexistent removal target refuses before construction ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, access, control } = await fixture(mode, context)
    try {
      const op = { ...rotationIntent, id: 'nonexistent-remove', kind: 'remove' as const }
      await control.apply({ putOperations: [op] }, crypto.randomUUID())
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async () => ({ kind: 'remove', leafIndex: 99999 }),
        now: () => 1,
        newID: () => crypto.randomUUID(),
      })
      const framing = vi.fn(async (built, entries) => frame(built.commit, entries.sealed))
      const result = await builder.prepareBuild(op, framing).then(
        (value) => value.kind,
        () => 'refused',
      )
      expect(result, 'real MLS and doubles must refuse nonexistent removal targets').not.toBe(
        'saved',
      )
      expect(framing, 'invalid removals cannot reach framing').not.toHaveBeenCalled()
      expect((await control.load()).commitOnce).toBeNull()
    } finally {
      await group.close()
    }
  },
)

function privateCaches() {
  const builds = new Set<Map<unknown, unknown>>()
  const set = Map.prototype.set
  const spy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
    this: Map<unknown, unknown>,
    key,
    value,
  ) {
    if (
      value !== null &&
      typeof value === 'object' &&
      'built' in value &&
      value.built !== null &&
      typeof value.built === 'object' &&
      'journal' in value.built
    ) {
      if ('intent' in value) builds.add(this)
    }
    return set.call(this, key, value)
  })
  return { builds, close: () => spy.mockRestore() }
}

test.each(
  modes.flatMap((item) =>
    [
      'failure',
      'expiry',
      'deadline',
      'save-failure',
      'consumption',
      'invalidation',
      'intent-deleted',
      'dispose',
    ].map((boundary) => ({ ...item, boundary })),
  ),
)(
  'private preparation ends at its lifecycle boundary ($mode, context=$context, $boundary)',
  async ({ mode, context, boundary }) => {
    const { group, f, access, control } = await fixture(mode, context)
    const caches = privateCaches()
    let clock = 1
    const op =
      boundary === 'deadline' ? { ...rotationIntent, deadline: Date.now() + 1000 } : rotationIntent
    try {
      await control.apply({ putOperations: [op] }, crypto.randomUUID())
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async () => ({ kind: 'rotation' }),
        now: () => (boundary === 'deadline' ? Date.now() : clock),
        newID: () => crypto.randomUUID(),
      })
      const result = builder.prepareBuild(op, async (built, entries) => {
        expect(
          [...caches.builds].some((cache) => cache.size > 0),
          'calibrate live preparation retention',
        ).toBe(true)
        if (boundary === 'failure') throw new Error('framing failed')
        if (boundary === 'deadline')
          await vi.waitFor(
            () =>
              expect(
                [...caches.builds].map((cache) => cache.size),
                'expiry releases private bytes while framing remains suspended',
              ).toEqual([0]),
            { timeout: 2000 },
          )
        if (boundary === 'intent-deleted') {
          await control.apply({ deleteOperations: [op.id] }, crypto.randomUUID())
          expect(
            [...caches.builds].map((cache) => cache.size),
            'deleted intent releases private bytes before framing returns',
          ).toEqual([0])
        }
        if (boundary === 'dispose') {
          await group.close()
          expect(
            [...caches.builds].map((cache) => cache.size),
            'disposal releases all private preparations',
          ).toEqual([0])
        }
        if (boundary === 'expiry') clock = rotationIntent.deadline
        if (boundary === 'save-failure')
          f.onPhase('before-work', () => {
            throw new Error('save failed')
          })
        if (boundary === 'invalidation') {
          const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
          registrySourceExecutor(f.registry).control.invalidate(
            group.key,
            new Error('source invalidated'),
          )
          expect(
            [...caches.builds].map((cache) => cache.size),
            'invalidation releases private bytes before framing returns',
          ).toEqual([0])
        }
        return frame(built.commit, entries.sealed)
      })
      await result.catch((error) => {
        if (error instanceof Error && error.name === 'AssertionError') throw error
      })
      expect(
        [...caches.builds].map((cache) => cache.size),
        'private build journals must be released at every exit',
      ).toEqual([0])
    } finally {
      caches.close()
      await group.close()
    }
  },
)

test.each(modes)(
  'validation expires with the live build ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, f, access, control, build } = await fixture(mode, context)
    try {
      const built = await build()
      const port = createControlValidationPort({
        access,
        identity: f.identity,
        options: f.environment.options,
        restoreCandidate,
      })
      const validations = await Promise.all(
        Array.from({ length: 3 }, () => port.restoreValidation(built)),
      )
      for (const validation of validations) expect(await validation?.verifyOwn(built)).toBe(true)
      await control.apply(
        closeControlBuild(await control.load(), { kind: 'abandon' }, 1, 'abandoned-build'),
        crypto.randomUUID(),
      )
      await group.access().readControl()
      const before = f.restores()
      const outcome = await validations[0]?.readCommitHeader(new Uint8Array([1])).then(
        () => 'revived',
        (error: Error) => error.name,
      )
      expect(outcome, 'a consumed build must revoke its validation facade').toBe(
        'DisplacedGroupHandleError',
      )
      expect(
        f.restores() - before,
        'expired validation must refuse before restoring source state',
      ).toBe(0)
    } finally {
      await group.close()
    }
  },
)

test.each(modes)(
  'distant deadlines cannot expire a live preparation early ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, access, control } = await fixture(mode, context)
    const caches = privateCaches()
    try {
      const op = { ...rotationIntent, deadline: Date.now() + 3_000_000_000 }
      await control.apply({ putOperations: [op] }, crypto.randomUUID())
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async () => ({ kind: 'rotation' }),
        now: Date.now,
        newID: () => crypto.randomUUID(),
      })
      expect(
        await builder.prepareBuild(op, async (built, entries) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          expect(
            [...caches.builds].map((cache) => cache.size),
            'timer limits must never shorten the operation deadline',
          ).toEqual([1])
          return frame(built.commit, entries.sealed)
        }),
      ).toMatchObject({ kind: 'saved' })
    } finally {
      caches.close()
      await group.close()
    }
  },
)

test.each(modes)(
  'failed queued build cannot discard another preparation ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, f, access, control } = await fixture(mode, context)
    const entered = deferred<void>()
    const release = deferred<void>()
    const framing = deferred<void>()
    const save = deferred<void>()
    const restore = providerRestore(f, mode)
    let first: Promise<unknown> | undefined
    let second: Promise<unknown> | undefined
    const fault = new Error('second build restore failed')
    try {
      await control.apply({ putOperations: [rotationIntent] }, crypto.randomUUID())
      let candidateCalls = 0
      const epoch = group.access().epoch()
      f.overrideRestore(async (record) => {
        if (record.epoch === epoch + 1) {
          candidateCalls++
          if (candidateCalls > 1) throw fault
          entered.resolve()
          await release.promise
        }
        return restore(record)
      })
      // The override delegates to the original restorer after releasing the pause.
      const builder = createControlBuildPort({
        access,
        control,
        resolveBuild: async () => ({ kind: 'rotation' }),
        now: () => 1,
        newID: () => crypto.randomUUID(),
      })
      first = builder.prepareBuild(rotationIntent, async (built, entries) => {
        framing.resolve()
        await save.promise
        return frame(built.commit, entries.sealed)
      })
      await entered.promise
      const adapter = controlCommands(access)
      if (adapter === undefined) throw new Error('Missing control commands')
      second = adapter
        .execute(
          'control.build',
          {
            op: rotationIntent,
            input: { kind: 'rotation' },
          },
          { now: 1 },
        )
        .catch((error) => error)
      await flushReady()
      release.resolve()
      await framing.promise
      expect(await second, 'queued failure must preserve its exception').toBe(fault)
      f.overrideRestore(providerRestore(f, mode))
      save.resolve()
      expect(
        await first.catch((error) => error),
        'first save must retain its own journal',
      ).toMatchObject({ kind: 'saved' })
      expect((await control.load()).commitOnce?.opID).toBe(rotationIntent.id)
    } finally {
      release.resolve()
      save.resolve()
      await Promise.allSettled([first, second])
      f.overrideRestore(providerRestore(f, mode))
      await group.close()
    }
  },
)

test.each(modes)(
  'auto-rotation candidate provider failure keeps intent through stepOperation ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, f, control, builder, access } = await fixture(mode, context)
    try {
      const identity = (await access.read()).source.identity
      if (identity === null) throw new Error('Missing source identity')
      const op = { ...rotationIntent, ...autoRotationRequest(identity) }
      await control.apply({ putOperations: [op] }, crypto.randomUUID())
      const fault = new Error('candidate provider temporarily unavailable')
      const restore = providerRestore(f, mode)
      let candidateFailures = 0
      f.overrideRestore(async (record) => {
        if (record.epoch === identity.epoch + 1) {
          candidateFailures++
          throw fault
        }
        return restore(record)
      })
      const unreachable = async (): Promise<never> => {
        throw new Error('Unexpected operation path')
      }
      const result = await stepOperation(
        {
          control,
          prepareBuild: builder.prepareBuild,
          frame: async (built, entries) => frame(built.commit, entries.sealed),
          haltFork: unreachable,
          safetyHold: () => null,
          adopt: unreachable,
          readEvidence: unreachable,
          readHead: unreachable,
          publish: unreachable,
          pullToHead: async () => {},
          now: () => 1,
          newID: () => crypto.randomUUID(),
          emit: vi.fn(),
        },
        op,
      ).catch((error) => error)
      expect(candidateFailures, 'calibrate the private candidate restore fault').toBe(1)
      expect.soft(result, 'transient candidate failure must retain exception identity').toBe(fault)
      const snapshot = await control.load()
      expect.soft(snapshot.operations, 'local failure must retain the intent').toEqual([op])
      expect.soft(snapshot.outcomes, 'local failure must persist no rejection').toEqual([])
      expect(snapshot.commitOnce).toBeNull()
    } finally {
      f.overrideRestore(providerRestore(f, mode))
      await group.close()
    }
  },
)

test.each(modes.flatMap((mode) => [false, true].map((fail) => ({ ...mode, fail }))))(
  'ended batch scope releases all private state ($mode, context=$context, fail=$fail)',
  async ({ mode, context, fail }) => {
    const { group, mls, build, f } = await fixture(mode, context)
    try {
      const built = await build()
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      const fault = new Error('Preparation failed after retaining scope')
      let retained: { scope: ReadyControlScope; facade: ControlValidation } | undefined
      const result = await batch
        .run({
          source: 'scope-retention',
          prepare: async (scope) => {
            const facade = await scope.validation.restoreValidation(built)
            if (facade === null) throw new Error('Missing batch validation')
            expect(await facade.verifyOwn(built), 'calibrate live batch validation').toBe(true)
            // Keep the whole handed-out scope, including every nested object and method.
            retained = { scope, facade }
            expect(
              await closurePrivateReferences(retained, true),
              'calibrate whole-scope private reachability',
            ).toEqual(['built', 'journal', 'snapshot', 'snapshot.commitOnce.journal'])
            if (fail) throw fault
            return retained
          },
        })
        .catch((error: unknown) => error)
      if (fail) expect(result).toBe(fault)
      else expect(result).toMatchObject({ value: retained })
      if (retained === undefined) throw new Error('Missing retained scope')
      const { facade, scope } = retained
      expect(
        await closurePrivateReferences(retained),
        'ended scope and all handed-out methods must release private state',
      ).toEqual([])
      const before = f.restores()
      expect(() => scope.stageControl({}, 'ended-skip', { retryForbidden: false })).toThrow(
        'scope has ended',
      )
      await expect(
        scope.consumeOwnOccurrence(
          { position: asLogPosition('01'), payload: built.payload, senderDID: f.identity.id },
          1,
          'mutation',
          'outcome',
        ),
      ).rejects.toThrow('scope has ended')
      await expect(facade.readCommitHeader(new Uint8Array())).rejects.toThrow('scope has ended')
      await expect(facade.verifyOwn(built)).rejects.toThrow('scope has ended')
      await expect(
        facade.validateFrame(
          { payload: built.payload, position: asLogPosition('01'), senderDID: f.identity.id },
          built,
        ),
      ).rejects.toThrow('scope has ended')
      expect(f.restores() - before, 'ended facade must refuse before restore').toBe(0)
    } finally {
      await group.close()
    }
  },
)

// Inspect API-visible data, including non-enumerable Error.cause, without closure inspection.
function containsMarker(value: unknown, marker: Uint8Array, seen = new Set<unknown>()): boolean {
  if (value instanceof Uint8Array) {
    if (value.some((_, offset) => marker.every((byte, index) => value[offset + index] === byte)))
      return true
    try {
      return containsMarker(JSON.parse(new TextDecoder().decode(value)), marker, seen)
    } catch {
      return false
    }
  }
  if (seen.has(value) || value === null || typeof value !== 'object') return false
  seen.add(value)
  if (
    Array.isArray(value) &&
    value.some((_, offset) => marker.every((byte, index) => value[offset + index] === byte))
  )
    return true
  if (value instanceof Map)
    return [...value].some(
      ([key, child]) => containsMarker(key, marker, seen) || containsMarker(child, marker, seen),
    )
  return Reflect.ownKeys(value).some((key) => containsMarker(Reflect.get(value, key), marker, seen))
}

test.each(modes.flatMap((mode) => [false, true].map((write) => ({ ...mode, write }))))(
  'batch snapshots expose no private journal or candidate bytes ($mode, context=$context, write=$write)',
  async ({ mode, context, write }) => {
    const { group, mls, build, control } = await fixture(mode, context)
    try {
      const built = await build()
      const journal = decodeControlJournal(built.journal)
      const source = decodeClientState(journal.sourceState)
      if (source === undefined) throw new Error('Missing journal source')
      const markers = [source.signaturePrivateKey, journal.candidate]
      for (const marker of markers) {
        expect(marker.length, 'calibrate a nonempty private marker').toBeGreaterThan(16)
        expect(
          containsMarker(await control.load(), marker),
          'calibrate marker in private row',
        ).toBe(true)
      }
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      const result = await batch.run({
        source: 'public-snapshot',
        prepare: async (scope) => {
          const snapshot = scope.control()
          if (process.env.TYPE_TEST_ONLY === '1') {
            // @ts-expect-error Scope projections never expose a private journal.
            snapshot.commitOnce?.journal
          }
          if (write)
            scope.stageControl(
              { cursor: { position: null, epoch: await scope.readEpoch() } },
              crypto.randomUUID(),
            )
          return snapshot
        },
      })
      if (process.env.TYPE_TEST_ONLY === '1') {
        // @ts-expect-error Both batch result paths expose only public projections.
        result.control.commitOnce?.journal
      }
      for (const [name, snapshot] of Object.entries({
        scope: result.value,
        batch: result.control,
      })) {
        expect
          .soft(snapshot.commitOnce?.publishID, `${name} metadata remains available`)
          .toBe(built.publishID)
        expect
          .soft(Reflect.has(snapshot.commitOnce ?? {}, 'journal'), `${name} has no journal`)
          .toBe(false)
      }
      for (const [name, value] of Object.entries({
        scope: result.value,
        batch: result.control,
        cause: new Error('retained result', { cause: result }),
        settled: await Promise.resolve(result),
        rejected: await Promise.reject(new Error('retained rejection', { cause: result })).catch(
          (error: unknown) => error,
        ),
      })) {
        for (const marker of markers)
          expect
            .soft(containsMarker(value, marker), `${name} contains no private marker`)
            .toBe(false)
      }
    } finally {
      await group.close()
    }
  },
)

test.each(
  modes.flatMap((mode) =>
    (['operation', 'control', 'anchor'] as const).flatMap((pause) =>
      (['live', 'return', 'throw'] as const).map((exit) => ({ ...mode, pause, exit })),
    ),
  ),
)(
  'batch continuation rechecks release after $pause await ($mode, context=$context, exit=$exit)',
  async ({ mode, context, pause, exit }) => {
    const entered = deferred<void>()
    const release = deferred<void>()
    let armed = false
    let controlLoads = 0
    let anchorLoads = 0
    const { group, mls } = await fixture(mode, context, (batch) => {
      const run = batch.run.bind(batch)
      vi.spyOn(batch, 'run').mockImplementation((input) =>
        run({
          ...input,
          prepare: async (local) => {
            const read = local.access.read.bind(local.access)
            vi.spyOn(local.access, 'read').mockImplementation(async (fn) => {
              const result = await read(fn)
              if (armed && pause === 'operation') {
                entered.resolve()
                await release.promise
              }
              return result
            })
            const loadControl = local.control.load.bind(local.control)
            vi.spyOn(local.control, 'load').mockImplementation(async () => {
              if (armed) controlLoads++
              const result = await loadControl()
              if (armed) {
                if (pause === 'control') {
                  entered.resolve()
                  await release.promise
                }
              }
              return result
            })
            const loadAnchor = local.anchor.load.bind(local.anchor)
            vi.spyOn(local.anchor, 'load').mockImplementation(async () => {
              if (armed) anchorLoads++
              const result = await loadAnchor()
              if (armed) {
                if (pause === 'anchor') {
                  entered.resolve()
                  await release.promise
                }
              }
              return result
            })
            return input.prepare(local)
          },
        }),
      )
    })
    let pending: Promise<unknown> | undefined
    try {
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      const fault = new Error('exit with call in flight')
      const result = await batch
        .run({
          source: 'in-flight-continuation',
          prepare: async (scope) => {
            const epoch = await scope.readEpoch()
            armed = true
            pending = scope.readEpoch().catch((error: unknown) => error)
            await entered.promise
            if (exit === 'live') {
              release.resolve()
              expect(await pending, 'live suspended reader succeeds').toBe(epoch)
            }
            if (exit === 'throw') throw fault
            return epoch
          },
        })
        .catch((error: unknown) => error)
      if (exit === 'throw') expect(result).toBe(fault)
      const before = { controlLoads, anchorLoads }
      release.resolve()
      const resumed = await pending
      if (exit === 'live') {
        expect(controlLoads, 'live reader reloads control').toBe(1)
        expect(anchorLoads, 'live reader reloads anchor').toBe(1)
      } else {
        expect
          .soft({ controlLoads, anchorLoads }, 'released continuation initiates no further loads')
          .toEqual(before)
        expect(resumed, 'released continuation rejects').toMatchObject({
          message: 'Control prepare scope has ended',
        })
      }
    } finally {
      release.resolve()
      await pending
      await group.close()
    }
  },
)

test.each(modes)(
  'buffered own consumption and skip use the private row behind the public snapshot ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, mls, build, f, control } = await fixture(mode, context)
    try {
      const built = await build()
      const batch = controlBatch(mls)
      if (batch === undefined) throw new Error('Missing batch')
      const skipped = await batch.run({
        source: 'skip-private-build',
        prepare: async (scope) => {
          scope.stageControl(
            { cursor: { position: asLogPosition('00'), epoch: built.epoch } },
            crypto.randomUUID(),
            { retryForbidden: false },
          )
          return scope.control()
        },
      })
      expect(skipped.value.commitOnce).not.toHaveProperty('journal')
      expect(skipped.control.commitOnce).toMatchObject({ skipped: true, retryForbidden: false })
      expect((await control.load()).commitOnce?.journal).toEqual(built.journal)
      const result = await batch.run({
        source: 'consume-private-build',
        prepare: (scope) =>
          prepareControlOccurrence({
            scope,
            page: {
              topicID: 'commits',
              generation: 0,
              after: null,
              result: {
                messages: [
                  {
                    topicID: 'commits',
                    sequenceID: '01',
                    senderDID: f.identity.id,
                    payload: built.payload,
                  },
                ],
                head: '01',
                oldest: '01',
                gap: false,
              },
            },
            index: 0,
            localDID: f.identity.id,
            ownCommitDigest: mls.ownCommitDigest,
            adoption: () => {
              throw new Error('Own consumption uses the private adoption')
            },
            newID: () => crypto.randomUUID(),
          }),
      })
      expect(result.value).toMatchObject({ consumed: true, advanced: true })
      expect(result.control.commitOnce).toBeNull()
      expect(result.control.applied).toContainEqual(
        expect.objectContaining({ opID: built.opID, sequenceID: '01' }),
      )
      expect(result.control.outcomes).toContainEqual(
        expect.objectContaining({ opID: built.opID, kind: 'unknown' }),
      )
    } finally {
      await group.close()
    }
  },
)
