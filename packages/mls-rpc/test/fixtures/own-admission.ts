import { GroupHandle } from '@kumiai/mls'
import type { AdmissionContext, DurableClock } from '@kumiai/rpc'
import {
  asLogPosition,
  closeControlBuild,
  controlBatch,
  digestAppliedCommit,
  durableClockOf,
  EvictionRefused,
  encodeCommitFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { expect, vi } from 'vitest'

import { prepareControlOccurrence } from '../../../rpc/lib/control-prepare.js'
import { createControlAdoptionPort } from '../../src/control-adoption.js'
import { bindAdmissionAccess } from '../../src/registry/admission-configuration.js'
import { controlCommands } from '../../src/registry/source-control-commands.js'
import { createRegistryGroupMLS } from '../../src/registry-group-mls.js'
import { rotationIntent } from './authoring-access.js'
import { controlAdoptionFixture } from './control-adoption.js'
import { createAsyncLocalOwnershipContext } from './ownership-context.js'
import { persistedTestAccess } from './real-group.js'
import { createRegistryCryptoGroup } from './registry-crypto.js'
import { MemoryControlHandle } from './sealed-memory-mls.js'

export async function ownAdmissionFixture(
  kind: 'simple' | 'transactional' = 'simple',
  framed = false,
) {
  const f = await controlAdoptionFixture(true, framed)
  await f.store.control.apply(
    { commitOnce: { ...f.slot, acceptedAs: f.proof.position } },
    'publication-accepted',
  )
  let live = f.member.handle
  const access =
    kind === 'simple'
      ? persistedTestAccess(
          {
            handle: () => live,
            adopt: (next) => {
              live = next
            },
          },
          f.store,
        )
      : f.host.access
  bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
  let reconciled = false
  const carry = GroupHandle.prototype.carryReceiveProgress
  const spy = vi
    .spyOn(GroupHandle.prototype, 'carryReceiveProgress')
    .mockImplementation(async function (this: GroupHandle, next) {
      await carry.call(this, next)
      reconciled = true
    })
  const port = createControlAdoptionPort({
    access,
    control: f.store.control,
    restoreCandidate: f.restoreCandidate,
  })
  const write = structuredClone(f.write)
  const adopt = async (admission: AdmissionContext) =>
    await port.adopt(f.slot.journal, await f.expected(), write, admission)
  return {
    ...f,
    access,
    adopt,
    commitDigest: f.slot.digest,
    candidateEpoch: Number(f.rotation.newGroup.epoch),
    snapshot: async () => structuredClone(f.store.snapshot()),
    reconciled: () => reconciled,
    beforeWrite: (fn: () => void) => {
      f.store.beforeWrite = fn
    },
    dispose: () => spy.mockRestore(),
    clock: Reflect.get(f.store, durableClockOf),
  }
}

export async function managedOwnAdmissionFixture(
  mode: 'real-mls' | 'double',
  ownership: 'supplied' | 'absent',
) {
  const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
    options: { keyRetention: { retainKeysForEpochs: 1 } },
    ownershipContext: ownership === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
  })
  const fixture = group.fixture()
  const member = group.group.members[0]
  if (member === undefined) throw new Error('Missing member')
  const mls = await createRegistryGroupMLS({
    registry: fixture.registry,
    key: group.key,
    recovery: fixture.environment,
    identity: fixture.identity,
    entrySlot: member.slot,
    target: { targetID: 'hub', topicID: 'commits' },
  })
  for (let i = 0; i < 2; i++) {
    const commit = await group.prepareCommit()
    const epoch = group.access().epoch()
    await mls.processCommit({
      commit,
      admission: admitting(),
      context: {
        adoption: (staged) => ({
          mutationID: crypto.randomUUID(),
          changes: {
            cursor: { position: asLogPosition(`${i}`), epoch: staged.epochAfter },
            putApplied: [
              {
                epoch,
                digest: digestAppliedCommit(commit),
                payloadDigest: digestAppliedCommit(commit),
                sequenceID: asLogPosition(`${i}`),
                opID: null,
                removed: false,
              },
            ],
          },
        }),
      },
    })
  }
  const control = fixture.device.groups.ports(group.key).control
  await control.apply({ putOperations: [rotationIntent] }, crypto.randomUUID())
  const commands = controlCommands(group.access())
  if (commands === undefined) throw new Error('Missing managed commands')
  const built = await commands.execute(
    'control.build',
    { op: rotationIntent, input: { kind: 'rotation' } },
    { now: 1 },
  )
  expect(
    await commands.execute(
      'control.save',
      {
        id: built.id,
        frame: {
          publishID: crypto.randomUUID(),
          expectedHead: asLogPosition('1'),
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({
              commit: built.built.commit,
              sealedEntries: built.entries.sealed,
            }),
          }),
        },
      },
      { now: 1 },
    ),
  ).toMatchObject({ kind: 'saved' })
  const slot = (await control.load()).commitOnce
  if (slot === null) throw new Error('Missing slot')
  await fixture.device.groups
    .ports(group.key)
    .anchor.save({ anchor: { epoch: group.access().epoch(), secret: new Uint8Array(32).fill(9) } })
  const batch = controlBatch(mls)
  if (batch === undefined) throw new Error('Missing batch')
  let reconciled = false
  const prototype = mode === 'double' ? MemoryControlHandle.prototype : GroupHandle.prototype
  const carry = prototype.carryReceiveProgress
  const spy = vi.spyOn(prototype, 'carryReceiveProgress').mockImplementation(async function (
    this: GroupHandle,
    candidate,
  ) {
    await carry.call(this, candidate)
    reconciled = true
  })
  return {
    adopt: async (admission: AdmissionContext) => {
      try {
        return (
          await batch.run({
            source: 'own',
            admission,
            prepare: (scope) =>
              scope.consumeOwnOccurrence(
                {
                  position: asLogPosition('2'),
                  payload: slot.payload,
                  senderDID: fixture.identity.id,
                },
                1,
                crypto.randomUUID(),
                crypto.randomUUID(),
              ),
          })
        ).value
      } catch (error) {
        if (error instanceof EvictionRefused)
          return {
            applied: false as const,
            advanced: false as const,
            prerequisite: { kind: 'app-drain' as const, report: error.report },
          }
        throw error
      }
    },
    prepareOccurrence: async (admission: AdmissionContext, gap: boolean) => {
      const skipped = vi.fn()
      const beforeAnchor = await fixture.device.groups.ports(group.key).anchor.load()
      const beforeCursor = (await control.load()).cursor
      const result = await batch.run({
        source: 'own-buffered',
        admission,
        prepare: async (scope) => {
          const stage = scope.stageControl
          scope.stageControl = (...args) => {
            if (args[2] !== undefined) skipped()
            stage(...args)
          }
          const result = await prepareControlOccurrence({
            scope,
            page: {
              topicID: 'commits',
              after: null,
              generation: 0,
              result: {
                head: '2',
                oldest: null,
                gap,
                messages: [
                  {
                    topicID: 'commits',
                    sequenceID: '2',
                    senderDID: fixture.identity.id,
                    payload: slot.payload,
                  },
                ],
              },
            },
            index: 0,
            localDID: fixture.identity.id,
            ownCommitDigest: mls.ownCommitDigest,
            adoption: () => {
              throw new Error('Own occurrence must use its saved journal')
            },
            newID: () => crypto.randomUUID(),
          })
          expect(scope.control().cursor).toEqual(beforeCursor)
          expect(scope.anchor()).toEqual(beforeAnchor)
          return result
        },
      })
      return { result: result.value, skipped: () => skipped.mock.calls.length }
    },
    clock: Reflect.get(group.access(), durableClockOf) as DurableClock,
    prepareCommandAdopt: async (kind: 'journal' | 'reference') => {
      const expected = (await group.access().read()).source
      const position = asLogPosition('2')
      const occurrence = {
        source: expected,
        position,
        payloadDigest: slot.payloadDigest,
        coverage: 'complete' as const,
      }
      const write = {
        mutationID: crypto.randomUUID(),
        expected: { ...expected, occurrence, journal: slot.journal },
        changes: {
          ...closeControlBuild(
            await control.load(),
            { kind: 'landed', position },
            1,
            crypto.randomUUID(),
          ),
          spentSource: null,
          putApplied: [
            {
              epoch: slot.epoch,
              digest: slot.digest,
              payloadDigest: slot.payloadDigest,
              sequenceID: position,
              opID: slot.opID,
              removed: false,
            },
          ],
          cursor: { position, epoch: slot.epoch + 1 },
        },
      }
      const port = createControlAdoptionPort({ access: group.access(), control })
      return (admission: AdmissionContext) =>
        kind === 'reference'
          ? group.access().adopt({ id: built.id }, expected, write, admission)
          : port.adopt(slot.journal, { ...expected, occurrence }, write, admission)
    },
    commitDigest: slot.digest,
    candidateEpoch: group.access().epoch() + 1,
    reconciled: () => reconciled,
    snapshot: () => fixture.inspectRows(),
    beforeWrite: (fn: () => void) => {
      fixture.onPhase('effects', fn)
    },
    dispose: async () => {
      spy.mockRestore()
      await group.close()
    },
  }
}

function admitting(): AdmissionContext {
  return {
    admit: (report) => ({
      ...report,
      basis: 'coverage',
      version: 0,
      observationHealth: 0,
      durable: { writeVersion: 0, retainedIngress: 0 },
    }),
    validate: () => true,
  }
}
