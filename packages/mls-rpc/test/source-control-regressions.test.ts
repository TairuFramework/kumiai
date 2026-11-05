import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import {
  asLogPosition,
  closeControlBuild,
  controlBatch,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  FrameTooLargeError,
  HANDSHAKE_KIND,
  OperationRejectedError,
} from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { type OperationDeps, stepOperation } from '../../rpc/lib/control/operations.js'
import { createControlBuildPort } from '../src/control-build.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto, deriveEntryKey, sealEntries } from '../src/crypto.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { createRegistryHandleAccess } from '../src/registry-handle-access.js'
import { rotationIntent } from './fixtures/authoring-access.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { memoryModel } from './fixtures/sealed-memory-mls.js'

const modes = (['real-mls', 'double'] as const).flatMap((mode) =>
  [false, true].map((context) => ({ mode, context })),
)
const entryLabel = 'validation-frame-local-entries'
const restoreCandidate = async (): Promise<never> => {
  throw new Error('Managed validation must use its owned restorer')
}
function frame(commit: Uint8Array, sealed: Uint8Array) {
  return {
    payload: encodeHandshakeFrame(HANDSHAKE_KIND.commit, encodeCommitFrame(commit, sealed)),
    publishID: 'source-control-regression',
    expectedHead: null,
  }
}

async function fixture(mode: 'real-mls' | 'double', context: boolean) {
  const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    ...(context ? { ownershipContext: createAsyncLocalOwnershipContext() } : {}),
  })
  const f = group.fixture()
  const access = createRegistryHandleAccess({ access: group.access() })
  const control = f.device.groups.ports(group.key).control
  createGroupCrypto({ access: group.access(), entryLabel })
  const mls = await createRegistryGroupMLS({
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
      const token = await signLedgerEntry(foreign.identity, {
        type: 'note',
        groupID: group.key.groupID,
        subject: foreign.identity.id,
        value: 'delivered',
      })
      const commit =
        mode === 'real-mls'
          ? (await commitLedgerEntries(foreign.handle, [token])).commitMessage
          : memoryModel(foreign.handle).buildCommit([token])
      const key = await deriveEntryKey(foreign.handle, entryLabel)
      const sealed = sealEntries(key, encodeLedgerEntries([token]))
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
        expect(result?.kind, 'a host resolver must never validate a withheld blob').not.toBe(
          'valid',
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
  const validations = new Set<Map<unknown, unknown>>()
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
      else if ('binding' in value) validations.add(this)
    }
    return set.call(this, key, value)
  })
  return { builds, validations, close: () => spy.mockRestore() }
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
  'validation retains no journal and expires with the live build ($mode, context=$context)',
  async ({ mode, context }) => {
    const { group, f, access, control, build } = await fixture(mode, context)
    const caches = privateCaches()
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
      expect(
        [...caches.validations].flatMap((cache) => [...cache.values()]),
        'validation registrations must never retain private journal bytes',
      ).toEqual([])
      await control.apply(
        closeControlBuild(await control.load(), { kind: 'abandon' }, 1, 'abandoned-build'),
        crypto.randomUUID(),
      )
      await group.access().readControl(async () => {})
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
      caches.close()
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
