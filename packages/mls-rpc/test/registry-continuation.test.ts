import { encodeClientState, restoreGroup, signLedgerEntry } from '@kumiai/mls'
import { asLogPosition, type RecoveryContinuation } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { entryCapability } from '../src/entry-capability.js'
import * as MlsRPC from '../src/index.js'
import type { OwnershipContextPort } from '../src/persistence-types.js'
import * as Recovery from '../src/recovery.js'
import * as RecoveryCodec from '../src/recovery-codec.js'
import { controlCommands } from '../src/registry/source-control-commands.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { createRetainingOwnershipContext } from './fixtures/ownership-context.js'
import { createRealGroup } from './fixtures/real-group.js'
import { registerUnmanagedFixtureRequest } from './fixtures/recovery-request.js'
import {
  createRegistryFixture,
  type RegistryFixture,
  registryFixtureRecoverySource,
} from './fixtures/registry.js'
import { createRegistryRecovery } from './fixtures/registry-recovery.js'

const groupID = 'registry-continuation'
const source = { groupID, incarnation: 1 }
const destination = { groupID, incarnation: 2 }
const owed = { id: 'owed', opID: null, at: 12, kind: 'unknown' as const }
const closed = { id: 'rotation-closed', opID: 'rotation', at: 12, kind: 'unknown' as const }
const welcome = {
  opID: 'owed',
  welcome: new Uint8Array([9]),
  recipients: ['member'],
}

function port(fixture: RegistryFixture) {
  expect(MlsRPC.createRecoveryContinuationPort).toBeTypeOf('function')
  return MlsRPC.createRecoveryContinuationPort({
    registry: fixture.registry,
    persistence: fixture.device.groups,
  })
}

for (const mode of ['real-mls', 'double'] as const) {
  describe(`retired recovery continuation -- ${mode}`, () => {
    async function setup(
      format: 'legacy' | 'captured' = 'captured',
      withBuild = false,
      ownershipContext?: OwnershipContextPort,
    ) {
      const fixture = await createRegistryFixture({
        mode,
        setup: 'seeded',
        groupID,
        ownershipContext,
      })
      const build = withBuild
        ? await fixture.acceptedOrdinary(await fixture.registry.access(groupID))
        : undefined
      const buildOpID = build?.write.changes.putOutcomes?.[0]?.opID
      await fixture.installRows({
        key: source,
        control: { putOutcomes: withBuild ? [owed] : [owed, closed], putWelcomes: [welcome] },
      })
      const recovery = await fixture.confirmedRecovery(source, {
        confirm: true,
        missingLedger: true,
        format,
      })
      await switchRecovery(fixture.registry, recovery.candidate, {
        source: await fixture.registry.recoverySource(groupID),
        rejoinID: recovery.record.id,
        proof: recovery.proof,
        write: {
          mutationID:
            'format' in recovery.record ? (recovery.record.switchMutationID ?? 'switch') : 'switch',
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
      return { fixture, recovery, buildOpID }
    }

    test('a completion no-op retained from another call cannot settle a later completion', async () => {
      const retaining = createRetainingOwnershipContext()
      const finished = await setup('captured', false, retaining.port)
      const replaying = createRetainingOwnershipContext()
      const pending = await setup('captured', false, replaying.port)
      try {
        const done = await port(finished.fixture).loadRecoveryContinuation(destination)
        if (done === null) throw new Error('Missing finished continuation')
        await port(finished.fixture).finishRecoveryContinuation({
          continuation: done,
          ledger: [],
          mutationID: 'finish',
        })
        retaining.forget()
        const rows = await finished.fixture.inspectRows()
        await port(finished.fixture).finishRecoveryContinuation({
          continuation: done,
          ledger: [],
          mutationID: 'finish-retry',
        })
        expect(await finished.fixture.inspectRows()).toEqual(rows)
        const retained = retaining.retained('CompletionNoop')
        const continuationPort = port(pending.fixture)
        const saved = await continuationPort.loadRecoveryContinuation(destination)
        if (saved === null) throw new Error('Missing pending continuation')
        const control = pending.fixture.device.groups.ports(source).control
        const before = await pending.fixture.inspectRows()
        expect((await control.load()).rejoin).not.toBeNull()
        replaying.throwOnNextRun(retained)
        await expect(
          continuationPort.finishRecoveryContinuation({
            continuation: saved,
            ledger: [],
            mutationID: 'replayed',
          }),
        ).rejects.toBe(retained)
        expect(await pending.fixture.inspectRows()).toEqual(before)
        expect((await control.load()).rejoin).not.toBeNull()
        await continuationPort.finishRecoveryContinuation({
          continuation: saved,
          ledger: [],
          mutationID: 'genuine',
        })
        expect((await control.load()).rejoin).toBeNull()
      } finally {
        await finished.fixture.close()
        await pending.fixture.close()
      }
    })

    test.each(['captured', 'legacy'] as const)(
      'recovery completion survives source supersession without private decode (%s)',
      async (format) => {
        const initial = await setup(format)
        let fixture = initial.fixture
        const decode = vi.spyOn(RecoveryCodec, 'decodeCapturedRecoveryCandidate')
        const legacyDecode = vi.spyOn(RecoveryCodec, 'decodeRecoveryCandidate')
        const auth = vi.spyOn(Recovery, 'authenticateRecoveryReply')
        try {
          fixture = await fixture.reopen()
          const continuationPort = port(fixture)
          const loading = continuationPort.loadRecoveryContinuation(destination)
          await expect(
            loading,
            'completion loads after source supersession',
          ).resolves.not.toBeNull()
          const saved = await loading
          if (saved === null) throw new Error('Missing continuation')
          await continuationPort.finishRecoveryContinuation({
            continuation: saved,
            ledger: [],
            mutationID: 'source-free-finish',
          })
          await continuationPort.finishRecoveryContinuation({
            continuation: saved,
            ledger: [],
            mutationID: 'source-free-retry',
          })
          expect(
            (await fixture.device.groups.ports(source).control.load()).outcomes.filter(
              (row) => row.id === saved.record.id,
            ),
          ).toHaveLength(1)
          for (const mutationID of ['ack-completion', 'ack-completion-retry'])
            await fixture.device.groups.ports(source).control.apply(
              {
                deleteOutcomes: [saved.record.id],
              },
              mutationID,
            )
          expect(
            (await fixture.device.groups.ports(source).control.load()).outcomes.some(
              (row) => row.id === saved.record.id,
            ),
          ).toBe(false)
          expect(await fixture.device.groups.loadState(source)).toMatchObject({ deleted: true })
          expect(
            decode,
            'completion never decodes captured private candidates',
          ).toHaveBeenCalledTimes(0)
          expect(
            legacyDecode,
            'completion never decodes legacy private candidates',
          ).toHaveBeenCalledTimes(0)
          expect(auth).toHaveBeenCalledTimes(0)
          expect(fixture.restoreCount(groupID)).toBe(0)
        } finally {
          decode.mockRestore()
          legacyDecode.mockRestore()
          auth.mockRestore()
          await fixture.close()
        }
      },
    )

    test('switch closes the acknowledged source build before destination completion', async () => {
      const initial = await setup('captured', true)
      let fixture = initial.fixture
      try {
        const control = await fixture.device.groups.ports(source).control.load()
        expect(control.operations).toEqual([])
        expect(control.commitOnce).toBeNull()
        expect(control.spentSource).toBeNull()
        expect(control.outcomes).toEqual([
          owed,
          {
            id: expect.any(String),
            opID: initial.buildOpID,
            at: expect.any(Number),
            kind: 'unknown',
          },
        ])
        expect(control.outcomes[1]?.id).not.toBe('rotation')
        expect(control.welcomes).toEqual([welcome])
        fixture = await fixture.reopen()
        expect(await fixture.device.groups.ports(source).control.load()).toEqual(control)
        expect((await fixture.device.groups.ports(destination).control.load()).welcomes).toEqual([])
      } finally {
        await fixture.close()
      }
    })

    test('switch-before-peer restart finds the initial installation after epoch advancement', async () => {
      const s = await setup()
      let fixture = s.fixture
      try {
        const advanced = await fixture.advance(await fixture.restoreHostSender(groupID))
        const state = await fixture.device.groups.loadState(destination)
        const trust = await fixture.device.groups.loadTrust(groupID)
        if (state === null || state.deleted) throw new Error('Missing destination')
        await fixture.installRows({
          key: destination,
          state: {
            ...state,
            version: state.version + 1,
            epoch: Number(advanced.epoch),
            epochAuthenticator: advanced.state.keySchedule.epochAuthenticator,
            state: encodeClientState(advanced.state),
          },
          trust: await recoveryTrustFor(advanced, destination, trust),
        })
        fixture = await fixture.reopen()
        const before = await fixture.inspectRows()
        const continuation = await port(fixture).loadRecoveryContinuation(destination)
        expect(continuation).toEqual({
          source,
          destination,
          record: {
            ...s.recovery.record,
            stage: 'adopted',
            ...('format' in s.recovery.record ? { destinationKey: destination } : {}),
          },
        })
        expect(await fixture.inspectRows()).toEqual(before)
        expect(fixture.restoreCount(groupID)).toBe(0)
        expect(await port(fixture).loadRecoveryContinuation(source)).toBeNull()
      } finally {
        await fixture.close()
      }
    })

    test.each(['after-first-write', 'before-commit', 'commit-then-reject'] as const)(
      'completion is atomic and retryable through %s',
      async (fault) => {
        const s = await setup()
        let fixture = s.fixture
        try {
          const continuationPort = port(fixture)
          const continuation = await continuationPort.loadRecoveryContinuation(destination)
          if (continuation === null) throw new Error('Missing continuation')
          await fixture.device.groups.ports(destination).control.apply(
            {
              cursor: {
                position: asLogPosition('destination-tip'),
                epoch: s.recovery.record.epochAfter,
                incomplete: true,
              },
            },
            'destination-progress',
          )
          const destinationBefore = await fixture.device.groups.ports(destination).control.load()
          const entry = entryCapability(fixture.device.groups)
          if (entry === null) throw new Error('Missing entry capability')
          const terminalBefore = await entry.read(groupID, async (reads) => [
            (await reads.metadata(1))?.terminal,
            (await reads.metadata(2))?.terminal,
          ])
          expect(terminalBefore).toEqual([false, false])
          const before = await fixture.device.groups.ports(source).control.load()
          fixture.armWorkFault('finish', fault)
          const finish = (mutationID: string) =>
            continuationPort.finishRecoveryContinuation({
              continuation,
              ledger: s.recovery.candidate.ledgerTokens,
              mutationID,
            })
          if (fault === 'commit-then-reject') await finish('finish')
          else {
            await expect(finish('finish')).rejects.toThrow()
            expect(await fixture.device.groups.ports(source).control.load()).toEqual(before)
          }
          await Promise.all([finish('finish-retry'), finish('finish-concurrent')])
          const completed = await fixture.device.groups.ports(source).control.load()
          expect(completed.rejoin).toBeNull()
          expect(completed.operations).toEqual([])
          expect(completed.welcomes).toEqual([welcome])
          expect(completed.cursor).toEqual(before.cursor)
          expect(completed.settledRejoins).toEqual(before.settledRejoins)
          expect(completed.outcomes).toEqual([
            owed,
            closed,
            {
              id: s.recovery.record.id,
              opID: null,
              at: expect.any(Number),
              kind: 'reenact',
              tokens: [s.recovery.record.ledgerBefore[0]],
            },
          ])
          expect(await fixture.device.groups.ports(destination).control.load()).toEqual(
            destinationBefore,
          )
          expect(
            await entry.read(groupID, async (reads) => [
              (await reads.metadata(1))?.terminal,
              (await reads.metadata(2))?.terminal,
            ]),
          ).toEqual(terminalBefore)
          await finish('finish-again')
          expect(await fixture.device.groups.ports(source).control.load()).toEqual(completed)
          fixture = await fixture.reopen()
          expect(await port(fixture).loadRecoveryContinuation(destination)).toBeNull()
          await port(fixture).finishRecoveryContinuation({
            continuation: {
              ...continuation,
              record: { ...continuation.record, requestKey: new Uint8Array(32) },
            },
            ledger: [],
            mutationID: 'restart-retry',
          })
          expect(await fixture.device.groups.ports(source).control.load()).toEqual(completed)
        } finally {
          await fixture.close()
        }
      },
    )

    test.each(['missing-proof', 'wrong-proof'] as const)(
      'legacy adopted record requires independent installation: %s',
      async (fault) => {
        const s = await setup('legacy')
        try {
          if (fault === 'missing-proof')
            await s.fixture.mutateMetadata(destination, (value) => ({
              ...(value as object),
              initialIdentity: null,
            }))
          else
            await s.fixture.mutateMetadata(destination, (value) => ({
              ...(value as object),
              initialIdentity: {
                ...destination,
                epoch: s.recovery.record.epochAfter,
                authenticator: new Uint8Array(32),
              },
            }))
          const before = await s.fixture.inspectRows()
          expect(await port(s.fixture).loadRecoveryContinuation(destination)).toBeNull()
          expect(await s.fixture.inspectRows()).toEqual(before)
        } finally {
          await s.fixture.close()
        }
      },
    )

    test('completion rejects a changed record and a mismatched coordinator', async () => {
      const s = await setup()
      const other = await createRegistryFixture({ mode, setup: 'empty', groupID })
      try {
        expect(() =>
          MlsRPC.createRecoveryContinuationPort({
            registry: s.fixture.registry,
            persistence: other.device.groups,
          }),
        ).toThrow(TypeError)
        const continuationPort = port(s.fixture)
        const saved = await continuationPort.loadRecoveryContinuation(destination)
        if (saved === null) throw new Error('Missing continuation')
        const changed: RecoveryContinuation = {
          ...saved,
          record: { ...saved.record, ledgerBefore: [] },
        }
        const before = await s.fixture.inspectRows()
        await expect(
          continuationPort.finishRecoveryContinuation({
            continuation: changed,
            ledger: [],
            mutationID: 'invalid-completion',
          }),
        ).rejects.toThrow()
        expect(await s.fixture.inspectRows()).toEqual(before)
      } finally {
        await Promise.all([s.fixture.close(), other.close()])
      }
    })
  })
}

test('captured switch resumes its empty destination ledger and preserves settled obligations', async () => {
  const real = await createRealGroup(2, groupID)
  const requester = real.members[0]
  const responder = real.members[1]
  if (requester === undefined || responder === undefined) throw new Error('Missing members')
  let fixture = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'empty',
    groupID,
    identity: requester.identity,
  })
  try {
    const handle = requester.handle
    const trust = recoveryTrustFor(handle, source, null)
    await fixture.installRows({
      key: source,
      state: {
        ...source,
        version: 1,
        deleted: false,
        terminal: false,
        epoch: Number(handle.epoch),
        epochAuthenticator: handle.state.keySchedule.epochAuthenticator,
        state: encodeClientState(handle.state),
        credential: handle.credential,
        ledger: handle.ledgerTokens,
        senderHWM: 0,
      },
      trust,
    })
    const recovery = await createRegistryRecovery({
      mode: 'real-mls',
      format: 'captured',
      recoverySource: await registryFixtureRecoverySource(fixture, source),
      identity: requester.identity,
      options: fixture.environment.options,
      source: handle,
      sourceKey: source,
      sourceTrust: (await fixture.device.groups.loadTrust(groupID)) ?? undefined,
      responder: { identity: responder.identity, group: responder.handle },
    })
    const missing = await signLedgerEntry({
      identity: requester.identity,
      entry: {
        type: 'kumiai.role',
        groupID,
        subject: requester.identity.id,
        value: 'member',
      },
    })
    await registerUnmanagedFixtureRequest(fixture.registry, fixture.device.groups, recovery.record)
    recovery.record.ledgerBefore = [missing, ...handle.ledgerTokens, missing]
    const settled = {
      kind: 'accepted-unadoptable' as const,
      id: 'settled-before',
      digest: 'prior-commit',
      payloadDigest: 'prior-payload',
      epochAfter: recovery.record.epochAfter,
      acceptedEpoch: recovery.record.epochAfter,
      origin: {
        sourceKey: source,
        target: recovery.record.target,
        searchFrom: recovery.record.searchFrom,
      },
      leafDigest: 'prior-leaf',
      ledgerBefore: [missing],
    }
    await fixture.installRows({
      key: source,
      control: {
        putRejoin: recovery.record,
        putOutcomes: [owed, closed],
        putWelcomes: [welcome],
        putSettledRejoins: [settled],
        recoveryEpochFloor: Number(handle.epoch),
        cursor: {
          position: asLogPosition('source-gap'),
          epoch: Number(handle.epoch),
          incomplete: true,
        },
      },
    })
    const candidate = await restoreGroup({
      state: recovery.candidate.state,
      credential: handle.credential,
      ledgerEntries: [],
      options: fixture.environment.options,
    })
    expect(await candidate.isLedgerComplete()).toBe(false)
    await switchRecovery(fixture.registry, candidate, {
      source: await fixture.registry.recoverySource(groupID),
      rejoinID: recovery.record.id,
      proof: recovery.proof,
      write: {
        mutationID: recovery.record.switchMutationID as string,
        source: { rejoinID: recovery.record.id },
        destination: {
          control: {
            cursor: { position: recovery.proof.position, epoch: recovery.record.epochAfter },
          },
        },
      },
    })
    fixture = await fixture.reopen()
    const continuationPort = port(fixture)
    const continuation = await continuationPort.loadRecoveryContinuation(destination)
    expect(continuation?.record).toEqual({
      ...recovery.record,
      stage: 'adopted',
      destinationKey: destination,
    })
    if (continuation === null) throw new Error('Missing captured continuation')
    const access = await fixture.registry.access(groupID)
    expect(await access.read().then((snapshot) => snapshot.ledgerComplete)).toBe(false)
    // Bootstrap verifies the authenticated head before any fold or commit judgement.
    const commands = controlCommands(access)
    if (commands === undefined) throw new Error('Missing managed control commands')
    await commands.execute('ledger.bootstrap', [responder.handle.ledgerTokens])
    expect(await access.read().then((snapshot) => snapshot.ledgerComplete)).toBe(true)
    const before = await fixture.device.groups.ports(destination).control.load()
    await continuationPort.finishRecoveryContinuation({
      continuation,
      ledger: await access.read().then((snapshot) => snapshot.ledger),
      mutationID: 'captured-finish',
    })
    const completed = await fixture.device.groups.ports(source).control.load()
    expect(completed.rejoin).toBeNull()
    expect(completed.operations).toEqual([])
    expect(completed.outcomes).toEqual([
      owed,
      closed,
      {
        id: recovery.record.id,
        opID: null,
        kind: 'reenact',
        tokens: [missing],
        at: expect.any(Number),
      },
    ])
    expect(completed.settledRejoins).toEqual([settled])
    expect(completed.recoveryEpochFloor).toBe(Number(handle.epoch))
    expect(completed.welcomes).toEqual([welcome])
    expect(completed.cursor?.incomplete).toBe(true)
    expect(await fixture.device.groups.ports(destination).control.load()).toEqual(before)
    expect(await continuationPort.loadRecoveryContinuation(destination)).toBeNull()
  } finally {
    await fixture.close()
  }
})
