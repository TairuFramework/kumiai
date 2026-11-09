import { encodeEventFrame } from '@kumiai/broadcast'
import {
  ApplicationSendRefusedError,
  bindSendCeiling,
  type ControllerBinding,
  decodeClientState,
  type GroupHandle,
  ownApplicationGeneration,
  relinquishSend,
} from '@kumiai/mls'
import { serializeHandle } from '@kumiai/mls/testing'
import { encodeAppAAD, frameID } from '@kumiai/rpc'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { entryCapability } from '../src/entry-capability.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import * as reservations from '../src/registry/reserve.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { deferred } from '../src/runtime.js'
import { applyManagedCommit } from './fixtures/managed-commit.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import {
  createGatedRegistryFixture as createRegistryFixture,
  type RegistryFixture,
  registryFixtureRestore,
} from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { testRegistryBackgroundWarmup } from './fixtures/registry-maintenance.js'
import { flushReady } from './fixtures/source-executor.js'

const fixtures: Array<RegistryFixture> = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()))
})
async function setup(mode: 'real-mls' | 'double', seeded = false) {
  const fixture = await createRegistryFixture({
    mode,
    setup: seeded ? 'seeded' : 'empty',
    groupID: 'reservation',
  })
  fixtures.push(fixture)
  return fixture
}
async function stored(fixture: RegistryFixture, incarnation = 1) {
  const record = await fixture.device.groups.loadState({ groupID: 'reservation', incarnation })
  if (record === null || record.deleted || record.state === null) throw new Error('Missing state')
  const state = decodeClientState(record.state)
  if (state === undefined) throw new Error('Invalid state')
  return { record: { ...record, state: record.state }, generation: ownApplicationGeneration(state) }
}

function unmodifiedRestore(
  fixture: RegistryFixture,
  mode: 'real-mls' | 'double',
): ReturnType<typeof registryFixtureRestore> {
  return async (record) => {
    const { restoreGroup } = await import('@kumiai/mls')
    const { restoreMemoryControlHandle } = await import('./fixtures/sealed-memory-mls.js')
    const state = decodeClientState(record.state)
    if (state === undefined) throw new Error('Invalid test state')
    return (mode === 'real-mls' ? restoreGroup : restoreMemoryControlHandle)({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options: fixture.environment.options,
    })
  }
}

for (const mode of ['real-mls', 'double'] as const) {
  describe(`installation reservations (${mode})`, () => {
    test('concurrent staged decrypt drains before seed capture', async () => {
      const fixture = await setup(mode)
      const input = await fixture.makeHandle(0)
      const { restoreGroup } = await import('@kumiai/mls')
      const { restoreMemoryControlHandle } = await import('./fixtures/sealed-memory-mls.js')
      const sender = await (mode === 'real-mls' ? restoreGroup : restoreMemoryControlHandle)({
        state: structuredClone(input.state),
        credential: input.credential,
        ledgerEntries: input.ledgerTokens,
        options: fixture.environment.options,
      })
      const ciphertext = await sender.encrypt({ plaintext: new Uint8Array([7]) })
      const entered = deferred<void>()
      const released = deferred<void>()
      // Refusing staged persistence rolls the receive back before acceptance captures it.
      const decrypting = input.decryptStaged({
        message: ciphertext,
        opts: {},
        persist: async () => {
          entered.resolve()
          await released.promise
          throw new Error('receive rollback')
        },
      })
      const rolledBack = expect(decrypting).rejects.toThrow('receive rollback')
      await entered.promise
      let settled = false
      const reserve = vi.spyOn(reservations, 'reserveFromBytes')
      const accepting = fixture.registry.seed(input, { packageUse: null }).finally(() => {
        settled = true
      })
      try {
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(settled).toBe(false)
      } finally {
        released.resolve()
        await rolledBack
        await accepting
      }
      const result = await reserve.mock.results[0]?.value
      expect(result.reservation).toMatchObject({ start: 0, limit: 16 })
      expect((await stored(fixture)).record.state).toEqual(result.state)
      expect((await stored(fixture)).generation).toBe(16)
    })

    test('seed reads destination identity before transferring private host state', async () => {
      const fixture = await setup(mode)
      const input = await fixture.makeHandle(0)
      const accept = () => fixture.registry.seed(input, { packageUse: null })
      const reads: Array<string> = []
      let armed = false
      // Preserve canonical identity: an outer Proxy would be rejected before transfer.
      for (const key of [
        'state',
        'epoch',
        'groupID',
        'credential',
        'ledgerTokens',
        'listMembers',
        'exportSecret',
        'confirmAdopted',
      ] as const) {
        const value = Reflect.get(input, key, input)
        Object.defineProperty(input, key, {
          configurable: true,
          get() {
            // confirmAdopted only flushes queued events; it touches no captured state.
            if (armed && key !== 'confirmAdopted') reads.push(key)
            return typeof value === 'function' ? value.bind(input) : value
          },
        })
      }
      armed = true
      await accept()
      armed = false
      expect(reads).toEqual(['groupID', 'state', 'ledgerTokens', 'credential'])
    })
    test('seed advances only the stored state and transfers ownership', async () => {
      const fixture = await setup(mode)
      const input = await fixture.makeHandle(0)
      const before = fixture.restoreCount('reservation')
      await fixture.registry.seed(input, { packageUse: null })
      const saved = await stored(fixture)
      expect(saved.generation).toBe(16)
      expect(saved.record.senderHWM).toBe(16)
      expect(fixture.restoreCount('reservation') - before).toBe(1)
      expect(ownApplicationGeneration(input.state)).toBe(0)
      await expect(input.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toBeInstanceOf(
        ApplicationSendRefusedError,
      )
      expect(() => bindSendCeiling(input, () => 100)).toThrow(TypeError)
    })

    test('later-incarnation seed keeps reservation identity, pre and envelope aligned', async () => {
      const fixture = await setup(mode)
      const welcome = await fixture.welcomeHistory('ordinary')
      await fixture.registry.seed(welcome.exact, { packageUse: welcome.packageUses.exact })
      const reserve = vi.spyOn(reservations, 'reserveFromBytes')
      const envelopeFor = vi.spyOn(reservations, 'reservationEnvelope')
      const key = await fixture.registry.seed(welcome.newer, {
        replace: true,
        packageUse: welcome.packageUses.newer,
      })
      expect(key.incarnation).toBe(2)
      const result = await reserve.mock.results[0]?.value
      expect(result.reservation.identity.incarnation).toBe(key.incarnation)
      expect(result.reservation.pre.incarnation).toBe(key.incarnation)
      const saved = (await stored(fixture, key.incarnation)).record
      const envelope = envelopeFor.mock.results[0]?.value
      expect(envelope.saved).toEqual(saved)
      expect(envelope.saved.incarnation).toBe(key.incarnation)
      expect(result.reservation.pre.epoch).toBe(envelope.saved.epoch)
    })

    test('Welcome seed and recovery switch reserve in their installing write', async () => {
      const fixture = await setup(mode)
      const welcome = await fixture.welcomeHistory('ordinary')
      await fixture.registry.seed(welcome.exact, { packageUse: welcome.packageUses.exact })
      expect((await stored(fixture)).generation).toBe(16)
      const recovery = await fixture.confirmedRecovery(
        { groupID: 'reservation', incarnation: 1 },
        { confirm: true },
      )
      await switchRecovery(fixture.registry, recovery.candidate, {
        source: recovery.source,
        rejoinID: recovery.record.id,
        proof: recovery.proof,
        write: {
          mutationID:
            'format' in recovery.record
              ? (recovery.record.switchMutationID ?? crypto.randomUUID())
              : crypto.randomUUID(),
          source: { rejoinID: recovery.record.id },
          destination: {
            control: {
              cursor: {
                position: recovery.proof.position,
                epoch: Number(recovery.candidate.epoch),
              },
            },
          },
        },
      })
      expect((await stored(fixture, 2)).generation).toBe(16)
      expect((await stored(fixture, 2)).record.senderHWM).toBe(16)
      expect(await recovery.candidate.encrypt({ plaintext: new Uint8Array([1]) })).toBeInstanceOf(
        Uint8Array,
      )
    })

    test('ordinary adoption reserves the new epoch from zero despite the old ceiling', async () => {
      const fixture = await setup(mode, true)
      const old = await stored(fixture)
      await fixture.installRows({
        key: { groupID: 'reservation', incarnation: 1 },
        state: { ...old.record, version: old.record.version + 1, senderHWM: 480 },
      })
      const access = await fixture.registry.access('reservation')
      const accepted = await fixture.acceptedOrdinary(access)
      await access.adopt(accepted.candidate, accepted.expected, accepted.write)
      const saved = await stored(fixture)
      expect(saved.generation).toBe(16)
      expect(saved.record.senderHWM).toBe(16)
    })

    test('seed drains an unrelated serializer before capturing, and refuses later sends', async () => {
      const fixture = await setup(mode)
      const input = await fixture.makeHandle(0)
      await input.encrypt({ plaintext: new Uint8Array([0]) })
      const started = deferred<void>()
      const release = deferred<void>()
      const holding = serializeHandle(input, async () => {
        started.resolve()
        await release.promise
        const ratchet = input.state.secretTree.leafNodes[0]?.application
        if (ratchet === undefined) throw new Error('Missing ratchet')
        ratchet.generation = 7
      })
      await started.promise
      let settled = false
      const install = fixture.registry.seed(input, { packageUse: null }).finally(() => {
        settled = true
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(settled).toBe(false)
      release.resolve()
      await holding
      await install
      expect((await stored(fixture)).generation).toBe(23)
      await expect(input.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toBeInstanceOf(
        ApplicationSendRefusedError,
      )
    })

    test.each([0, 489, 499, 500])(
      'seed caps a generation %s reservation at 500',
      async (generation) => {
        const fixture = await setup(mode)
        const input = await fixture.makeHandle(0)
        await input.encrypt({ plaintext: new Uint8Array([1]) })
        const ratchet = input.state.secretTree.leafNodes[0]?.application
        if (ratchet === undefined) throw new Error('Missing sender')
        ratchet.generation = generation
        const reserve = vi.spyOn(reservations, 'reserveFromBytes')
        await fixture.registry.seed(input, { packageUse: null })
        const saved = await stored(fixture)
        expect(saved.generation).toBe(Math.min(generation + 16, 500))
        expect(saved.record.senderHWM).toBe(saved.generation)
        const result = await reserve.mock.results[0]?.value
        expect(saved.record.state).toEqual(result.state)
        if (generation === 500) expect(result.reservation).toBeNull()
        else
          expect(result.reservation).toMatchObject({ start: generation, limit: saved.generation })
        const raw = await fixture.restoreHostSender('reservation')
        expect((await raw.encryptApplication(new Uint8Array([1]))).generation).toBe(
          saved.generation,
        )
      },
    )

    test.each(['removed', 'proposal'] as const)(
      'ineligible %s seed commits without reserving',
      async (kind) => {
        const fixture = await setup(mode)
        const input = await fixture.makeHandle(0)
        if (kind === 'removed') input.state.groupActiveState = { kind: 'removedFromGroup' }
        if (kind === 'proposal') {
          const { createGroup } = await import('@kumiai/mls')
          const source = (
            await createGroup({
              identity: fixture.identity,
              groupID: 'reservation',
              ...fixture.environment.options,
            })
          ).group
          await source.proposeSelfRemoval()
          input.state.unappliedProposals = structuredClone(source.state.unappliedProposals)
        }
        const reserve = vi.spyOn(reservations, 'reserveFromBytes')
        await fixture.registry.seed(input, { packageUse: null })
        const result = await reserve.mock.results[0]?.value
        expect(result.reservation).toBeNull()
        expect((await stored(fixture)).generation).toBe(0)
        expect((await stored(fixture)).record.terminal).toBe(false)
        const capability = entryCapability(fixture.device.groups)
        if (capability === null) throw new Error('Missing entry capability')
        const facts = await capability.read('reservation', (reads) => reads.checkpoints())
        expect(facts.some((fact) => fact.kind === 'publication')).toBe(true)
      },
    )

    test('eligibility binds the own leaf lapse bit independently of state', async () => {
      const fixture = await setup(mode)
      const input = await fixture.makeHandle(0)
      const active = reservations.eligibilityOf(input.state, false)
      expect(reservations.eligibilityOf(input.state, true)).not.toEqual(active)
      const reserve = vi.spyOn(reservations, 'reserveFromBytes')
      await fixture.registry.seed(input, { packageUse: null })
      const result = await reserve.mock.results[0]?.value
      expect(result.reservation.eligibility).toEqual(active)
    })

    test('a controller floor lapses an install even when the remaining tree does not', async () => {
      const { timedBinding, rawCommit } = (await import(
        new URL('../../mls/test/fixtures/lifecycle-pipeline.ts', import.meta.url).href
      )) as {
        timedBinding(params: {
          identity: RegistryFixture['identity']
          iat: number
          exp: number
        }): Promise<ControllerBinding>
        rawCommit(params: {
          group: GroupHandle
          tokens: Array<string>
        }): Promise<{ newState: GroupHandle['state'] }>
      }
      const { createGroup, restoreGroup, signLedgerEntry, DEVICE_ENTRY_TYPE } = await import(
        '@kumiai/mls'
      )
      const { registryHandle } = await import('./fixtures/registry-welcome.js')
      vi.spyOn(Date, 'now').mockReturnValue(150_000)
      const fixture = await setup(mode)
      const binding = await timedBinding({ identity: fixture.identity, iat: 100, exp: 200 })
      const { group } = await createGroup({
        identity: fixture.identity,
        groupID: 'reservation',
        controllerLog: { chain: binding.prefix, events: [] },
        controller: binding,
      })
      const token = await signLedgerEntry({
        identity: fixture.identity,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: group.groupID,
          subject: binding.id,
          value: { op: 'clock', time: 201 },
        },
      })
      const committed = await rawCommit({ group, tokens: [token] })
      const canonical = await restoreGroup({
        state: committed.newState,
        credential: group.credential,
        ledgerEntries: [token],
      })
      const input = await registryHandle({
        mode,
        handle: canonical,
        options: fixture.environment.options,
      })
      expect(input.registry.controllers.get(binding.id)?.timeFloor).toBe(201)
      const withoutFloor = await restoreGroup({
        state: committed.newState,
        credential: group.credential,
        ledgerEntries: [token],
      })
      const controller = withoutFloor.registry.controllers.get(binding.id)
      if (controller === undefined) throw new Error('Missing controller floor')
      controller.timeFloor = 0
      expect(withoutFloor.state.ratchetTree).toEqual(input.state.ratchetTree)
      expect(withoutFloor.ownLeafLapsed()).toBe(false)
      expect(input.ownLeafLapsed()).toBe(true)
      const reserve = vi.spyOn(reservations, 'reserveFromBytes')
      await fixture.registry.seed(input, {
        packageUse: await fixture.packageUse(),
      })
      const result = await reserve.mock.results[0]?.value
      expect(result.reservation).toBeNull()
      expect((await stored(fixture)).record.state).toEqual(fixture.stateBytes(input))
      expect((await stored(fixture)).generation).toBe(0)
    })

    test.each(['commit', 'rollback', 'unknown'] as const)(
      'caller sends refuse during reservation with %s proof',
      async (outcome) => {
        const fixture = await setup(mode)
        const input = await fixture.makeHandle(0)
        const pending = outcome === 'unknown' ? fixture.armNextWorkFault('pending') : undefined
        if (outcome === 'rollback') fixture.armNextWorkFault('before-commit')
        const barrier = fixture.holdRestore('reservation')
        const installing = fixture.registry.seed(input, { packageUse: null })
        const installed = installing.then(
          () => true,
          () => false,
        )
        await barrier.started
        await expect(input.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toBeInstanceOf(
          ApplicationSendRefusedError,
        )
        barrier.release()
        if (pending !== undefined) {
          await pending.rejected
          await pending.finish('rollback')
        }
        expect(await installed).toBe(outcome === 'commit')
        await expect(input.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toBeInstanceOf(
          ApplicationSendRefusedError,
        )
      },
    )

    test('incoming commit forwards its holding token through the MLS adapter and reserves', async () => {
      const group = await createRegistryCryptoGroup(mode, 'incoming-reservation', 1)
      const fixture = group.fixture()
      fixtures.push(fixture)
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local member')
      const mls = await createRegistryGroupMLS({
        registry: fixture.registry,
        key: group.key,
        identity: local.identity,
        entrySlot: local.slot,
        recovery: fixture.environment,
        target: { targetID: 'reservation', topicID: 'commits' },
      })
      const { commitKeyRotation } = await import('@kumiai/mls')
      const { memoryModel } = await import('./fixtures/sealed-memory-mls.js')
      const commit =
        mode === 'real-mls'
          ? (await commitKeyRotation(group.group.committer.handle)).commitMessage
          : memoryModel(group.group.committer.handle).buildCommit([])
      const reserve = vi.spyOn(reservations, 'reserveFromBytes')
      const applying =
        mode === 'real-mls'
          ? mls.processCommit({ commit, context: {} })
          : applyManagedCommit(group.fixture(), group.access(), commit)
      const bounded = new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Persist token deadlock')), 2000)
        void applying.finally(() => clearTimeout(timer)).catch(() => {})
      })
      const applied = await Promise.race([applying, bounded])
      if (mode === 'real-mls') expect(applied).toMatchObject({ advanced: true })
      const record = await fixture.device.groups.loadState(group.key)
      if (record === null || record.deleted || record.state === null)
        throw new Error('Missing installation')
      const state = decodeClientState(record.state)
      if (state === undefined) throw new Error('Invalid installation')
      expect(ownApplicationGeneration(state)).toBe(16)
      expect(record.senderHWM).toBe(16)
      const result = await reserve.mock.results[0]?.value
      expect(result.reservation).toMatchObject({ start: 0, limit: 16 })
      expect(record.state).toEqual(result.state)
    })

    test('switch validates its write before reading the supplied source', async () => {
      const fixture = await setup(mode, true)
      const input = await fixture.makeHandle(1)
      const before = await fixture.inspectRows()
      const source = vi.fn(() => {
        throw new Error('source read before validation')
      })
      const options = {
        get source() {
          return source()
        },
        write: {},
      } as unknown as Parameters<typeof fixture.registry.switchIncarnation>[1]
      await expect(
        fixture.registry.switchIncarnation({ id: crypto.randomUUID() }, options),
      ).rejects.toThrow('Restricted registry switch write required')
      expect(source).not.toHaveBeenCalled()
      expect(await fixture.inspectRows()).toEqual(before)
      expect(await input.encrypt({ plaintext: new Uint8Array([1]) })).toBeInstanceOf(Uint8Array)
    })

    test.each(['reject', 'noncanonical'] as const)(
      'displaced access private restore %s preserves its replacement owner',
      async (fault) => {
        const fixture = await setup(mode, true)
        const accessA = await fixture.registry.access('reservation')
        const accepted = await fixture.acceptedOrdinary(accessA)
        const restore = unmodifiedRestore(fixture, mode)
        fixture.overrideRestore(async () => {
          throw new Error('displace first owner')
        })
        await expect(accessA.read()).rejects.toMatchObject({ reason: 'invalid' })
        fixture.overrideRestore(restore)
        const accessB = await fixture.registry.access('reservation')
        expect(accessB).not.toBe(accessA)
        const before = await fixture.inspectRows()
        fixture.overrideRestore(async (record) => {
          if (fault === 'reject') throw new Error('stale private restore fault')
          return new Proxy(await restore(record), {})
        })
        if (accepted.write.expected === undefined) throw new Error('Missing adoption source')
        await expect(
          accessA.adopt(accepted.candidate, accepted.write.expected, accepted.write),
        ).rejects.toMatchObject({ name: 'DisplacedGroupHandleError' })
        fixture.overrideRestore(restore)
        expect(accessB.runtime.snapshot()?.available).toBe(true)
        expect(await fixture.registry.access('reservation')).toBe(accessB)
        expect((await accessB.read()).roster.map((member) => member.did)).toContain(
          fixture.identity.id,
        )
        expect(await fixture.inspectRows()).toEqual(before)
      },
    )

    test('bootstrapLedger forwards the holding token through the MLS adapter', async () => {
      const fixture = await setup(mode, true)
      const access = await fixture.registry.access('reservation')
      const tokens = await access.read().then((snapshot) => snapshot.ledger)
      const mls = await createRegistryGroupMLS({
        registry: fixture.registry,
        key: access.key,
        identity: fixture.identity,
        entrySlot: createLedgerEntrySlot(),
        recovery: fixture.environment,
        target: { targetID: 'bootstrap', topicID: 'commits' },
      })
      const before = access.stateVersion()
      const bootstrapping = mls.bootstrapLedger(tokens)
      const bounded = new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Bootstrap token deadlock')), 2000)
        void bootstrapping.finally(() => clearTimeout(timer)).catch(() => {})
      })
      await Promise.race([bootstrapping, bounded])
      expect(access.stateVersion()).toBe(before + 1)
    })

    test('a caller commit after capture cannot change the saved installation', async () => {
      const group = await createRegistryCryptoGroup(mode, 'capture-race', 1)
      fixtures.push(group.fixture())
      const input = await group.fixture().restoreHostSender(group.key.groupID)
      const sourceEpoch = Number(input.epoch)
      const authenticator = input.state.keySchedule.epochAuthenticator.slice()
      const own = ownApplicationGeneration(input.state)
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local member')
      const fixture = await createRegistryFixture({
        mode,
        setup: 'empty',
        groupID: group.key.groupID,
        identity: local.identity,
        options: group.fixture().environment.options,
      })
      fixtures.push(fixture)
      const restore = fixture.holdRestore(group.key.groupID)
      const installing = fixture.registry.seed(input, {
        packageUse: await fixture.packageUse(),
      })
      await restore.started
      const { commitKeyRotation } = await import('@kumiai/mls')
      const { memoryModel } = await import('./fixtures/sealed-memory-mls.js')
      const commit =
        mode === 'real-mls'
          ? (await commitKeyRotation(group.group.committer.handle)).commitMessage
          : memoryModel(group.group.committer.handle).buildCommit([])
      await input.processMessage({ message: commit })
      expect(Number(input.epoch)).toBe(sourceEpoch + 1)
      restore.release()
      const key = await installing
      const saved = await fixture.device.groups.loadState(key)
      const trust = await fixture.device.groups.loadTrust(key.groupID)
      expect(saved).toMatchObject({
        epoch: sourceEpoch,
        epochAuthenticator: authenticator,
        senderHWM: own + 16,
      })
      expect(trust?.installed).toMatchObject({ epoch: sourceEpoch, authenticator })
      const checkpoint = await fixture.registry.access(key.groupID)
      expect(checkpoint.runtime.snapshot()?.epoch).toBe(sourceEpoch)
      await expect(input.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toBeInstanceOf(
        ApplicationSendRefusedError,
      )
    })

    test('a same identity reservation lifts legacy lag before advancing its stored range', async () => {
      const fixture = await setup(mode)
      const input = await fixture.makeHandle(0)
      const key = { groupID: 'reservation', incarnation: 1 }
      const captured = await relinquishSend(input)
      const record = { ...reservations.capturedRecord(captured, key, 1), senderHWM: 480 }
      const result = await reservations.reserveFromBytes(
        {
          ownerDID: fixture.identity.id,
          recovery: fixture.environment,
          restore: registryFixtureRestore(fixture),
        },
        record,
        record.senderHWM,
      )
      expect(result.reservation).toMatchObject({ start: 480, limit: 496 })
      await fixture.installRows({
        key,
        state: { ...record, state: result.state, senderHWM: result.senderHWM },
        trust: recoveryTrustFor(result.handle, key, null),
      })
      expect((await stored(fixture)).generation).toBe(496)
      expect((await stored(fixture)).record.senderHWM).toBe(496)
      expect(ownApplicationGeneration(input.state)).toBe(0)
    })

    test('reservation envelopes freeze a private copy of the saved record and version', async () => {
      const fixture = await setup(mode, true)
      const { record } = await stored(fixture)
      const envelope = reservations.reservationEnvelope(record)
      expect(Object.isFrozen(envelope)).toBe(true)
      expect(Object.isFrozen(envelope.saved)).toBe(true)
      expect(envelope.version).toBe(record.version)
      expect(envelope.saved).toEqual(record)
      expect(envelope.saved.state).not.toBe(record.state)
      const first = envelope.saved.state[0]
      record.state.fill(0)
      expect(envelope.saved.state[0]).toBe(first)
    })

    test('seed captures a successful concurrent peer decrypt before reserving', async () => {
      const group = await createRegistryCryptoGroup(mode, 'decrypt-capture', 1)
      fixtures.push(group.fixture())
      const input = await group.fixture().restoreHostSender(group.key.groupID)
      const local = group.group.members[0]
      if (local === undefined) throw new Error('Missing local member')
      const fixture = await createRegistryFixture({
        mode,
        setup: 'empty',
        groupID: input.groupID,
        identity: local.identity,
        options: group.fixture().environment.options,
      })
      fixtures.push(fixture)
      const frame = await group.sender.handle.encrypt({ plaintext: new Uint8Array([7]) })
      const entered = deferred<void>()
      const released = deferred<void>()
      const cleanup = deferred<void>()
      let rootReadDone = false
      let rootRead: Promise<unknown> | undefined
      const decrypting = input.decryptStaged({
        message: frame,
        opts: {},
        persist: async () => {
          entered.resolve()
          await released.promise
          rootRead = fixture.device.groups.load(input.groupID).then((record) => {
            rootReadDone = true
            return record
          })
          // The escape only releases a broken implementation during test cleanup.
          await Promise.race([rootRead, cleanup.promise])
        },
      })
      await entered.promise
      let settled = false
      const reserve = vi.spyOn(reservations, 'reserveFromBytes')
      const installing = fixture.registry
        .seed(input, { packageUse: await fixture.packageUse() })
        .finally(() => {
          settled = true
        })
      try {
        await flushReady()
        expect(settled).toBe(false)
        released.resolve()
        await flushReady()
        expect(rootReadDone, 'host persistence root read completes while seed drains input').toBe(
          true,
        )
      } finally {
        released.resolve()
        cleanup.resolve()
        await Promise.allSettled([decrypting, installing, rootRead])
      }
      await decrypting
      const key = await installing
      const saved = await fixture.device.groups.loadState(key)
      if (saved === null || saved.deleted || saved.state === null)
        throw new Error('Missing installation')
      const state = decodeClientState(saved.state)
      if (state === undefined) throw new Error('Missing client state')
      const result = await reserve.mock.results[0]?.value
      expect(saved.state).toEqual(result.state)
      expect(ownApplicationGeneration(state)).toBe(result.reservation.limit)
      expect(reservations.receiveProjection(state)).toEqual(
        reservations.receiveProjection(input.state),
      )
    })

    test('app-open relinquish-isolation starts at acceptance entry', async () => {
      const group = await createRegistryCryptoGroup(mode, 'open-isolation', 1)
      const fixture = group.fixture()
      fixtures.push(fixture)
      const restore = unmodifiedRestore(fixture, mode)
      const reads: Array<string> = []
      fixture.overrideRestore(async (record) => {
        const handle = await restore(record)
        const decrypt = handle.decryptStaged.bind(handle)
        handle.decryptStaged = async (...args) => {
          const result = await decrypt(...args)
          for (const key of [
            'state',
            'epoch',
            'groupID',
            'credential',
            'ledgerTokens',
            'listMembers',
            'exportSecret',
          ] as const) {
            const value = Reflect.get(handle, key, handle)
            Object.defineProperty(handle, key, {
              configurable: true,
              get() {
                reads.push(key)
                return typeof value === 'function' ? value.bind(handle) : value
              },
            })
          }
          // Getter setup can itself consult another getter in the memory adapter.
          reads.length = 0
          return result
        }
        return handle
      })
      const aad = encodeAppAAD({ topicID: 'open-topic', intent: 'log' })
      const ciphertext = await group.sender.handle.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'capture' } }),
        aad,
      })
      expect(
        await group.access().openBatch([
          {
            ciphertext,
            expectedAAD: aad,
            frame: {
              ...group.key,
              topicID: 'open-topic',
              protocol: 'chat',
              id: frameID('open-topic', ciphertext),
              segment: group.access().epoch(),
              position: '00001',
            },
          },
        ]),
      ).toMatchObject([{ kind: 'opened' }])
      expect(reads).toEqual(['state', 'ledgerTokens', 'credential'])
    })

    test('app-open private restore failure invalidates the advertised owner without saving', async () => {
      const group = await createRegistryCryptoGroup(mode, 'open-fault', 1)
      const fixture = group.fixture()
      fixtures.push(fixture)
      const access = group.access()
      const aad = encodeAppAAD({ topicID: 'open-topic', intent: 'log' })
      const ciphertext = await group.sender.handle.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'capture' } }),
        aad,
      })
      const restore = unmodifiedRestore(fixture, mode)
      let restores = 0
      let input: GroupHandle | undefined
      fixture.overrideRestore(async (record) => {
        if (restores++ !== 0) throw new Error('private restore fault')
        input = await restore(record)
        return input
      })
      const before = await fixture.inspectRows()
      await expect(
        access.openBatch([
          {
            ciphertext,
            expectedAAD: aad,
            frame: {
              ...group.key,
              topicID: 'open-topic',
              protocol: 'chat',
              id: frameID('open-topic', ciphertext),
              segment: access.epoch(),
              position: '00001',
            },
          },
        ]),
      ).rejects.toMatchObject({ name: 'GroupUnavailableError', reason: 'invalid' })
      expect(await fixture.inspectRows()).toEqual(before)
      expect(access.runtime.snapshot()).toBeNull()
      await expect(access.read()).rejects.toMatchObject({
        name: 'DisplacedGroupHandleError',
      })
      if (input === undefined) throw new Error('Missing open input')
      await expect(input.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toBeInstanceOf(
        ApplicationSendRefusedError,
      )
      const reopened = await fixture.reopen()
      fixtures.push(reopened)
      expect(
        (await reopened.registry.access(group.key.groupID)).runtime.snapshot()?.available,
      ).toBe(true)
      expect(await reopened.inspectRows()).toEqual(before)
    })

    test('app-open relinquishes after decrypt and drains a serializer on its send-denied handle', async () => {
      const group = await createRegistryCryptoGroup(mode, 'open-capture', 1)
      const fixture = group.fixture()
      fixtures.push(fixture)
      const opened = deferred<GroupHandle>()
      const returning = deferred<void>()
      const { restoreGroup } = await import('@kumiai/mls')
      const { restoreMemoryControlHandle } = await import('./fixtures/sealed-memory-mls.js')
      fixture.overrideRestore(async (record) => {
        const state = decodeClientState(record.state)
        if (state === undefined) throw new Error('Missing open state')
        const handle = await (mode === 'real-mls' ? restoreGroup : restoreMemoryControlHandle)({
          state,
          credential: record.credential,
          ledgerEntries: record.ledger,
          options: fixture.environment.options,
        })
        const decrypt = handle.decryptStaged.bind(handle)
        handle.decryptStaged = async (...args) => {
          const value = await decrypt(...args)
          opened.resolve(handle)
          await returning.promise
          return value
        }
        return handle
      })
      const aad = encodeAppAAD({ topicID: 'open-topic', intent: 'log' })
      const ciphertext = await group.sender.handle.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: { text: 'capture' } }),
        aad,
      })
      let settled = false
      const opening = group
        .access()
        .openBatch([
          {
            ciphertext,
            expectedAAD: aad,
            frame: {
              ...group.key,
              topicID: 'open-topic',
              protocol: 'chat',
              id: frameID('open-topic', ciphertext),
              segment: group.access().epoch(),
              position: '00001',
            },
          },
        ])
        .finally(() => {
          settled = true
        })
      const input = await opened.promise
      await expect(input.encryptApplication(new Uint8Array([1]))).rejects.toBeInstanceOf(
        ApplicationSendRefusedError,
      )
      const entered = deferred<void>()
      const released = deferred<void>()
      const holding = serializeHandle(input, async () => {
        entered.resolve()
        await released.promise
      })
      await entered.promise
      returning.resolve()
      try {
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(settled).toBe(false)
      } finally {
        released.resolve()
      }
      await holding
      expect(await opening).toMatchObject([{ kind: 'opened' }])
      const record = await fixture.device.groups.loadState(group.key)
      expect(record).toMatchObject({ senderHWM: 16 })
      if (record === null || record.deleted || record.state === null)
        throw new Error('Missing open state')
      const state = decodeClientState(record.state)
      if (state === undefined) throw new Error('Invalid open state')
      expect(ownApplicationGeneration(state)).toBe(16)
      await expect(input.encrypt({ plaintext: new Uint8Array([2]) })).rejects.toBeInstanceOf(
        ApplicationSendRefusedError,
      )
      expect(() => bindSendCeiling(input, () => 32)).toThrow(TypeError)
    })

    test('private restore failure refuses seed without saving and leaves the input denied', async () => {
      const fixture = await setup(mode)
      const input = await fixture.makeHandle(0)
      const failure = new Error('private restore fault')
      fixture.overrideRestore(async () => {
        throw failure
      })
      await expect(fixture.registry.seed(input, { packageUse: null })).rejects.toBe(failure)
      expect(
        await fixture.device.groups.loadState({ groupID: 'reservation', incarnation: 1 }),
      ).toBeNull()
      await expect(input.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toBeInstanceOf(
        ApplicationSendRefusedError,
      )
    })
  })
}

testRegistryBackgroundWarmup('reserve')
