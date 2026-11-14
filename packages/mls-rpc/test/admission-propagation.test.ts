import type { AdmissionContext, CoverageToken, EvictionReport } from '@kumiai/rpc'
import {
  asLogPosition,
  bindDurableClock,
  controlBatch,
  digestAppliedCommit,
  durableClockOf,
  EvictionRefused,
  encodeCommitFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { createControlBuildPort } from '../src/control-build.js'
import { copyStoredValue } from '../src/memory-incarnation-stores.js'
import { createGroupMLS } from '../src/mls.js'
import {
  AdmissionMissingError,
  admissionOf,
  requireAdmission,
  setAdmission,
  transferAdmission,
} from '../src/registry/admission-configuration.js'
import { bindRegistryControlBatch, registryControlBatch } from '../src/registry/control-batch.js'
import { bindControlCommands, controlCommands } from '../src/registry/source-control-commands.js'
import * as recoveryCommands from '../src/registry/source-recovery-commands.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { rotationIntent } from './fixtures/authoring-access.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { testHandleAccess } from './fixtures/real-group.js'
import { createGatedRegistryFixture } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'

const report: EvictionReport = {
  key: { groupID: 'admission', incarnation: 1 },
  lifecycleGeneration: 7,
  transition: 'prospective-commit',
  path: 'received',
  fromEpoch: 2,
  toEpoch: 3,
  removal: false,
  evicted: [0],
}
const context = () => ({
  admit: vi.fn<AdmissionContext['admit']>(() => null),
  validate: vi.fn(() => true),
})

afterEach(() => vi.restoreAllMocks())

async function managedFacade(facade: 'access' | 'lazy') {
  const group = await createRegistryCryptoGroup('double', crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
  })
  const f = group.fixture()
  const local = group.group.members[0]
  if (local === undefined) throw new Error('Missing local member')
  const access = testHandleAccess({ handle: () => local.handle, adopt: async () => {} })
  bindDurableClock(Reflect.get(group.access(), durableClockOf), access)
  const commands = controlCommands(group.access())
  const underlyingBatch = registryControlBatch(group.access())
  if (commands === undefined || underlyingBatch === undefined) throw new Error('Missing commands')
  bindControlCommands(access, commands)
  bindRegistryControlBatch(access, underlyingBatch)
  const mls =
    facade === 'access'
      ? createGroupMLS({
          access,
          identity: f.identity,
          entrySlot: local.slot,
          control: f.device.groups.ports(group.key).control,
          readRecoverySource: async () => (await group.access().read()).source,
        })
      : await createRegistryGroupMLS({
          registry: f.registry,
          key: group.key,
          recovery: f.environment,
          identity: f.identity,
          entrySlot: local.slot,
          target: { targetID: 'hub', topicID: 'commits' },
        })
  const batch = registryControlBatch(group.access())
  if (batch === undefined) throw new Error('Missing registry batch')
  let execution: { admission?: AdmissionContext } | undefined
  const run = batch.run.bind(batch)
  vi.spyOn(batch, 'run').mockImplementation((input) => {
    const prepare = input.prepare
    input.prepare = (local) => {
      execution = local.execution
      return prepare(local)
    }
    return run(input)
  })
  return { group, f, mls, execution: () => execution }
}

async function receivedInput(f: Awaited<ReturnType<typeof managedFacade>>) {
  const epoch = f.group.access().epoch()
  const commit = await f.group.prepareCommit()
  const position = asLogPosition('01')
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

async function ownFrame(f: Awaited<ReturnType<typeof managedFacade>>) {
  const control = f.f.device.groups.ports(f.group.key).control
  await control.apply({ putOperations: [rotationIntent] }, crypto.randomUUID())
  const builder = createControlBuildPort({
    access: f.group.access(),
    control,
    resolveBuild: async () => ({ kind: 'rotation' }),
    now: () => 1,
    newID: () => crypto.randomUUID(),
  })
  expect(
    await builder.prepareBuild(rotationIntent, async (built, entries) => ({
      publishID: 'own-admission',
      expectedHead: null,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: built.commit, sealedEntries: entries.sealed }),
      }),
    })),
  ).toMatchObject({ kind: 'saved' })
  const built = (await control.load()).commitOnce
  if (built === null) throw new Error('Missing own build')
  return { position: asLogPosition('01'), payload: built.payload, senderDID: f.f.identity.id }
}

test.each(['access', 'lazy'] as const)(
  'admission reaches the received direct entry (%s)',
  async (facade) => {
    const f = await managedFacade(facade)
    try {
      const admission = context()
      const request = { ...(await receivedInput(f)), admission }
      await expect(f.mls.processCommit(request)).resolves.toMatchObject({
        applied: true,
        advanced: true,
      })
      expect(f.execution()?.admission?.admit).toBe(admission.admit)
    } finally {
      await f.group.close()
    }
  },
)

test.each(['received buffered', 'own'] as const)(
  'admission reaches the %s entry',
  async (chain) => {
    const f = await managedFacade('lazy')
    try {
      const admission = context()
      const batch = controlBatch(f.mls)
      if (batch === undefined) throw new Error('Missing public batch')
      const received = chain === 'received buffered' ? await receivedInput(f) : undefined
      const own = chain === 'own' ? await ownFrame(f) : undefined
      const request = {
        source: chain,
        admission,
        prepare: async (scope: Parameters<Parameters<typeof batch.run>[0]['prepare']>[0]) => {
          if (received !== undefined) {
            expect(await scope.prepareCommit(received)).toMatchObject({
              applied: true,
              advanced: true,
            })
          } else {
            if (own === undefined) throw new Error('Missing own frame')
            const result = await scope.consumeOwnOccurrence(own, 0, 'own-mutation', 'own-outcome')
            expect(result).toBe('installed')
          }
        },
      }
      await batch.run(request)
      expect(f.execution()?.admission?.admit).toBe(admission.admit)
    } finally {
      await f.group.close()
    }
  },
)

test('admission reaches the recovery switch entry', async () => {
  let switchInput: object | undefined
  let execution: { admission?: AdmissionContext } | undefined
  const register = recoveryCommands.registerRecoveryEntryRunner
  vi.spyOn(recoveryCommands, 'registerRecoveryEntryRunner').mockImplementation(
    (executor, runner, commands) => {
      return register(
        executor,
        (...args) => {
          if (args[1] === 'recovery.switch.prepare') {
            execution = args[4]
            switchInput = (
              args[2] as recoveryCommands.RecoveryCommands['recovery.switch.prepare']['input']
            )[1]
          }
          return runner(...args)
        },
        commands,
      )
    },
  )
  const groupID = crypto.randomUUID()
  const f = await createGatedRegistryFixture({ mode: 'double', setup: 'seeded', groupID })
  try {
    const key = { groupID, incarnation: 1 }
    const recovery = await f.confirmedRecovery(key, {
      confirm: true,
      format: 'legacy',
      registry: f.registry,
    })
    const params = {
      source: recovery.source,
      rejoinID: recovery.record.id,
      proof: recovery.proof,
      write: {
        mutationID: crypto.randomUUID(),
        source: { rejoinID: recovery.record.id },
        destination: {
          control: {
            cursor: { position: recovery.proof.position, epoch: Number(recovery.candidate.epoch) },
          },
        },
      },
    }
    const admission = context()
    setAdmission(params, admission)
    await expect(switchRecovery(f.registry, recovery.candidate, params)).resolves.toEqual({
      groupID,
      incarnation: 2,
    })
    expect(execution?.admission?.admit).toBe(admission.admit)
    expect(admissionOf(switchInput ?? {})?.admit).toBe(admission.admit)
  } finally {
    await f.registry.dispose()
  }
})

test('admission is never serialised', () => {
  const request = {
    command: 'control.processCommit',
    input: { commit: new Uint8Array([1]), context: {} },
  }
  const admission = context()
  setAdmission(request, admission)
  expect(admissionOf(request)).toBe(admission)
  expect(Reflect.ownKeys(request)).toEqual(['command', 'input'])
  const copy = copyStoredValue(request)
  expect(copy).toEqual(request)
  expect(copy).not.toHaveProperty('admission')
  expect(admissionOf(copy)).toBeUndefined()
})

test.each(['managed', 'portable-obligated'] as const)(
  '%s requireAdmission without configuration throws AdmissionMissingError',
  (mode) => {
    expect(() => requireAdmission({}, report, mode)).toThrow(AdmissionMissingError)
    expect(() => requireAdmission({}, report, mode)).toThrow(
      expect.objectContaining({ name: 'AdmissionMissingError' }),
    )
  },
)

test('unobligated requireAdmission without configuration admits', () => {
  const admission = requireAdmission({}, report, 'unobligated')
  const token = admission.admit(report)
  expect(token).toEqual({
    basis: 'coverage',
    transition: report.transition,
    key: report.key,
    lifecycleGeneration: report.lifecycleGeneration,
    version: 0,
    observationHealth: 0,
    durable: { writeVersion: 0, retainedIngress: 0 },
  })
  expect(admission.validate(token as CoverageToken, { startVersion: () => 0 })).toBe(true)
})

test.each(['managed', 'portable-obligated', 'unobligated'] as const)(
  '%s requireAdmission preserves a configured context',
  (mode) => {
    const request = {}
    const admission = context()
    setAdmission(request, admission)
    expect(requireAdmission(request, report, mode)).toBe(admission)
  },
)

test('transferAdmission preserves callbacks without adding command fields', () => {
  const from = { command: 'control.processCommit' }
  const to = { ...from }
  const admission = context()
  setAdmission(from, admission)
  transferAdmission(from, to)
  expect(admissionOf(to)).toBe(admission)
  expect(to).toEqual({ command: 'control.processCommit' })
  expect(admissionOf(copyStoredValue(to))).toBeUndefined()
  const absent = {}
  transferAdmission({}, absent)
  expect(admissionOf(absent)).toBeUndefined()
})

test('eviction refusal retains its report as an adapter-only error', () => {
  const error = new EvictionRefused(report)
  expect(error).toBeInstanceOf(Error)
  expect(error.name).toBe('EvictionRefused')
  expect(error.report).toBe(report)
  expect(Reflect.set(error, 'report', { ...report, transition: 'other' })).toBe(false)
  expect(error.report).toBe(report)
})
