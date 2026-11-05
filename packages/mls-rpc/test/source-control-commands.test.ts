import { randomIdentity } from '@kokuin/token'
import * as Mls from '@kumiai/mls'
import { createKeyPackageBundle, GroupHandle } from '@kumiai/mls'
import {
  asLogPosition,
  ControlWriteNotCommittedError,
  controlBatch,
  digestAppliedCommit,
  encodeCommitFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  PeerRemovedError,
} from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import { createControlBuildPort, createPersistenceBuildSaver } from '../src/control-build.js'
import { createControlValidationPort } from '../src/control-validation.js'
import * as cryptoCommands from '../src/crypto.js'
import { entryCapability } from '../src/entry-capability.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { createRegistryHandleAccess } from '../src/registry-handle-access.js'
import { deferred } from '../src/runtime.js'
import { authoringAccessFixture, rotationIntent } from './fixtures/authoring-access.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createRegistryFixture } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { flushReady } from './fixtures/source-executor.js'

afterEach(() => vi.restoreAllMocks())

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
    payload: encodeHandshakeFrame(HANDSHAKE_KIND.commit, encodeCommitFrame(commit, sealed)),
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
    const bundle = await createKeyPackageBundle(recipient)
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
      prepare: async (scope) => {
        const epoch = await scope.readEpoch()
        const snapshot = scope.control()
        return scope.prepareCommit(commit, {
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
    const access = createRegistryHandleAccess({ access: group.access() })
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
      const access = createRegistryHandleAccess({ access: raw })
      const recipient = randomIdentity()
      const { invite } = await raw.createInvite({
        recipientDID: recipient.id,
        permission: 'member',
      })
      const bundle = await createKeyPackageBundle(recipient)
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
      const access = createRegistryHandleAccess({ access: raw })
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
      const current = await access.readControl(async ({ source }) => source)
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
    const fault = new ControlWriteNotCommittedError('Terminal transaction rolled back')
    f.onPhase('work', () => {
      throw fault
    })
    await expect(remove()).rejects.toBe(fault)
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
      const fault = new ControlWriteNotCommittedError('Closing rollback')
      f.onPhase('work', () => {
        throw fault
      })
      // remove opens its batch; the other port has never requested a source adapter.
      const closer = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'hub', topicID: 'closing-port' },
      })
      await expect(remove(closer)).rejects.toBe(fault)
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
