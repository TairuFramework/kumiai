import { normalizeDID, type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  authenticateRecoveryReply,
  type ControllerBinding,
  commitInvite,
  commitKeyRotation,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createRecoveryRequest,
  decodeClientState,
  encodeClientState,
  exportGroupInfo,
  GroupHandle,
  openRecoveryVerdictFromTrust,
  processWelcome,
  sealCapturedGroupInfo,
  signLedgerEntry,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { asLogPosition, type SourceBinding, type StagedAdoption } from '@kumiai/rpc'
import { createCommit, defaultProposalTypes } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import * as closingPreparation from '../src/closing-preparation.js'
import { observeSourceClosure } from '../src/closing-preparation.js'
import { encodeControlJournal } from '../src/control-journal.js'
import { coordinatorBinding, entryCapability } from '../src/entry-capability.js'
import { createRecoverySwitchFactory, toRegistrySwitchWrite } from '../src/index.js'
import { encodeStoredValue } from '../src/persistence-codec.js'
import {
  GroupStateConflictError,
  GroupStateUncertainError,
  RegistryResyncRefusedError,
  StorageOutcomeUnknownError,
} from '../src/persistence-errors.js'
import {
  decodeCapturedRecoveryCandidate,
  encodeCapturedRecoveryCandidate,
} from '../src/recovery-codec.js'
import { recoveryTrustDigest } from '../src/recovery-trust-digest.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import * as retirementPreparation from '../src/registry/retired.js'
import { RetirementWorkChangedError, registryRetirement } from '../src/registry/retirement.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import * as recoveryEntry from '../src/registry/source-recovery-commands.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import type { RegistrySwitchWrite } from '../src/registry/types.js'
import { verifyRegistryResync } from '../src/registry/verdict.js'
import { deferred } from '../src/runtime.js'
import { registryLeaseSnapshot } from '../src/testing.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { registerUnmanagedFixtureRequest } from './fixtures/recovery-request.js'
import {
  createRegistryFixture,
  registryFixtureMutateControl,
  registryFixtureRecoverySource,
  registryFixtureRestore,
  retainCapturedDestination,
} from './fixtures/registry.js'
import { createRegistryRecovery } from './fixtures/registry-recovery.js'
import { createFixtureRegistry } from './fixtures/registry-restoration.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { requireValue } from './fixtures/require-value.js'

const lifecycle = (await import(
  new URL('../../mls/test/fixtures/lifecycle-ledger.ts', import.meta.url).href
)) as {
  bindingFor(identity: OwnIdentity): Promise<ControllerBinding>
}
const groupID = 'captured-switch'
const key = { groupID, incarnation: 1 }
const destination = { groupID, incarnation: 2 }
const tamperReasons = {
  target: 'tuple',
  topic: 'tuple',
  epoch: 'tuple',
  authenticator: 'tuple',
  head: 'tuple',
  reply: 'candidate',
  'source tree': 'candidate',
  candidate: 'malformed',
  request: 'candidate',
  'request key': 'malformed',
  digest: 'malformed',
  'payload digest': 'malformed',
  position: 'tuple',
  verdict: 'tuple',
  'mutation ID': 'tuple',
  'origin digest': 'malformed',
  manual: 'unaccepted',
} as const

async function setup(
  mode: 'real-mls' | 'double',
  advanced: boolean | 'remove-signer' | 'controller-less' = false,
  trustMaps = false,
  ownershipContext = false,
) {
  const identity = randomIdentity()
  const signer = randomIdentity()
  const creatorBinding = await lifecycle.bindingFor(identity)
  const fixture = await createRegistryFixture({
    mode,
    setup: 'empty',
    groupID,
    identity,
    ownershipContext: ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
    options:
      advanced === 'controller-less'
        ? {}
        : {
            controller: creatorBinding,
            controllerLog: { chain: creatorBinding.prefix, events: [] },
          },
  })
  const options = fixture.environment.options
  const initial = (await createGroup({ identity, groupID, ...options })).group
  const bundle = await createKeyPackageBundle({
    identity: signer,
    ...(advanced === 'controller-less' ? {} : { controller: await lifecycle.bindingFor(signer) }),
  })
  const { invite } = await createInvite({
    group: initial,
    identity,
    recipientDID: signer.id,
    ...(advanced === 'controller-less' ? { permission: 'member' as const } : {}),
  })
  const added = await commitInvite({ group: initial, keyPackage: bundle.publicPackage, invite })
  const source = added.newGroup
  let remote = (
    await processWelcome({
      identity: signer,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options,
    })
  ).group
  let responder = signer
  if (advanced === 'remove-signer') {
    const survivor = randomIdentity()
    const packageBundle = await createKeyPackageBundle({
      identity: survivor,
      controller: await lifecycle.bindingFor(survivor),
    })
    const offered = await createInvite({
      group: remote,
      identity: signer,
      recipientDID: survivor.id,
    })
    const joined = await commitInvite({
      group: remote,
      keyPackage: packageBundle.publicPackage,
      invite: offered.invite,
    })
    await source.processMessage({ message: joined.commitMessage })
    remote = (
      await processWelcome({
        identity: survivor,
        invite: offered.invite,
        welcome: joined.welcomeMessage,
        keyPackageBundle: packageBundle,
        options,
      })
    ).group
    const removed = remote.listMembers().find((member) => member.id === signer.id)?.leafIndex
    if (removed == null) throw new Error('Missing origin signer')
    // Native Remove isolates attestation authority from application removal policy.
    const result = await createCommit({
      context: remote.context,
      state: remote.state,
      ratchetTreeExtension: true,
      extraProposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed } }],
    })
    const ledger = remote.ledgerTokens
    remote = await GroupHandle.create({
      state: result.newState,
      context: remote.context,
      credential: remote.credential,
      ...options,
    })
    await remote.bootstrapLedger({ tokens: ledger })
    responder = survivor
  } else if (advanced === true) {
    const outsider = randomIdentity()
    const packageBundle = await createKeyPackageBundle({
      identity: outsider,
      controller: await lifecycle.bindingFor(outsider),
    })
    const offered = await createInvite({
      group: remote,
      identity: signer,
      recipientDID: outsider.id,
    })
    remote = (
      await commitInvite({
        group: remote,
        keyPackage: packageBundle.publicPackage,
        invite: offered.invite,
      })
    ).newGroup
    remote = (await commitKeyRotation(remote)).newGroup
  }
  const trust = recoveryTrustFor(source, key, null)
  trust.spentEpochAuthenticators.push(trust.installed.authenticator.slice())
  if (trustMaps) {
    const controller = source.anchor.controller
    if (controller == null) throw new Error('Missing controller')
    trust.registry.devices = new Map([
      [normalizeDID(identity.id), { controller, status: 'active' }],
      [normalizeDID(signer.id), { controller, status: 'active' }],
    ])
  }
  const stored = await registryHandle({ mode, handle: source, options })
  await fixture.installRows({
    key,
    trust,
    state: {
      ...key,
      version: 1,
      deleted: false,
      terminal: false,
      epoch: Number(source.epoch),
      epochAuthenticator: trust.installed.authenticator,
      state: encodeClientState(stored.state),
      credential: source.credential,
      ledger: source.ledgerTokens,
      senderHWM: 0,
    },
  })
  const recovery = await createRegistryRecovery({
    format: 'captured',
    recoverySource: await registryFixtureRecoverySource(fixture, key),
    mode,
    identity,
    options,
    source,
    sourceKey: key,
    sourceTrust: trust,
    responder: { identity: responder, group: remote },
  })
  retainCapturedDestination(fixture, recovery)
  const owner = createFixtureRegistry({
    persistence: fixture.device,
    providerID: fixture.device.providerID,
    packages: fixture.packages,
    recovery: fixture.environment,
    restore: registryFixtureRestore(fixture),
    restoreCandidate: async () => {
      throw new Error('Unexpected restore')
    },
  })
  const rawRequestKey = recovery.rawRequestKey
  await registerUnmanagedFixtureRequest(owner, fixture.device.groups, recovery.record)
  await fixture.installRows({ key, control: { putRejoin: recovery.record } })
  recovery.source = {
    ...(await owner.recoverySource(groupID)),
    trustDigest: recoveryTrustDigest(trust),
  }
  const write: RegistrySwitchWrite = {
    mutationID: recovery.record.switchMutationID as string,
    source: { rejoinID: recovery.record.id },
    destination: {
      control: { cursor: { position: recovery.proof.position, epoch: recovery.record.epochAfter } },
    },
  }
  const run = () =>
    switchRecovery(owner, recovery.candidate, {
      source: recovery.source,
      rejoinID: recovery.record.id,
      proof: recovery.proof,
      write,
    })
  const staged: StagedAdoption = {
    incarnation: 2,
    epochAfter: recovery.record.epochAfter,
    removed: false,
    epochAuthenticator: recovery.candidate.state.keySchedule.epochAuthenticator.slice(),
  }
  return {
    ...recovery,
    requestKey: rawRequestKey,
    recovery,
    fixture,
    owner,
    write,
    run,
    staged,
    sourceGroup: source,
    responderGroup: remote,
    responder,
    originSigner: signer,
  }
}
async function rolledBackRetirement(s: Awaited<ReturnType<typeof setup>>) {
  const planKey = JSON.stringify([groupID, s.write.mutationID])
  let plans: Map<string, unknown> | undefined
  const originalSet = Map.prototype.set
  const capture = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
    this: Map<string, unknown>,
    key,
    value,
  ) {
    if (key === planKey && value !== null && typeof value === 'object' && 'at' in value)
      plans = this as Map<string, unknown>
    return originalSet.call(this, key, value)
  })
  try {
    s.fixture.armWorkFault(s.write.mutationID, 'before-commit')
    await expect(s.run()).rejects.toThrow()
    expect((await s.fixture.device.groups.ports(key).control.load()).rejoin).toEqual(s.record)
  } finally {
    capture.mockRestore()
  }
  const retained = requireValue(plans)
  expect(retained.has(planKey), 'proven rollback preserves deterministic retry inputs').toBe(true)
  return { plans: retained, planKey }
}

function retainedBytes(value: unknown): Array<Uint8Array> {
  if (value instanceof Uint8Array) return [value]
  if (value === null || typeof value !== 'object') return []
  return [...(value instanceof Map ? value.values() : Object.values(value))].flatMap(retainedBytes)
}

for (const mode of ['real-mls', 'double'] as const) {
  describe(`captured restricted switch -- ${mode}`, () => {
    for (const trigger of ['automatic', 'manual'] as const) {
      test(`${trigger} switch fence abort retries under the same id`, async () => {
        const s = await setup(mode)
        const coordinator = registryRecoveryCoordinator(s.owner)
        const refusal = new Error('phase-one refusal')
        const closures: Array<string> = []
        const bindings: Array<SourceBinding> = []
        const admission = vi.spyOn(registrySourceExecutor(s.owner).control, 'admit')
        const run = recoveryEntry.runRecoveryEntry
        const execution = vi.spyOn(recoveryEntry, 'runRecoveryEntry')
        let refuse = true
        let preparations = 0
        const retirement = registryRetirement(s.owner)
        const begin = retirement.beginRetirement.bind(retirement)
        const attempts = vi.spyOn(retirement, 'beginRetirement').mockImplementation((...args) => {
          const attempt = begin(...args)
          const prepare = attempt.prepare.bind(attempt)
          attempt.prepare = async () => {
            preparations++
            return await prepare()
          }
          return attempt
        })
        try {
          if (trigger === 'manual') {
            const store = coordinator.manualStore(key)
            const choice = await store.authoriseManualRecovery(key, {
              mode: 'resync',
              targetID: s.record.target.targetID,
              commitTopicID: s.record.target.topicID,
              allowOpenFork: false,
            })
            Object.assign(s.record, { trigger, authorisationID: choice.id, switchMutationID: null })
            s.write.source.authorisationID = choice.id
            await store
              .manualRecoveryControl(choice.id)
              .apply({ putRejoin: s.record }, crypto.randomUUID())
          } else {
            s.record.switchMutationID = null
            await s.fixture.installRows({ key, control: { putRejoin: s.record } })
          }
          await coordinator.assignSwitchID(s.record)
          Object.assign(
            s.record,
            await coordinator.readRecoveryRecord(key, s.write.source.authorisationID),
          )
          s.write.mutationID = requireValue(s.record.switchMutationID)
          const id = s.write.mutationID
          s.recovery.source = await s.owner.recoverySource(groupID)
          execution.mockImplementation((executor, binding, command, input, signal, context) => {
            if (command === 'recovery.switch.prepare') {
              bindings.push(binding)
              context.submit = {
                validate() {
                  if (refuse) throw refusal
                },
                close() {
                  closures.push(s.write.mutationID)
                },
              }
            }
            return run(executor, binding, command, input, signal, context)
          })
          for (let retry = 0; retry < 2; retry++) {
            const before = await s.fixture.inspectRows()
            admission.mockClear()
            await expect(s.run()).rejects.toBe(refusal)
            expect(admission).toHaveBeenCalledExactlyOnceWith(key, 'recovery')
            expect(bindings[retry]).toEqual(await requireValue(admission.mock.results[0]).value)
            expect(closures).toEqual([])
            expect(await s.fixture.inspectRows()).toEqual(before)
            expect(registrySourceExecutor(s.owner).executor.quiescing(key)).toBeNull()
            expect(() => retirement.assertAvailable(groupID)).not.toThrow()
            expect(
              await coordinator.readRecoveryRecord(key, s.write.source.authorisationID),
            ).toMatchObject({ stage: 'confirmed', switchMutationID: id })
            const state = requireValue(await s.fixture.device.groups.loadState(key))
            await s.fixture.mutateMetadata(key, (metadata) => ({
              ...(metadata as object),
              version: state.version + 1,
            }))
            s.recovery.source = await s.owner.recoverySource(groupID)
          }
          refuse = false
          admission.mockClear()
          await expect(s.run()).resolves.toEqual(destination)
          expect(admission).toHaveBeenCalledExactlyOnceWith(key, 'recovery')
          expect(bindings[2]).toEqual(await requireValue(admission.mock.results[0]).value)
          expect(closures).toEqual([id])
          expect(preparations).toBe(3)
          expect(
            await coordinator.readRecoveryRecord(key, s.write.source.authorisationID),
          ).toMatchObject({ switchMutationID: id })
        } finally {
          execution.mockRestore()
          attempts.mockRestore()
          admission.mockRestore()
          await s.owner.dispose()
          await s.fixture.close()
        }
      })
    }

    test('storage rollback inputs survive a later fence abort under the same id', async () => {
      const s = await setup(mode)
      const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000)
      const prepare = vi.spyOn(retirementPreparation, 'prepareIncarnationRetirement')
      const run = recoveryEntry.runRecoveryEntry
      const refusal = new Error('phase-one refusal after storage rollback')
      const execution = vi.spyOn(recoveryEntry, 'runRecoveryEntry')
      try {
        const { plans, planKey } = await rolledBackRetirement(s)
        const inherited = plans.get(planKey)
        now.mockReturnValue(1700000010000)
        execution.mockImplementation((executor, binding, command, input, signal, context) => {
          if (command === 'recovery.switch.prepare')
            context.submit = {
              validate() {
                throw refusal
              },
              close() {},
            }
          return run(executor, binding, command, input, signal, context)
        })
        await expect(s.run()).rejects.toBe(refusal)
        expect
          .soft(plans.get(planKey), 'fence abort retains the inherited storage retry inputs')
          .toBe(inherited)
        execution.mockRestore()
        now.mockReturnValue(1700000020000)
        await expect(s.run()).resolves.toEqual(destination)
        expect(prepare).toHaveBeenCalledTimes(3)
        const requests = await Promise.all(prepare.mock.results.map((result) => result.value))
        expect(requests.map((request) => request.at)).toEqual([
          1700000000000, 1700000000000, 1700000000000,
        ])
        expect(new Set(requests.map((request) => request.outcomeID)).size).toBe(1)
        expect((await s.fixture.device.groups.ports(key).control.load()).rejoin).toMatchObject({
          stage: 'adopted',
          switchMutationID: s.write.mutationID,
        })
        expect(plans.has(planKey)).toBe(false)
      } finally {
        execution.mockRestore()
        prepare.mockRestore()
        now.mockRestore()
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test.each(['superseded', 'unreleased', 'existing-cause', 'frozen'] as const)(
      'discard conflict preserves the fence refusal: %s',
      async (branch) => {
        const s = await setup(mode)
        const refusal = new Error('original phase-one refusal')
        const priorCause = new Error('prior cause')
        if (branch === 'existing-cause') refusal.cause = priorCause
        if (branch === 'frozen') Object.freeze(refusal)
        const conflict = new GroupStateConflictError(
          branch === 'unreleased'
            ? 'Closing discard requires its released fence-refused attempt'
            : 'Closing discard attempt superseded',
        )
        const create = closingPreparation.createClosingPreparation
        const closing = vi
          .spyOn(closingPreparation, 'createClosingPreparation')
          .mockImplementation((params) => {
            const prepared = create(params)
            prepared.closing.discard = () => {
              throw conflict
            }
            return prepared
          })
        const planKey = JSON.stringify([groupID, s.write.mutationID])
        let plans: Map<string, unknown> | undefined
        const originalSet = Map.prototype.set
        const capture = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
          this: Map<string, unknown>,
          mapKey,
          value,
        ) {
          if (mapKey === planKey && value !== null && typeof value === 'object' && 'at' in value)
            plans = this
          return originalSet.call(this, mapKey, value)
        })
        const run = recoveryEntry.runRecoveryEntry
        const execution = vi
          .spyOn(recoveryEntry, 'runRecoveryEntry')
          .mockImplementation((executor, binding, command, input, signal, context) => {
            if (command === 'recovery.switch.prepare')
              context.submit = {
                validate() {
                  throw refusal
                },
                close() {},
              }
            return run(executor, binding, command, input, signal, context)
          })
        try {
          const result: unknown = await s.run().catch((error: unknown) => error)
          expect.soft(result, 'discard conflict never replaces the original refusal').toBe(refusal)
          expect
            .soft(refusal.cause, 'cause is attached only when writable and absent')
            .toBe(
              branch === 'existing-cause' ? priorCause : branch === 'frozen' ? undefined : conflict,
            )
          expect(
            requireValue(plans).has(planKey),
            'only successful or superseded discard permits retry-input cleanup',
          ).toBe(branch === 'unreleased')
          if (branch === 'unreleased') {
            closing.mockRestore()
            execution.mockRestore()
            await expect(s.run()).resolves.toEqual(destination)
            expect(requireValue(plans).has(planKey)).toBe(false)
          }
        } finally {
          execution.mockRestore()
          capture.mockRestore()
          closing.mockRestore()
          await s.owner.dispose()
          await s.fixture.close()
        }
      },
    )

    test('phase-one retirement-work refusal releases before a fresh same-id attempt', async () => {
      const s = await setup(mode)
      const run = recoveryEntry.runRecoveryEntry
      const refusal = new RetirementWorkChangedError('phase-one work refusal')
      let refuse = true
      const execution = vi
        .spyOn(recoveryEntry, 'runRecoveryEntry')
        .mockImplementation((executor, binding, command, input, signal, context) => {
          if (command === 'recovery.switch.prepare')
            context.submit = {
              validate() {
                if (refuse) {
                  refuse = false
                  throw refusal
                }
              },
              close() {},
            }
          return run(executor, binding, command, input, signal, context)
        })
      try {
        await expect(s.run()).rejects.toBe(refusal)
        expect(registrySourceExecutor(s.owner).executor.quiescing(key)).toBeNull()
        await expect(s.run()).resolves.toEqual(destination)
      } finally {
        execution.mockRestore()
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test('abort discards volatile expectations', async () => {
      const s = await setup(mode)
      const run = recoveryEntry.runRecoveryEntry
      const refusal = new Error('phase-one refusal')
      let refuse = true
      const now = vi.spyOn(Date, 'now').mockReturnValue(1700000000000)
      const prepare = vi.spyOn(retirementPreparation, 'prepareIncarnationRetirement')
      const execution = vi
        .spyOn(recoveryEntry, 'runRecoveryEntry')
        .mockImplementation((executor, binding, command, input, signal, context) => {
          if (command === 'recovery.switch.prepare')
            context.submit = {
              validate() {
                if (refuse) throw refusal
              },
              close() {},
            }
          return run(executor, binding, command, input, signal, context)
        })
      try {
        await expect(s.run()).rejects.toBe(refusal)
        refuse = false
        now.mockReturnValue(1700000010000)
        await expect(s.run()).resolves.toEqual(destination)
        expect(prepare).toHaveBeenCalledTimes(2)
        const first = requireValue(await requireValue(prepare.mock.results[0]).value)
        const second = requireValue(await requireValue(prepare.mock.results[1]).value)
        expect(requireValue(first).at).toBe(1700000000000)
        expect(requireValue(second).at).toBe(1700000010000)
        expect(second.outcomeID).not.toBe(first.outcomeID)
      } finally {
        execution.mockRestore()
        prepare.mockRestore()
        now.mockRestore()
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test('restart resolves saved id then retries', async () => {
      const s = await setup(mode)
      const run = recoveryEntry.runRecoveryEntry
      const refusal = new Error('phase-one refusal')
      const execution = vi
        .spyOn(recoveryEntry, 'runRecoveryEntry')
        .mockImplementation((executor, binding, command, input, signal, context) => {
          if (command === 'recovery.switch.prepare')
            context.submit = {
              validate() {
                throw refusal
              },
              close() {},
            }
          return run(executor, binding, command, input, signal, context)
        })
      let restarted: typeof s.owner | undefined
      try {
        await expect(s.run()).rejects.toBe(refusal)
        execution.mockRestore()
        await s.owner.dispose()
        restarted = createFixtureRegistry({
          persistence: s.fixture.device,
          providerID: s.fixture.device.providerID,
          packages: s.fixture.packages,
          recovery: s.fixture.environment,
          restore: registryFixtureRestore(s.fixture),
          restoreCandidate: async () => {
            throw new Error('Unexpected restore')
          },
        })
        const coordinator = registryRecoveryCoordinator(restarted)
        const saved = requireValue(await coordinator.readRecoveryRecord(key))
        if (!('format' in saved)) throw new Error('Missing captured record')
        const resolve = vi.spyOn(s.fixture.device.groups, 'resolve')
        await expect(coordinator.resolveRecoverySwitch(saved)).resolves.toEqual({
          kind: 'rolled-back',
        })
        expect(resolve).toHaveBeenCalledWith(groupID, s.write.mutationID)
        await expect(
          switchRecovery(restarted, s.candidate, {
            source: await restarted.recoverySource(groupID),
            rejoinID: saved.id,
            proof: s.proof,
            write: s.write,
          }),
        ).resolves.toEqual(destination)
        expect(await coordinator.readRecoveryRecord(key)).toMatchObject({
          switchMutationID: s.write.mutationID,
        })
        resolve.mockRestore()
      } finally {
        execution.mockRestore()
        await restarted?.dispose()
        await s.owner.dispose()
        await s.fixture.close()
      }
    })

    test.each(['refuse', 'commit'] as const)(
      'switch submission hook fences the real write (%s)',
      async (outcome) => {
        const s = await setup(mode)
        const before = await s.fixture.inspectRows()
        const calls: Array<string> = []
        const refusal = new Error('switch fence refused')
        const settlements = new Set<'committed' | 'rolled-back'>()
        const retirement = registryRetirement(s.owner)
        const begin = retirement.beginRetirement.bind(retirement)
        const settlement = vi.spyOn(retirement, 'beginRetirement').mockImplementation((...args) => {
          const attempt = begin(...args)
          const settle = attempt.settle.bind(attempt)
          attempt.settle = (outcome) => {
            settlements.add(outcome)
            settle(outcome)
          }
          return attempt
        })
        const run = recoveryEntry.runRecoveryEntry
        const execution = vi
          .spyOn(recoveryEntry, 'runRecoveryEntry')
          .mockImplementation((executor, binding, command, input, signal, context) => {
            if (command === 'recovery.switch.prepare')
              context.submit = {
                validate() {
                  calls.push('validate')
                  if (outcome === 'refuse') throw refusal
                },
                close() {
                  calls.push('close')
                },
              }
            return run(executor, binding, command, input, signal, context)
          })
        try {
          const result = await s.run().catch((error: unknown) => error)
          if (outcome === 'refuse') {
            expect(result).toBe(refusal)
            expect(settlements).toEqual(new Set(['rolled-back']))
            expect(calls).toEqual(['validate'])
            expect(await s.fixture.inspectRows()).toEqual(before)
            expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
            await expect(
              s.fixture.device.groups.resolve(groupID, s.write.mutationID),
            ).rejects.toBeInstanceOf(GroupStateUncertainError)
          } else {
            expect(result).toEqual(destination)
            expect(settlements).toEqual(new Set(['committed']))
            expect(calls).toEqual(['validate', 'close'])
            expect(await s.fixture.device.groups.loadState(destination)).not.toBeNull()
            expect(await s.fixture.device.groups.resolve(groupID, s.write.mutationID)).toBe(
              'committed',
            )
          }
        } finally {
          execution.mockRestore()
          settlement.mockRestore()
          await s.fixture.close()
        }
      },
    )

    test.each(['member', 'non-member'] as const)(
      'controller-less confirmed %s proof switches with a bound tag',
      async (signer) => {
        const s = await setup(mode, 'controller-less')
        try {
          expect(s.candidate.anchor.controller).toBeUndefined()
          expect(s.candidate.ledgerTokens.length).toBeGreaterThan(0)
          if (signer === 'non-member') {
            const identity = randomIdentity()
            expect(s.sourceGroup.bindingOfDID(identity.id)).toBeFalsy()
            s.record.verdict = s.proof.verdict = await s.sealVerdict({ identity })
            await s.fixture.installRows({ key, control: { putRejoin: s.record } })
            s.recovery.source = await s.owner.recoverySource(groupID)
          }
          await expect(
            verifyRegistryResync({ ...s, source: s.recovery.source }),
          ).resolves.toBeUndefined()
          await expect(s.run()).resolves.toEqual(destination)
          expect(await s.fixture.device.groups.loadState(destination)).not.toBeNull()
        } finally {
          await s.fixture.close()
        }
      },
    )

    test('controller-less confirmation with a wrong tag refuses with zero writes', async () => {
      const s = await setup(mode, 'controller-less')
      try {
        s.record.verdict = s.proof.verdict = await s.sealVerdict({ verdict: { tag: 'wrong-tag' } })
        await s.fixture.installRows({ key, control: { putRejoin: s.record } })
        s.recovery.source = await s.owner.recoverySource(groupID)
        const before = await s.fixture.inspectRows()
        await expect(verifyRegistryResync({ ...s, source: s.recovery.source })).rejects.toEqual(
          new RegistryResyncRefusedError({ reason: 'tuple' }),
        )
        await expect(s.run()).rejects.toEqual(new RegistryResyncRefusedError({ reason: 'tuple' }))
        expect(await s.fixture.inspectRows()).toEqual(before)
        expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
      } finally {
        await s.fixture.close()
      }
    })

    test('managed switch restores its recorded ledger independently of a fixture handle', async () => {
      const s = await setup(mode, 'controller-less')
      try {
        const token = await signLedgerEntry({
          identity: s.fixture.identity,
          entry: {
            type: 'kumiai.role',
            groupID,
            subject: s.responder.id,
            value: 'admin',
          },
        })
        await s.candidate.applyLedgerEntries([token])
        const before = await s.fixture.inspectRows()
        await expect(verifyRegistryResync(s)).rejects.toEqual(
          new RegistryResyncRefusedError({ reason: 'candidate' }),
        )
        expect(await s.fixture.inspectRows()).toEqual(before)
        expect(await s.run()).toEqual(destination)
        const installed = await s.fixture.device.groups.loadState(destination)
        if (installed === null || installed.deleted) throw new Error('Missing installed candidate')
        expect(installed.ledger).not.toContain(token)
      } finally {
        await s.fixture.close()
      }
    })

    test('origin signer removed from the offered tree retains confirmation authority', async () => {
      const s = await setup(mode, 'remove-signer')
      try {
        expect(s.sourceGroup.bindingOfDID(s.originSigner.id)).toBeDefined()
        expect(s.candidate.bindingOfDID(s.originSigner.id)).toBeFalsy()
        s.record.verdict = s.proof.verdict = await s.sealVerdict({ identity: s.originSigner })
        expect(
          (
            await openRecoveryVerdictFromTrust({
              trust: s.source.trust,
              sealed: s.proof.verdict,
              requestID: s.record.requestID,
              requestKey: s.rawRequestKey,
              options: {},
            })
          ).signer,
        ).toBe(normalizeDID(s.originSigner.id))
        await s.fixture.installRows({ key, control: { putRejoin: s.record } })
        s.recovery.source = await s.owner.recoverySource(groupID)
        await expect(verifyRegistryResync(s)).resolves.toBeUndefined()
        await expect(s.run()).resolves.toEqual(destination)
      } finally {
        await s.fixture.close()
      }
    })

    test.each(['generation', 'time'] as const)(
      'offered %s floor cannot override origin confirmation authority',
      async (floor) => {
        const s = await setup(mode)
        try {
          const snapshot = decodeCapturedRecoveryCandidate(s.record.candidate, s.rawRequestKey)
          const controller = s.candidate.anchor.controller
          if (controller == null) throw new Error('Missing controller')
          snapshot.knownRegistry.controllers = new Map([
            [
              normalizeDID(controller),
              {
                attestations: new Map(),
                removedMembers: new Map(),
                survivorGrants: new Map(),
                genFloor: floor === 'generation' ? 1 : 0,
                timeFloor: floor === 'time' ? Math.ceil(Date.now() / 1000) + 7200 : 0,
              },
            ],
          ])
          expect(snapshot.knownRegistry.controllers).not.toEqual(
            s.source.trust.registry.controllers,
          )
          s.record.candidate = encodeCapturedRecoveryCandidate(snapshot, s.rawRequestKey)
          await s.fixture.installRows({ key, control: { putRejoin: s.record } })
          s.recovery.source = await s.owner.recoverySource(groupID)
          await expect(verifyRegistryResync(s)).resolves.toBeUndefined()
          await expect(s.run()).resolves.toEqual(destination)
        } finally {
          await s.fixture.close()
        }
      },
    )

    test('valid signed replacement request with another ephemeral key performs zero writes', async () => {
      const s = await setup(mode)
      try {
        const original = await verifyRecoveryRequest({
          token: new TextDecoder().decode(s.record.request),
        })
        const replacement = await createRecoveryRequest({
          group: s.sourceGroup,
          identity: s.fixture.identity,
          requestID: s.record.requestID,
        })
        const verified = await verifyRecoveryRequest({ token: replacement.request })
        expect(verified).toMatchObject({
          requesterDID: original.requesterDID,
          groupID: original.groupID,
          requestID: original.requestID,
        })
        expect(verified.ephemeralPublicKey).not.toEqual(original.ephemeralPublicKey)
        s.record.request = new TextEncoder().encode(replacement.request)
        await s.fixture.installRows({ key, control: { putRejoin: s.record } })
        s.recovery.source = await s.owner.recoverySource(groupID)
        const before = await s.fixture.inspectRows()
        await expect(verifyRegistryResync(s)).rejects.toEqual(
          new RegistryResyncRefusedError({ reason: 'candidate' }),
        )
        await expect(s.run()).rejects.toEqual(
          new RegistryResyncRefusedError({ reason: 'candidate' }),
        )
        expect(await s.fixture.inspectRows()).toEqual(before)
        expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
      } finally {
        await s.fixture.close()
      }
    })

    test('stored trust drift after capture performs zero writes with a freshly read source', async () => {
      const s = await setup(mode)
      try {
        const saved = structuredClone(s.record)
        const trust = structuredClone(s.source.trust)
        trust.spentEpochAuthenticators.push(crypto.getRandomValues(new Uint8Array(32)))
        await s.fixture.installRows({ key, trust })
        s.recovery.source = await s.owner.recoverySource(groupID)
        expect(s.recovery.source.trustDigest).not.toBe(saved.source.trustDigest)
        const before = await s.fixture.inspectRows()
        await expect(verifyRegistryResync({ ...s, source: s.recovery.source })).rejects.toEqual(
          new RegistryResyncRefusedError({ reason: 'source' }),
        )
        await expect(s.run()).rejects.toMatchObject({
          name: 'RecoveryCandidateError',
          message: 'Captured recovery origin mismatch',
        })
        expect(await s.fixture.inspectRows()).toEqual(before)
        expect((await s.fixture.device.groups.ports(key).control.load()).rejoin).toEqual(saved)
        expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
      } finally {
        await s.fixture.close()
      }
    })

    test.each(['group', 'request', 'position', 'digest', 'epoch', 'tag', 'self signer'] as const)(
      'origin-authenticated verdict still binds candidate %s',
      async (field) => {
        const s = await setup(mode)
        try {
          const verdict =
            field === 'group'
              ? { groupID: 'another-group' }
              : field === 'request'
                ? { requestID: 'another-request' }
                : field === 'position'
                  ? { position: 'another-position' }
                  : field === 'digest'
                    ? { commitDigest: s.record.payloadDigest }
                    : field === 'epoch'
                      ? { epoch: s.record.epochAfter + 1 }
                      : field === 'tag'
                        ? { tag: 'another-tag' }
                        : {}
          s.record.verdict = s.proof.verdict = await s.sealVerdict({
            verdict,
            ...(field === 'self signer' ? { identity: s.fixture.identity } : {}),
          })
          await s.fixture.installRows({ key, control: { putRejoin: s.record } })
          s.recovery.source = await s.owner.recoverySource(groupID)
          const before = await s.fixture.inspectRows()
          const reason = field === 'group' || field === 'request' ? 'malformed' : 'tuple'
          await expect(s.run()).rejects.toEqual(new RegistryResyncRefusedError({ reason }))
          expect(await s.fixture.inspectRows()).toEqual(before)
          expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
        } finally {
          await s.fixture.close()
        }
      },
    )

    test.each([
      'groupInfo',
      'ledger',
      'signer',
      'captureHead',
      'authenticator',
      'genuine reply',
    ] as const)('authenticated reply %s substitution performs zero writes', async (field) => {
      const s = await setup(mode)
      try {
        const snapshot = decodeCapturedRecoveryCandidate(s.record.candidate, s.rawRequestKey)
        const open = (sealed: Uint8Array) =>
          authenticateRecoveryReply({
            trust: s.source.trust,
            sealed,
            requestID: s.record.requestID,
            requestKey: s.rawRequestKey,
            options: {},
          })
        expect(await open(snapshot.attestedReply)).not.toBeNull()
        if (field === 'groupInfo') {
          const alternate = await exportGroupInfo({ group: s.sourceGroup })
          expect(alternate.groupInfo).not.toEqual(snapshot.groupInfo)
          snapshot.groupInfo = alternate.groupInfo
        }
        if (field === 'ledger') {
          const token = await signLedgerEntry({
            identity: s.fixture.identity,
            entry: {
              type: 'kumiai.role',
              groupID,
              subject: s.responder.id,
              value: 'member',
            },
          })
          await s.candidate.applyLedgerEntries([token])
          snapshot.replyLedger = s.candidate.ledgerTokens
        }
        if (field === 'signer') snapshot.signer = s.fixture.identity.id
        if (field === 'captureHead') {
          const head = 'another-captured-head' as typeof snapshot.captureHead
          snapshot.captureHead = snapshot.searchFrom = snapshot.target.captureHead = head
          s.record.captureHead = s.record.searchFrom = s.record.expectedHead = head
          s.record.target.captureHead = s.proof.captureHead = head
        }
        if (field === 'authenticator') {
          const authenticator = crypto.getRandomValues(new Uint8Array(32))
          snapshot.target.groupInfoAuthenticator = authenticator
          s.record.target.groupInfoAuthenticator = s.proof.groupInfoAuthenticator = authenticator
        }
        if (field === 'genuine reply') {
          snapshot.attestedReply = await sealCapturedGroupInfo({
            group: s.responderGroup,
            identity: s.responder,
            request: new TextDecoder().decode(s.record.request),
            captureHead: 'another-genuine-head',
          })
          expect(await open(snapshot.attestedReply)).not.toBeNull()
        }
        s.record.candidate = encodeCapturedRecoveryCandidate(snapshot, s.rawRequestKey)
        await s.fixture.installRows({ key, control: { putRejoin: s.record } })
        s.recovery.source = await s.owner.recoverySource(groupID)
        const before = await s.fixture.inspectRows()
        await expect(verifyRegistryResync(s)).rejects.toEqual(
          new RegistryResyncRefusedError({ reason: 'candidate' }),
        )
        await expect(s.run()).rejects.toMatchObject({
          name: 'RecoveryCandidateError',
          message: 'Captured recovery attestation mismatch',
        })
        expect(await s.fixture.inspectRows()).toEqual(before)
        expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
      } finally {
        await s.fixture.close()
      }
    })

    test('offered membership and path advance from origin before installing once', async () => {
      const s = await setup(mode, true)
      try {
        const snapshot = decodeCapturedRecoveryCandidate(s.record.candidate, s.rawRequestKey)
        expect(snapshot.sourceTree).not.toEqual(s.source.trust.signerTree)
        expect(s.record.digest).not.toBe(s.record.payloadDigest)
        await expect(verifyRegistryResync(s)).resolves.toBeUndefined()
        const original = structuredClone(s.record)
        await expect(s.run()).resolves.toEqual(destination)
        const rows = await s.fixture.inspectRows()
        await expect(s.run()).resolves.toEqual(destination)
        expect(await s.fixture.inspectRows()).toEqual(rows)
        expect(await s.fixture.device.groups.loadState(destination)).toMatchObject({
          version: 1,
          senderHWM: 16,
          epoch: s.record.epochAfter,
        })
        const installed = await s.fixture.device.groups.loadState(destination)
        if (installed === null || installed.deleted || installed.state === null)
          throw new Error('Missing destination')
        expect(decodeClientState(installed.state)?.historicalReceiverData.size).toBe(0)
        const control = await s.fixture.device.groups.ports(destination).control.load()
        expect(control.applied).toEqual([])
        expect(control.cursor).toEqual({ position: s.proof.position, epoch: s.record.epochAfter })
        expect((await s.fixture.device.groups.ports(key).control.load()).rejoin).toEqual({
          ...original,
          stage: 'adopted',
          destinationKey: destination,
        })
        const trust = await s.fixture.device.groups.loadTrust(groupID)
        expect(trust?.spentEpochAuthenticators).toContainEqual(
          s.candidate.state.keySchedule.epochAuthenticator,
        )
        expect(await s.fixture.device.groups.ports(destination).anchor.load()).toMatchObject({
          anchor: { epoch: s.record.epochAfter },
        })
      } finally {
        await s.fixture.close()
      }
    })

    test.each([
      'target',
      'topic',
      'epoch',
      'authenticator',
      'head',
      'reply',
      'source tree',
      'candidate',
      'request',
      'request key',
      'digest',
      'payload digest',
      'position',
      'verdict',
      'mutation ID',
      'origin digest',
      'manual',
    ] as const)('%s tampering performs zero writes', async (fault) => {
      const s = await setup(mode)
      try {
        if (fault === 'target') s.proof.targetID = 'different-hub'
        if (fault === 'topic') s.proof.topicID = 'different-topic'
        if (fault === 'epoch') s.proof.groupInfoEpoch++
        if (fault === 'authenticator') s.proof.groupInfoAuthenticator = new Uint8Array(32)
        if (fault === 'head') s.proof.captureHead = asLogPosition('wrong-capture-head')
        if (fault === 'reply' || fault === 'source tree') {
          const snapshot = decodeCapturedRecoveryCandidate(s.record.candidate, s.rawRequestKey)
          if (fault === 'reply')
            snapshot.attestedReply[snapshot.attestedReply.length - 1] =
              (snapshot.attestedReply.at(-1) ?? 0) ^ 1
          else snapshot.sourceTree = snapshot.source.trust.signerTree.slice(0, 1)
          s.record.candidate = encodeCapturedRecoveryCandidate(snapshot, s.rawRequestKey)
        }
        if (fault === 'candidate') s.record.candidate[30] = (s.record.candidate[30] ?? 0) ^ 1
        if (fault === 'request') s.record.request = new TextEncoder().encode('invalid-request')
        if (fault === 'request key') s.record.requestKey.fill(0)
        if (fault === 'digest') s.record.digest = 'different-commit'
        if (fault === 'payload digest') s.record.payloadDigest = 'different-payload'
        if (fault === 'position') s.proof.position = 'different-position' as typeof s.proof.position
        if (fault === 'verdict')
          s.proof.verdict = await s.sealVerdict({
            verdict: { commitDigest: s.record.payloadDigest },
          })
        if (fault === 'mutation ID') s.write.mutationID = 'unsaved-switch'
        if (fault === 'origin digest') s.record.source.trustDigest = 'different-trust'
        if (fault === 'manual') {
          s.record.trigger = 'manual'
          s.record.authorisationID = 'manual-authorisation'
        }
        if (fault === 'request key')
          await registryFixtureMutateControl(s.fixture, key, (control) => ({
            ...control,
            rejoin: s.record,
          }))
        else await s.fixture.installRows({ key, control: { putRejoin: s.record } })
        s.recovery.source = await s.owner.recoverySource(groupID)
        const before = await s.fixture.inspectRows()
        const replayRefusal = {
          reply: {
            name: 'RecoveryCandidateError',
            message: 'Captured recovery attestation mismatch',
          },
          'source tree': {
            name: 'RecoveryCandidateError',
            message: 'Captured recovery attestation mismatch',
          },
          candidate: { name: 'RecoveryCandidateError' },
          'request key': { name: 'RecoveryCandidateError' },
          digest: { name: 'TypeError', message: 'Invalid recovery commit digest' },
          'payload digest': {
            name: 'TypeError',
            message: 'Invalid recovery candidate identity or payload digest',
          },
          'origin digest': { name: 'TypeError', message: 'Recovery trust digest mismatch' },
        }
        if (fault in replayRefusal)
          await expect(s.run()).rejects.toMatchObject(
            replayRefusal[fault as keyof typeof replayRefusal],
          )
        else
          await expect(s.run()).rejects.toEqual(
            new RegistryResyncRefusedError({ reason: tamperReasons[fault] }),
          )
        expect(await s.fixture.inspectRows()).toEqual(before)
        expect(await s.fixture.device.groups.loadState(destination)).toBeNull()
      } finally {
        await s.fixture.close()
      }
    })

    test('saved ledger union and source owed rows survive without narrowing to origin ledger', async () => {
      const s = await setup(mode)
      try {
        const owed = ['in-flight-token', 'awaiting-bootstrap-token']
        s.record.ledgerBefore = [...s.source.trust.ledger, ...owed]
        await s.fixture.installRows({
          key,
          control: {
            putRejoin: s.record,
            putOutcomes: [{ id: 'existing-outcome', opID: null, at: 1, kind: 'unknown' }],
            putWelcomes: [
              {
                opID: 'owed-welcome',
                welcome: new Uint8Array([9]),
                recipients: ['recipient'],
              },
            ],
            putApplied: [
              {
                epoch: 0,
                digest: 'history-digest',
                payloadDigest: 'history-payload',
                sequenceID: 'old-position' as typeof s.proof.position,
                opID: null,
                removed: false,
              },
            ],
          },
        })
        s.recovery.source = {
          ...(await s.owner.recoverySource(groupID)),
          trustDigest: s.source.trustDigest,
        }
        const before = await s.fixture.device.groups.ports(key).control.load()
        await s.run()
        const after = await s.fixture.device.groups.ports(key).control.load()
        expect(after.rejoin?.ledgerBefore).toEqual([...s.source.trust.ledger, ...owed])
        expect(after.outcomes).toEqual(before.outcomes)
        expect(after.welcomes).toEqual(before.welcomes)
        expect(after.applied).toEqual(before.applied)
      } finally {
        await s.fixture.close()
      }
    })

    for (const ownershipContext of [false, true]) {
      describe(`retirement retry retention (ownershipContext=${ownershipContext})`, () => {
        const create = () => setup(mode, false, false, ownershipContext)

        test('rollback retains no recovery candidate or request key in retirement retry inputs', async () => {
          const s = await create()
          try {
            const { plans, planKey } = await rolledBackRetirement(s)
            expect(
              s.record.candidate.length,
              'live private candidate calibrates the witness',
            ).toBeGreaterThan(32)
            expect(s.rawRequestKey.length).toBe(32)
            const bytes = retainedBytes(plans.get(planKey))
            expect
              .soft(
                bytes.some(
                  (value) =>
                    value.length === s.record.candidate.length &&
                    value.every((byte, i) => byte === s.record.candidate[i]),
                ),
                'retry inputs never retain the recovery candidate',
              )
              .toBe(false)
            expect
              .soft(
                bytes.some(
                  (value) =>
                    value.length === s.rawRequestKey.length &&
                    value.every((byte, i) => byte === s.rawRequestKey[i]),
                ),
                'retry inputs never retain the request key',
              )
              .toBe(false)
            expect(
              bytes.every((value) => value.length <= 32),
              'only fixed-size digests may survive rollback',
            ).toBe(true)
          } finally {
            await s.owner.dispose()
            await s.fixture.close()
          }
        })

        test('unchanged retirement retry rebuilds private snapshots with original timestamps and outcome IDs', async () => {
          const s = await create()
          const prepare = vi.spyOn(retirementPreparation, 'prepareIncarnationRetirement')
          const now = vi.spyOn(Date, 'now')
          try {
            const state = requireValue(await s.fixture.device.groups.loadState(key))
            if (state.deleted || state.state === null) throw new Error('Missing source state')
            const sourceState = state.state
            await registryFixtureMutateControl(s.fixture, key, (control) => ({
              ...control,
              commitOnce: {
                incarnation: 1,
                epoch: state.epoch,
                authenticatorBefore: state.epochAuthenticator,
                opID: 'retiring-rotation',
                kind: 'rotation',
                revokes: false,
                enqueuedAt: 1,
                deadline: 1000,
                publishID: 'retiring-publish',
                payload: s.record.payload,
                payloadDigest: s.record.payloadDigest,
                digest: s.record.digest,
                journal: encodeControlJournal({
                  version: 1,
                  source: s.source,
                  checkpoint: null,
                  sourceState,
                  sourceCredential: s.sourceGroup.credential,
                  sourceLedger: s.sourceGroup.ledgerTokens,
                  candidate: encodeStoredValue({
                    state: encodeClientState(s.candidate.state),
                    credential: s.candidate.credential,
                    ledger: s.candidate.ledgerTokens,
                  }),
                }),
                bodies: [],
                welcome: null,
                head: null,
                expectedHead: null,
              },
            }))
            now.mockReturnValue(1700000000000)
            const { plans } = await rolledBackRetirement(s)
            const firstRequest: retirementPreparation.RetirementRequest = await requireValue(
              prepare.mock.results[0],
            ).value
            const first = requireValue(firstRequest.prepared)
            const outcome = requireValue(
              first.changes.putOutcomes?.find((row) => row.opID === 'retiring-rotation'),
            )
            expect(outcome.at).toBe(1700000000000)
            expect(outcome.id.length).toBeGreaterThan(0)
            now.mockReturnValue(1700000010000)
            await expect(s.run()).resolves.toEqual(destination)
            const after = await s.fixture.device.groups.ports(key).control.load()
            expect(after.outcomes.find((row) => row.opID === 'retiring-rotation')).toEqual(outcome)
            expect(
              prepare.mock.results,
              'each retry freshly prepares the private retirement snapshot',
            ).toHaveLength(2)
            const secondRequest: retirementPreparation.RetirementRequest = await requireValue(
              prepare.mock.results[1],
            ).value
            const second = requireValue(secondRequest.prepared)
            expect(second.control).not.toBe(first.control)
            expect(plans.size, 'successful retry discards its deterministic inputs').toBe(0)
          } finally {
            now.mockRestore()
            prepare.mockRestore()
            await s.owner.dispose()
            await s.fixture.close()
          }
        })

        test('changed retirement guards purge obsolete retry inputs before a fresh switch commits', async () => {
          const s = await create()
          try {
            const { plans, planKey } = await rolledBackRetirement(s)
            const state = requireValue(await s.fixture.device.groups.loadState(key))
            await s.fixture.mutateMetadata(key, (metadata) => ({
              ...(metadata as object),
              version: state.version + 1,
            }))
            s.recovery.source = await s.owner.recoverySource(groupID)
            await expect(s.run()).rejects.toThrow('Closing rollback retry source or domain moved')
            expect
              .soft(
                plans.has(planKey),
                'changed guards immediately discard the obsolete retry inputs',
              )
              .toBe(false)
            const mutationID = crypto.randomUUID()
            await s.fixture.device.groups
              .ports(key)
              .control.apply(
                { putRejoin: { ...s.record, switchMutationID: mutationID } },
                crypto.randomUUID(),
              )
            s.recovery.source = await s.owner.recoverySource(groupID)
            s.write.mutationID = mutationID
            await expect(s.run()).resolves.toEqual(destination)
            expect(
              plans.has(planKey),
              'fresh switch commit leaves no obsolete retirement plan',
            ).toBe(false)
            expect(
              retainedBytes([...plans.values()]),
              'fresh commit retains no old private recovery bytes',
            ).toEqual([])
          } finally {
            await s.owner.dispose()
            await s.fixture.close()
          }
        })

        test('fresh committed mutation purges rolled-back retirement retry inputs', async () => {
          const s = await create()
          try {
            const { plans, planKey } = await rolledBackRetirement(s)
            await s.fixture.device.groups.ports(key).control.apply(
              {
                cursor: {
                  position: asLogPosition('new-control-position'),
                  epoch: s.record.epochAfter,
                },
              },
              crypto.randomUUID(),
            )
            expect(
              plans.has(planKey),
              'a later committed mutation discards obsolete retry inputs',
            ).toBe(false)
          } finally {
            await s.owner.dispose()
            await s.fixture.close()
          }
        })

        test.each(['rollback', 'commit-then-reject'] as const)(
          'source closure purges rolled-back retirement retry inputs at phase-2 closure (%s)',
          async (outcome) => {
            const s = await create()
            try {
              const { plans, planKey } = await rolledBackRetirement(s)
              if (outcome === 'commit-then-reject') {
                s.fixture.armWorkFault(s.write.mutationID, 'commit-then-reject')
                await expect(s.run()).resolves.toEqual(destination)
                expect(plans.has(planKey), 'committed switch keeps obsolete inputs purged').toBe(
                  false,
                )
                return
              }
              const capability = requireValue(entryCapability(s.fixture.device.groups))
              const mutationID = crypto.randomUUID()
              const fault = s.fixture.armWorkFault(mutationID, 'pending')
              const result = capability
                .run(
                  { groupID, mutationID },
                  async (reads, closing) => {
                    const record = requireValue(await reads.state(1))
                    const state = { ...record, terminal: true, version: record.version + 1 }
                    return closing.freeze({
                      source: key,
                      reason: 'terminal',
                      prepared: { expected: await reads.lifetime(), value: { state } },
                      domain: { states: [state], lifetime: null },
                    })
                  },
                  async (stores, value) => {
                    expect.soft(plans.has(planKey), 'work cannot close the source').toBe(true)
                    await stores.incarnation(1).state.save(value.state)
                    await stores.incarnation(1).control.apply({ deleteRejoin: true }, mutationID)
                    stores.tx.onSubmit({
                      close() {
                        expect
                          .soft(plans.has(planKey), 'phase-2 closure purges before backend outcome')
                          .toBe(false)
                      },
                    })
                  },
                )
                .catch((error: unknown) => error)
              await Promise.race([
                fault.rejected,
                result.then((error) => {
                  throw error ?? new Error('Missing pending outcome')
                }),
              ])
              expect.soft(plans.has(planKey), 'purged before backend rollback').toBe(false)
              await fault.finish('rollback')
              expect(await result).toBeInstanceOf(StorageOutcomeUnknownError)
              expect(plans.size, 'another rollback cannot resurrect the old plan').toBe(0)
            } finally {
              await s.owner.dispose()
              await s.fixture.close()
            }
          },
        )

        test('pre-submission work failure performs no closure', async () => {
          const s = await create()
          try {
            const { plans, planKey } = await rolledBackRetirement(s)
            const binding = requireValue(coordinatorBinding(s.fixture.device.groups))
            const closed = vi.fn()
            const stop = observeSourceClosure(binding, closed)
            const revoked = vi.spyOn(registrySourceExecutor(s.owner).control, 'invalidate')
            try {
              await expect(
                requireValue(entryCapability(s.fixture.device.groups)).run(
                  { groupID, mutationID: crypto.randomUUID() },
                  async (reads, closing) => {
                    const record = requireValue(await reads.state(1))
                    const state = { ...record, terminal: true, version: record.version + 1 }
                    return closing.freeze({
                      source: key,
                      reason: 'terminal',
                      prepared: { expected: await reads.lifetime(), value: state },
                      domain: { states: [state], lifetime: null },
                    })
                  },
                  async () => {
                    throw new Error('terminal rollback')
                  },
                ),
              ).rejects.toThrow('terminal rollback')
              expect(closed).not.toHaveBeenCalled()
              expect(revoked).not.toHaveBeenCalled()
              expect(plans.has(planKey)).toBe(true)
            } finally {
              stop()
              revoked.mockRestore()
            }
          } finally {
            await s.owner.dispose()
            await s.fixture.close()
          }
        })

        test('disposal during unresolved switch cannot retain retry inputs after rollback', async () => {
          const s = await create()
          const { plans } = await rolledBackRetirement(s)
          const fault = s.fixture.armWorkFault(s.write.mutationID, 'pending')
          const result = s.run().catch((error: unknown) => ({ error }))
          let disposal: Promise<void> | undefined
          try {
            await fault.rejected
            disposal = s.owner.dispose()
            await fault.finish('rollback')
            expect(await result).toHaveProperty('error')
            await disposal
            expect(plans.size, 'late rollback cannot repopulate a disposed retry cache').toBe(0)
          } finally {
            await fault.finish('rollback')
            await result
            await disposal
            await s.owner.dispose()
            await s.fixture.close()
          }
        })

        test('registry disposal purges rolled-back retirement retry inputs', async () => {
          const s = await create()
          try {
            const { plans } = await rolledBackRetirement(s)
            await s.owner.dispose()
            expect(plans.size, 'disposal discards all retained retry inputs').toBe(0)
          } finally {
            await s.owner.dispose()
            await s.fixture.close()
          }
        })
      })
    }

    test('factory keeps saved mutation ID across rollback and rejects unrestricted adoption writes', async () => {
      const s = await setup(mode)
      try {
        const factory = createRecoverySwitchFactory(s.record)
        expect(() => createRecoverySwitchFactory({ ...s.record, switchMutationID: null })).toThrow()
        const adoption = factory(s.staged)
        expect(adoption.mutationID).toBe(s.write.mutationID)
        expect(
          toRegistrySwitchWrite({ record: s.record, write: adoption, staged: s.staged }),
        ).toEqual(s.write)
        for (const changed of [
          { ...adoption, anchorLanded: s.record.digest },
          { ...adoption, extra: true },
          { ...adoption, changes: { ...adoption.changes, putApplied: [] } },
          {
            ...adoption,
            changes: {
              ...adoption.changes,
              putRejoin: { ...s.record, stage: 'adopted' as const, ledgerBefore: [] },
            },
          },
        ]) {
          expect(() =>
            toRegistrySwitchWrite({ record: s.record, write: changed, staged: s.staged }),
          ).toThrow()
        }
        s.fixture.armWorkFault(s.write.mutationID, 'before-commit')
        await expect(s.run()).rejects.toThrow()
        expect((await s.fixture.device.groups.ports(key).control.load()).rejoin).toEqual(s.record)
        expect(factory(s.staged)).toEqual(adoption)
        await expect(s.run()).resolves.toEqual(destination)
      } finally {
        await s.fixture.close()
      }
    })

    test('suspended retirement hook runs after release while the switch commits', async () => {
      const s = await setup(mode)
      const entered = deferred<void>()
      const released = deferred<void>()
      try {
        const access = await s.owner.access(groupID)
        await vi.waitFor(() => expect(registryLeaseSnapshot(access)).not.toBeNull())
        s.recovery.source = await s.owner.recoverySource(groupID)
        access.onRetire(async () => {
          entered.resolve()
          await released.promise
        })
        const operation = s.run()
        await entered.promise
        await expect(operation).resolves.toEqual(destination)
        expect(await s.fixture.device.groups.loadState(destination)).toMatchObject({
          deleted: false,
        })
        // Cleanup holds no owner slot.
        expect((await s.owner.access(groupID)).key).toEqual(destination)
        released.resolve()
      } finally {
        released.resolve()
        await s.fixture.close()
      }
    })

    test.each(['uncertain', 'unhooked storage unknown'] as const)(
      '%s releases retirement fence',
      async (fault) => {
        const s = await setup(mode)
        try {
          const access = await s.owner.access(groupID)
          await vi.waitFor(() => expect(registryLeaseSnapshot(access)).not.toBeNull())
          s.recovery.source = await s.owner.recoverySource(groupID)
          const capability = entryCapability(s.fixture.device.groups)
          if (capability == null) throw new Error('Missing capability')
          const error =
            fault === 'uncertain'
              ? new GroupStateUncertainError('proof pending')
              : new StorageOutcomeUnknownError('no work hook')
          vi.spyOn(capability, 'run').mockRejectedValueOnce(error)
          await expect(s.run()).rejects.toBe(error)
          expect((await s.fixture.device.groups.ports(key).control.load()).rejoin?.stage).toBe(
            'confirmed',
          )
          await expect(access.read().then((snapshot) => snapshot.source.key.groupID)).resolves.toBe(
            groupID,
          )
        } finally {
          await s.fixture.close()
        }
      },
    )

    test.each(['commit', 'rollback'] as const)(
      'hooked ambiguous switch retains the fence until %s proof',
      async (outcome) => {
        const s = await setup(mode)
        try {
          const access = await s.owner.access(groupID)
          await vi.waitFor(() => expect(registryLeaseSnapshot(access)).not.toBeNull())
          s.recovery.source = await s.owner.recoverySource(groupID)
          const before = await s.fixture.inspectRows()
          const fault = s.fixture.armWorkFault(s.write.mutationID, 'pending')
          const result = s.run().then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          )
          await fault.rejected
          await expect(access.read()).rejects.toMatchObject({
            name: 'RegistryRetiringError',
          })
          await fault.finish(outcome)
          const settled = await result
          if (outcome === 'commit') {
            expect(settled).toEqual({ value: destination })
            await expect(s.run()).resolves.toEqual(destination)
          } else {
            expect(settled).toHaveProperty('error')
            expect(await s.fixture.inspectRows()).toEqual(before)
            await expect(
              access.seal(new Uint8Array([1]), { aad: new Uint8Array(), intent: 'ephemeral' }),
            ).rejects.toMatchObject({ name: 'DisplacedGroupHandleError' })
            const fresh = await s.owner.access(groupID)
            await expect(
              fresh.read().then((snapshot) => snapshot.source.key.groupID),
            ).resolves.toBe(groupID)
            await vi.waitFor(() => expect(registryLeaseSnapshot(fresh)).not.toBeNull())
            const original = s.recovery.source
            s.recovery.source = await s.owner.recoverySource(groupID)
            expect(s.recovery.source.stateVersion).toBeGreaterThan(original.stateVersion)
            await expect(s.run()).rejects.toThrow('Closing rollback retry source or domain moved')
          }
        } finally {
          await s.fixture.close()
        }
      },
    )

    test('adopted evidence permits replay with an uncertain saved-ID marker', async () => {
      const s = await setup(mode)
      try {
        await s.run()
        const error = new GroupStateUncertainError('Saved mutation proof pending')
        vi.spyOn(s.fixture.device.groups, 'resolve').mockRejectedValueOnce(error)
        const before = await s.fixture.inspectRows()
        await expect(s.run()).resolves.toEqual(destination)
        expect(await s.fixture.inspectRows()).toEqual(before)
        expect((await s.fixture.device.groups.ports(key).control.load()).rejoin?.stage).toBe(
          'adopted',
        )
      } finally {
        await s.fixture.close()
      }
    })

    test('equivalent reordered trust maps retain the saved authority', async () => {
      const s = await setup(mode, false, true)
      try {
        const trust = s.recovery.source.trust
        expect(trust.registry.devices.size).toBeGreaterThan(1)
        trust.registry.devices = new Map([...trust.registry.devices].reverse())
        expect(recoveryTrustDigest(trust)).toBe(s.record.source.trustDigest)
        await expect(s.run()).resolves.toEqual(destination)
      } finally {
        await s.fixture.close()
      }
    })

    test('work-time lifetime edits cannot replace a frozen switch plan', async () => {
      const s = await setup(mode)
      try {
        const capability = entryCapability(s.fixture.device.groups)
        if (capability === null) throw new Error('Missing capability')
        const run = capability.run.bind(capability)
        vi.spyOn(capability, 'run').mockImplementation((request, prepare, work) =>
          run(request, prepare, async (stores, prepared) => {
            const lifetime = await stores.lifetime.load()
            if (lifetime === null || request.mutationID === null)
              throw new Error('Missing work expectation')
            await stores.lifetime.save({
              ...lifetime,
              revision: lifetime.revision + 1,
              mutationID: request.mutationID,
            })
            return work(stores, prepared)
          }),
        )
        const before = await s.fixture.inspectRows()
        await expect(s.run()).rejects.toThrow('Lifetime write differs from frozen closing domain')
        expect(await s.fixture.inspectRows()).toEqual(before)
      } finally {
        await s.fixture.close()
      }
    })

    test('expectation movement has a distinct error and preserves confirmed record', async () => {
      const s = await setup(mode)
      try {
        s.recovery.source.lifetimeRevision--
        const before = await s.fixture.inspectRows()
        await expect(s.run()).rejects.toMatchObject({ name: 'RegistrySourceMovedError' })
        expect(await s.fixture.inspectRows()).toEqual(before)
      } finally {
        await s.fixture.close()
      }
    })
  })
}
