import * as Mls from '@kumiai/mls'
import type { GroupMLS } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import * as BranchHistory from '../src/branch-history.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import { DisplacedGroupHandleError } from '../src/persistence-errors.js'
import * as Recovery from '../src/recovery.js'
import * as Codec from '../src/recovery-codec.js'
import { RecoveryCandidateError } from '../src/recovery-codec.js'
import * as Keys from '../src/recovery-request-keys.js'
import { createRecoveryContinuationPort } from '../src/registry/continuation.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { createRecoverySwitchFactory } from '../src/registry/switch-write.js'
import { recoveryTrustInputs } from '../src/registry/trust.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import * as AtRest from './fixtures/at-rest.js'
import { capturedRecord, createForkRecoveryRealFixture } from './fixtures/captured-recovery.js'
import { registryFixtureSourceDiagnostics } from './fixtures/registry.js'
import { flushReady } from './fixtures/source-executor.js'
import { sourceReplayFixture, sourceReplayModes } from './fixtures/source-replay.js'

function captured(port: GroupMLS) {
  if (port.capturedRecovery === undefined) throw new Error('Missing captured recovery port')
  return port.capturedRecovery
}

describe.each(sourceReplayModes)('$mode / $context ownership context', (mode) => {
  async function open(s: Awaited<ReturnType<typeof sourceReplayFixture>>) {
    return await createRegistryGroupMLS({
      registry: s.f.registry,
      key: s.key,
      identity: s.f.identity,
      recovery: s.f.environment,
      entrySlot: createLedgerEntrySlot(),
      target: { targetID: 'registry-recovery-hub', topicID: 'commits/replay' },
    })
  }

  test('recovery key and candidate records commit together', async () => {
    const s = await sourceReplayFixture(mode)
    try {
      const rows = await s.f.inspectRows()
      expect(rows['recovery-request']?.size, 'recorded keys have private sealed co-storage').toBe(1)
      const privateRows = rows['recovery-request']
      if (privateRows === undefined) throw new Error('Missing sealed request keys')
      expect([...privateRows.values()].every((v) => v instanceof Uint8Array)).toBe(true)
      const control = s.f.device.groups.ports(s.key).control
      await control.apply({ deleteRejoin: true }, crypto.randomUUID())
      const next = await s.f.confirmedRecovery(s.key)
      for (const fault of ['after-first-write', 'before-commit'] as const) {
        const mutationID = crypto.randomUUID()
        s.f.armWorkFault(mutationID, fault)
        await expect(control.apply({ putRejoin: next.record }, mutationID)).rejects.toThrow()
        expect((await s.f.inspectRows())['recovery-request']?.size, 'rollback leaves no key').toBe(
          0,
        )
        expect((await control.load()).rejoin, 'rollback leaves no candidate').toBeNull()
      }
      for (const outcome of ['rollback', 'commit'] as const) {
        const mutationID = crypto.randomUUID()
        const pending = s.f.armWorkFault(mutationID, 'pending')
        let settled = false
        const write = control
          .apply({ putRejoin: next.record }, mutationID)
          .catch(() => {})
          .finally(() => {
            settled = true
          })
        try {
          await pending.rejected
          expect(settled, 'unknown retains the caller until proof').toBe(false)
          expect((await s.f.inspectRows())['recovery-request']?.size).toBe(0)
          await pending.finish(outcome)
          await write
          expect((await s.f.inspectRows())['recovery-request']?.size).toBe(
            outcome === 'commit' ? 1 : 0,
          )
          expect((await control.load()).rejoin).toEqual(outcome === 'commit' ? next.record : null)
        } finally {
          await pending.finish(outcome)
          await write
        }
      }
      expect(
        () => Codec.decodeCapturedRecoveryCandidate(s.record.candidate, s.record.requestKey),
        'public record projection reveals no candidate key',
      ).toThrow()
    } finally {
      await s.f.close()
    }
  })

  test('managed recovery references reveal no candidate decryption key', async () => {
    const s = await sourceReplayFixture(mode)
    let f = s.f
    try {
      expect(
        () => Codec.decodeCapturedRecoveryCandidate(s.record.candidate, s.record.requestKey),
        'an opaque reference cannot decrypt a candidate',
      ).toThrow()
      expect(Object.keys((await s.replay()).value)).toEqual(['id'])
      f = await f.reopen()
      const source = registrySourceExecutor(f.registry)
      const binding = await source.control.admit(s.key, 'recovery')
      const candidate = (
        await source.executor.execute({
          binding,
          command: 'recovery.replay',
          input: { key: s.key, recordID: s.record.id },
        })
      ).value
      expect(await f.registry.switchIncarnation(candidate, s.params)).toEqual({
        ...s.key,
        incarnation: 2,
      })
      expect(await f.registry.switchIncarnation(candidate, s.params)).toEqual({
        ...s.key,
        incarnation: 2,
      })
    } finally {
      await f.close()
    }
  })

  test('fork authorisation preserves persisted request provider failures', async () => {
    const createCodec = AtRest.createDeterministicAtRestCodec
    let openFailure: Error | undefined
    let requestOpens = 0
    const codecFactory = vi
      .spyOn(AtRest, 'createDeterministicAtRestCodec')
      .mockImplementation((params) => {
        const codec = createCodec(params)
        return {
          ...codec,
          async open(bytes, aad) {
            if (JSON.parse(new TextDecoder().decode(aad))[3] === 'recovery-request') {
              requestOpens++
              if (openFailure !== undefined) throw openFailure
            }
            return await codec.open(bytes, aad)
          },
        }
      })
    const authenticate = vi.spyOn(Mls, 'authenticateRecoveryReply')
    try {
      const fork = await createForkRecoveryRealFixture(true, {
        mode: mode.mode,
        ownership: mode.context,
        backgroundMaintenance: 'gated',
      })
      try {
        const authorise = captured(fork.requester()).authoriseForkRecovery
        if (authorise === undefined) throw new Error('Missing fork authorisation')
        const reply = await fork.reply()
        const authority = await authorise(reply, fork.noticeID)
        expect(authority, 'valid fork evidence authorises recovery').not.toBeNull()
        if (authority === null) throw new Error('Missing fork authority')
        expect(await fork.build(authority, reply)).not.toBeNull()
        expect((await fork.local().inspectRows())['recovery-request']?.size).toBeGreaterThan(0)
        expect(
          await authorise(reply, fork.noticeID),
          'a persisted reference still authorises the same attempt',
        ).toEqual(authority)
        expect(
          await authorise({ ...reply, requestKey: new Uint8Array(32) }, fork.noticeID),
          'an invalid reference retains the established refusal',
        ).toBeNull()

        for (const error of [
          new Error('Injected recovery-request open failure'),
          new RecoveryCandidateError('Injected recovery-request open failure'),
        ]) {
          openFailure = error
          requestOpens = 0
          authenticate.mockClear()
          await expect(
            authorise(reply, fork.noticeID),
            'persisted request provider failures retain their original identity',
          ).rejects.toBe(error)
          expect(requestOpens, 'the persisted request reaches its at-rest provider').toBe(1)
          expect(
            authenticate,
            'failed storage opens start no authentication',
          ).not.toHaveBeenCalled()
          openFailure = undefined
        }
      } finally {
        openFailure = undefined
        await fork.close()
      }
    } finally {
      authenticate.mockRestore()
      codecFactory.mockRestore()
    }
  })

  test('opaque keys preserve fork verdict and abandonment routes', async () => {
    const s = await sourceReplayFixture(mode)
    const auth = vi.spyOn(Mls, 'authenticateRecoveryReply')
    try {
      expect(
        () => Codec.decodeCapturedRecoveryCandidate(s.record.candidate, s.record.requestKey),
        'verdict routes carry references',
      ).toThrow()
      const port = await open(s)
      if (s.record.verdict === undefined) throw new Error('Missing verdict')
      auth.mockClear()
      expect(
        await port.openRecoveryVerdict({
          sealed: s.record.verdict,
          requestID: s.record.requestID,
          requestKey: s.record.requestKey,
        }),
      ).not.toBeNull()
      expect(
        await s.source.executor.execute({
          binding: s.binding,
          command: 'recovery.validateCandidate',
          input: s.record,
        }),
      ).toMatchObject({ value: s.record.candidateIdentity })
      expect(auth, 'live validation authenticates actual reply bytes').toHaveBeenCalled()
      const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
      decode.mockClear()
      auth.mockClear()
      await expect(
        s.source.executor.execute({
          binding: s.binding,
          command: 'recovery.validateCandidate',
          input: { ...s.record, requestID: 'different-request' },
        }),
      ).rejects.toBeInstanceOf(RecoveryCandidateError)
      expect(
        decode,
        'record association refuses before candidate decryption',
      ).not.toHaveBeenCalled()
      expect(auth, 'record association refuses before reply authentication').not.toHaveBeenCalled()
      decode.mockRestore()
      const forkRequest = await port.createRecoveryRequest({ requestID: 'fork-route' })
      if (!('sealCapture' in s.recovery)) throw new Error('Missing captured fixture')
      const forkReply = {
        sealed: await s.recovery.sealCapture(forkRequest.request),
        requestID: 'fork-route',
        requestKey: forkRequest.requestKey,
        epochFloor: null,
      }
      const authoriseFork = captured(port).authoriseForkRecovery
      if (authoriseFork === undefined) throw new Error('Missing fork recovery adapter')
      auth.mockClear()
      expect(await authoriseFork(forkReply, 'absent-notice')).toBeNull()
      expect(auth, 'fork adapter reaches actual reply authentication').toHaveBeenCalledOnce()
      auth.mockClear()
      expect(await authoriseFork(forkReply, 'absent-notice')).toBeNull()
      expect(
        auth,
        'a borrowed adapter reference does not retire its caller request',
      ).toHaveBeenCalledOnce()
      port.releaseRecoveryRequest(forkRequest.requestKey)
      const candidate = await s.managed()
      expect(await s.switchCandidate(candidate)).toEqual({ ...s.key, incarnation: 2 })

      const fork = await createForkRecoveryRealFixture(true, {
        mode: mode.mode,
        ownership: mode.context,
        backgroundMaintenance: 'gated',
      })
      try {
        const facade = captured(fork.requester())
        const reply = await fork.reply()
        const coordinator = registryRecoveryCoordinator(fork.local().registry)
        const forkAuth = facade.authoriseForkRecovery
        if (forkAuth === undefined) throw new Error('Missing fork authorisation')
        auth.mockClear()
        const authority = await forkAuth(reply, fork.noticeID)
        expect(
          authority,
          'valid fork evidence authorises recovery with an opaque reference',
        ).not.toBeNull()
        expect(auth, 'fork authorisation authenticates the reply').toHaveBeenCalled()
        if (authority === null) throw new Error('Missing fork authority')
        const attempt = (await fork.snapshot()).forkRecoveryAttempt
        if (attempt == null) throw new Error('Missing fork attempt')
        auth.mockClear()
        expect(
          await coordinator.checkForkRecoveryCapture({ attempt, reply }, fork.local().environment),
        ).toBe(true)
        expect(auth, 'successful fork check authenticates the reply').toHaveBeenCalled()
        auth.mockClear()
        await expect(
          coordinator.checkForkRecoveryCapture(
            { attempt, reply: { ...reply, requestID: 'other-fork-request' } },
            fork.local().environment,
          ),
        ).rejects.toBeInstanceOf(RecoveryCandidateError)
        expect(auth, 'fork request mismatch refuses before authentication').not.toHaveBeenCalled()
        auth.mockClear()
        expect(
          await forkAuth(reply, fork.noticeID),
          'repeated authorisation retains the caller reference',
        ).toEqual(authority)
        expect(auth).toHaveBeenCalled()
        const y = await fork.build(authority, reply)
        if (y === null) throw new Error('Missing fork candidate')
        const later = await fork.reply(13)
        const decodeFork = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
        decodeFork.mockClear()
        auth.mockClear()
        expect(
          await facade.reconcileCapture(
            { ...y.record, target: { ...y.record.target, targetID: 'other-hub' } },
            later,
          ),
        ).toEqual({ kind: 'retry', reason: 'target-behind' })
        expect(
          decodeFork,
          'fork record mismatch refuses before candidate decoding',
        ).not.toHaveBeenCalled()
        expect(auth, 'fork record mismatch refuses before authentication').not.toHaveBeenCalled()
        decodeFork.mockClear()
        auth.mockClear()
        expect(await facade.reconcileCapture(y.record, later)).toMatchObject({
          kind: 'unapplied-later',
          epoch: 13,
        })
        expect(decodeFork, 'fork reconciliation decodes the saved candidate').toHaveBeenCalled()
        expect(auth, 'fork reconciliation authenticates the recapture').toHaveBeenCalled()
        decodeFork.mockRestore()

        const fresh = await fork.reply(13)
        const nextAuthority = await forkAuth(fresh, fork.noticeID)
        if (nextAuthority === null) throw new Error('Missing fresh fork authority')
        const next = await fork.build(nextAuthority, fresh)
        if (next === null) throw new Error('Missing fresh fork candidate')
        const decodeAbandonment = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
        const abandonment = vi.spyOn(Mls, 'verifyRecoveryLineage')
        const abandonmentAuth = vi.spyOn(Recovery, 'authenticateRecoveryReply')
        const prepareAbandonment = BranchHistory.branchAbandonmentPreparer
        const preparer = vi
          .spyOn(BranchHistory, 'branchAbandonmentPreparer')
          .mockImplementation((...args) => {
            const prepare = prepareAbandonment(...args)
            return async (...input) => {
              decodeAbandonment.mockClear()
              abandonment.mockClear()
              auth.mockClear()
              abandonmentAuth.mockClear()
              const [attempt] = input
              if (attempt.record == null) throw new Error('Missing abandonment record')
              await expect(
                prepare({
                  ...attempt,
                  record: { ...attempt.record, id: 'other-abandonment-record' },
                }),
                'abandonment refuses a replacement record with the same reference and candidate',
              ).rejects.toBeInstanceOf(RecoveryCandidateError)
              expect(
                decodeAbandonment,
                'abandonment checks the record before decoding',
              ).not.toHaveBeenCalled()
              expect(
                auth,
                'abandonment checks the record before authentication',
              ).not.toHaveBeenCalled()
              expect(abandonmentAuth).not.toHaveBeenCalled()
              decodeAbandonment.mockClear()
              abandonment.mockClear()
              auth.mockClear()
              abandonmentAuth.mockClear()
              const event = await prepare(...input)
              expect(
                decodeAbandonment,
                'abandonment decodes the candidate inside its owned preparation',
              ).toHaveBeenCalled()
              expect(
                auth,
                'abandonment authenticates captured reply bytes inside preparation',
              ).toHaveBeenCalled()
              expect(
                abandonmentAuth,
                'abandonment independently authenticates its retained reply',
              ).toHaveBeenCalled()
              expect(
                abandonment,
                'abandonment verifies branch lineage inside preparation',
              ).toHaveBeenCalled()
              return event
            }
          })
        const installed = await fork.installY(next)
        expect(installed.destination).toEqual({ ...installed.sourceKey, incarnation: 2 })
        expect(preparer, 'the switch runs the abandonment preparation').toHaveBeenCalled()
        expect(
          (await fork.local().safety().events(installed.sourceKey)).some(
            (event) => event.kind === 'branch-abandoned' && event.noticeID === fork.noticeID,
          ),
        ).toBe(true)
      } finally {
        await fork.close()
      }
    } finally {
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test('retained candidate crypto requires its expected recorded envelope', async () => {
    const s = await sourceReplayFixture(mode)
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    try {
      const port = await open(s)
      const pending = await captured(port).restoreRecovery(s.record.candidate, s.record.requestKey)
      if (s.record.position === undefined) throw new Error('Missing confirmation position')
      decode.mockClear()
      const key = await pending.confirmationKey({
        position: s.record.position,
        commitDigest: s.record.digest,
      })
      expect(key).toHaveLength(32)
      expect(decode, 'live candidate continuation reaches the real decoder').toHaveBeenCalled()
      expect(
        await pending.confirmationKey({
          position: s.record.position,
          commitDigest: s.record.digest,
        }),
      ).toEqual(key)
      await s.f.device.groups.ports(s.key).control.apply(
        {
          putRejoin: { ...s.record, candidate: pending.serialize() },
        },
        crypto.randomUUID(),
      )
      expect(
        await pending.confirmationKey({
          position: s.record.position,
          commitDigest: s.record.digest,
        }),
      ).toEqual(key)
      expect(
        await pending.confirmationKey({
          position: s.record.position,
          commitDigest: s.record.digest,
        }),
      ).toEqual(key)
      const manual = s.f.manualRecovery()
      const authority = await manual.authoriseManualRecovery(s.key, {
        mode: 'resync',
        targetID: s.record.target.targetID,
        commitTopicID: s.record.target.topicID,
        allowOpenFork: false,
      })
      const recorded = (await s.f.device.groups.ports(s.key).control.load()).rejoin
      if (recorded === null || !('format' in recorded))
        throw new Error('Missing recorded candidate')
      await manual.manualRecoveryControl(authority.id).apply(
        {
          putRejoin: { ...recorded, trigger: 'manual', authorisationID: authority.id },
        },
        crypto.randomUUID(),
      )
      expect(
        await pending.confirmationKey({
          position: s.record.position,
          commitDigest: s.record.digest,
        }),
        'the live automatic candidate remains usable with an independent manual record',
      ).toEqual(key)
      const moved = new Uint8Array(s.record.candidate)
      moved[moved.length - 1] = (moved.at(-1) ?? 0) ^ 1
      await s.f.device.groups.ports(s.key).control.apply(
        {
          putRejoin: { ...s.record, candidate: moved },
        },
        crypto.randomUUID(),
      )
      if (s.record.position === undefined) throw new Error('Missing confirmation position')
      decode.mockClear()
      await expect(
        pending.confirmationKey({ position: s.record.position, commitDigest: s.record.digest }),
        'a retained facade cannot use the key after its saved candidate changes',
      ).rejects.toBeInstanceOf(RecoveryCandidateError)
      expect(
        decode,
        'expected candidate association is checked before decryption',
      ).not.toHaveBeenCalled()
    } finally {
      decode.mockRestore()
      await s.f.close()
    }
  })

  test('managed ledger replies resolve request references inside the owner', async () => {
    const s = await sourceReplayFixture(mode)
    try {
      const port = await open(s)
      const held = await port.createRecoveryRequest({ requestID: 'ledger-request' })
      const sealed = await port.sealLedger(held.request)
      const expected = await port.getLedger()
      expect(
        await port.openSealedLedger({
          sealed,
          requestID: 'ledger-request',
          requestKey: held.requestKey,
        }),
      ).toEqual(expected)
      const primitive = vi.spyOn(Mls, 'openSealedLedger')
      primitive.mockClear()
      await expect(
        port.openSealedLedger({ sealed, requestID: 'other-request', requestKey: held.requestKey }),
      ).rejects.toThrow()
      expect(
        primitive,
        'request association refuses before ledger HPKE opening',
      ).not.toHaveBeenCalled()
      primitive.mockRestore()
      port.releaseRecoveryRequest(held.requestKey)
    } finally {
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test.each(['id', 'target', 'id-and-target'] as const)(
    'retained candidate refuses replacement record before private work: %s',
    async (changed) => {
      const s = await sourceReplayFixture(mode)
      const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
      const restore = vi.spyOn(Mls, 'restoreGroup')
      try {
        const port = await open(s)
        const pending = await captured(port).restoreRecovery(
          s.record.candidate,
          s.record.requestKey,
        )
        if (s.record.position === undefined) throw new Error('Missing confirmation position')
        if (changed !== 'id-and-target')
          expect(
            await pending.confirmationKey({
              position: s.record.position,
              commitDigest: s.record.digest,
            }),
          ).toHaveLength(32)
        const replacement = {
          ...s.record,
          id: changed === 'target' ? s.record.id : 'replacement-record',
          target:
            changed === 'id'
              ? s.record.target
              : { ...s.record.target, targetID: 'replacement-hub', topicID: 'replacement-topic' },
        }
        await s.f.device.groups
          .ports(s.key)
          .control.apply({ putRejoin: replacement }, crypto.randomUUID())
        decode.mockClear()
        restore.mockClear()
        await expect(
          pending.confirmationKey({ position: s.record.position, commitDigest: s.record.digest }),
          'the retained facade refuses a replacement with the same reference and candidate',
        ).rejects.toBeInstanceOf(RecoveryCandidateError)
        expect(decode, 'record tuple is checked before candidate decoding').not.toHaveBeenCalled()
        expect(restore, 'record tuple is checked before private restoration').not.toHaveBeenCalled()
      } finally {
        vi.restoreAllMocks()
        await s.f.close()
      }
    },
  )

  test('retained candidate acceptance refuses a replacement before replay', async () => {
    const s = await sourceReplayFixture(mode)
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      if (!('sealCapture' in s.recovery)) throw new Error('Missing captured fixture')
      const pending = await captured(await open(s)).restoreRecovery(
        s.record.candidate,
        s.record.requestKey,
      )
      const replacement = { ...s.record, id: 'replacement-record' }
      await s.f.device.groups
        .ports(s.key)
        .control.apply({ putRejoin: replacement }, crypto.randomUUID())
      const source = await s.f.registry.recoverySource(s.key.groupID)
      decode.mockClear()
      restore.mockClear()
      await expect(
        pending.onAccepted(source, s.recovery.proof, createRecoverySwitchFactory(replacement)),
        'acceptance must validate the retained association before replay',
      ).rejects.toBeInstanceOf(RecoveryCandidateError)
      expect(decode, 'replacement acceptance cannot decode').not.toHaveBeenCalled()
      expect(restore, 'replacement acceptance cannot restore').not.toHaveBeenCalled()
      expect((await s.f.registry.recoverySource(s.key.groupID)).key).toEqual(s.key)
    } finally {
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test('live candidate pins its first committed record before any derivation', async () => {
    const s = await sourceReplayFixture(mode)
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      if (!('sealCapture' in s.recovery)) throw new Error('Missing captured fixture')
      const port = await open(s)
      const requestID = 'live-association'
      const held = await port.createRecoveryRequest({ requestID })
      const sealed = await s.recovery.sealCapture(held.request)
      const pending = await captured(port).applyRecovery(sealed, requestID, held.requestKey)
      if (pending === null || 'renewalRequired' in pending)
        throw new Error('Missing live candidate')
      const built = {
        ...capturedRecord(pending, held.request, held.requestKey, requestID),
        id: 'first-live-record',
      }
      const control = s.f.device.groups.ports(s.key).control
      await control.apply({ putRejoin: built }, crypto.randomUUID())
      await control.apply(
        { putRejoin: { ...built, id: 'replacement-record' } },
        crypto.randomUUID(),
      )
      decode.mockClear()
      restore.mockClear()
      await expect(
        pending.confirmationKey({ position: '001', commitDigest: built.digest }),
        'the first committed association must be pinned before the first derivation',
      ).rejects.toBeInstanceOf(RecoveryCandidateError)
      expect(decode, 'live replacement cannot decode').not.toHaveBeenCalled()
      expect(restore, 'live replacement cannot restore').not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test('retained candidates permit publication and confirmation record updates', async () => {
    const s = await sourceReplayFixture(mode)
    try {
      const control = s.f.device.groups.ports(s.key).control
      const built = {
        ...s.record,
        stage: 'built' as const,
        position: undefined,
        verdict: undefined,
        switchMutationID: null,
      }
      await control.apply({ putRejoin: built }, crypto.randomUUID())
      const port = await open(s)
      const pending = await captured(port).restoreRecovery(built.candidate, built.requestKey)
      if (s.record.position === undefined) throw new Error('Missing confirmation position')
      const key = await pending.confirmationKey({
        position: s.record.position,
        commitDigest: s.record.digest,
      })
      expect(key).toHaveLength(32)
      const published = {
        ...built,
        stage: 'published' as const,
        position: s.record.position,
        expectedHead: s.record.position,
        candidate: pending.serialize(),
      }
      await control.apply({ putRejoin: published }, crypto.randomUUID())
      expect(
        await pending.confirmationKey({
          position: s.record.position,
          commitDigest: s.record.digest,
        }),
      ).toEqual(key)
      await control.apply(
        { putRejoin: { ...s.record, candidate: pending.serialize() } },
        crypto.randomUUID(),
      )
      expect(
        await pending.confirmationKey({
          position: s.record.position,
          commitDigest: s.record.digest,
        }),
      ).toEqual(key)
    } finally {
      await s.f.close()
    }
  })

  test('new terminal ports dispose private in-flight requests without transactions', async () => {
    const s = await sourceReplayFixture(mode)
    try {
      const port = await open(s)
      const held = await port.createRecoveryRequest({ requestID: 'terminal-disposal' })
      const copy = new Uint8Array(held.requestKey)
      await s.entry.read(s.key.groupID, async (reads) => {
        expect(await Keys.recoveryRequestKey(reads, s.binding, copy)).toHaveLength(32)
      })
      await s.remove()
      const terminal = await open(s)
      const transactions = registryFixtureSourceDiagnostics(s.f).transactionCount()
      terminal.releaseRecoveryRequest(held.requestKey)
      expect(held.requestKey.every((v) => v === 0)).toBe(true)
      expect(registryFixtureSourceDiagnostics(s.f).transactionCount()).toBe(transactions)
      await expect(
        s.entry.read(s.key.groupID, (reads) => Keys.recoveryRequestKey(reads, s.binding, copy)),
        'terminal disposal removes the private flight entry, even though admission is closed',
      ).rejects.toBeInstanceOf(RecoveryCandidateError)
      await expect(
        terminal.createRecoveryRequest({ requestID: 'terminal-refused' }),
      ).rejects.toMatchObject({
        name: 'PeerRemovedError',
      })
    } finally {
      await s.f.close()
    }
  })

  test('released request references grant no further key authority', async () => {
    const s = await sourceReplayFixture(mode)
    try {
      const port = await open(s)
      expect(
        typeof port.releaseRecoveryRequest,
        'managed ports expose transaction-free release',
      ).toBe('function')
      const held = await port.createRecoveryRequest({ requestID: 'release-me' })
      const verdict = {
        groupID: s.key.groupID,
        requestID: 'release-me',
        position: 'position',
        commitDigest: 'digest',
        verdict: 'refused' as const,
        reason: 'policy' as const,
      }
      const sealed = await Mls.sealRecoveryVerdict({
        group: await s.f.restoreHostSender(s.key.groupID),
        identity: s.f.identity,
        request: new TextDecoder().decode(held.request),
        verdict,
      })
      expect(
        await port.openRecoveryVerdict({
          sealed,
          requestID: 'release-me',
          requestKey: held.requestKey,
        }),
        'live request opens its verdict',
      ).not.toBeNull()
      await expect(
        Mls.openRecoveryVerdictFromTrust({
          trust: recoveryTrustInputs(s.recovery.source.trust),
          sealed,
          requestID: 'release-me',
          requestKey: held.requestKey,
          options: s.f.environment.options,
        }),
        'the request producer reveals no HPKE private key',
      ).rejects.toThrow()
      const before = await s.f.inspectRows()
      const copy = new Uint8Array(held.requestKey)
      const transactions = registryFixtureSourceDiagnostics(s.f).transactionCount()
      port.releaseRecoveryRequest(held.requestKey)
      await flushReady()
      expect(
        registryFixtureSourceDiagnostics(s.f).transactionCount(),
        'release opens zero provider transactions',
      ).toBe(transactions)
      expect(held.requestKey.every((v) => v === 0)).toBe(true)
      expect(await s.f.inspectRows()).toEqual(before)
      const authenticate = vi.spyOn(Mls, 'openRecoveryVerdictFromTrust')
      authenticate.mockClear()
      await expect(
        port.openRecoveryVerdict({ sealed, requestID: 'release-me', requestKey: copy }),
      ).rejects.toThrow()
      expect(
        authenticate,
        'released reference reaches no private authentication',
      ).not.toHaveBeenCalled()
      authenticate.mockRestore()
      await s.f.device.groups
        .ports(s.key)
        .control.apply({ deleteRejoin: true }, crypto.randomUUID())
      expect((await s.f.inspectRows())['recovery-request']?.size).toBe(0)
      await expect(
        captured(port).restoreRecovery(s.record.candidate, s.record.requestKey),
      ).rejects.toThrow()
      await s.remove()
      expect(() => port.releaseRecoveryRequest(copy)).not.toThrow()
    } finally {
      await s.f.close()
    }
  })

  test('unrecorded references cannot become durable after their generation closes', async () => {
    const s = await sourceReplayFixture(mode)
    try {
      await s.f.device.groups
        .ports(s.key)
        .control.apply({ deleteRejoin: true }, crypto.randomUUID())
      const record = (await s.f.confirmedRecovery(s.key)).record
      s.source.control.invalidate(s.key, new DisplacedGroupHandleError('Closed generation'))
      await expect(
        s.f.device.groups.ports(s.key).control.apply({ putRejoin: record }, crypto.randomUUID()),
        'a stale in-flight reference cannot gain durable authority',
      ).rejects.toThrow()
      expect((await s.f.inspectRows())['recovery-request']?.size).toBe(0)
      const port = await open(s)
      port.releaseRecoveryRequest(record.requestKey)
    } finally {
      await s.f.close()
    }
  })

  test('completion after switch needs no recovery key resolution', async () => {
    const s = await sourceReplayFixture(mode)
    let f = s.f
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      const destination = await s.switchCandidate(await s.managed())
      f = await f.reopen()
      const port = createRecoveryContinuationPort({
        registry: f.registry,
        persistence: f.device.groups,
      })
      const lookup = vi.spyOn(Keys, 'recoveryRequestKey')
      decode.mockClear()
      restore.mockClear()
      lookup.mockClear()
      const continuation = await port.loadRecoveryContinuation(destination)
      expect(continuation).not.toBeNull()
      if (continuation === null) throw new Error('Missing continuation')
      await port.finishRecoveryContinuation({
        continuation,
        ledger: s.record.ledgerBefore,
        mutationID: crypto.randomUUID(),
      })
      expect(await port.loadRecoveryContinuation(destination)).toBeNull()
      expect(lookup, 'completion resolves no recovery request key').not.toHaveBeenCalled()
      expect((await f.inspectRows())['recovery-request']?.size).toBe(0)
      expect(decode, 'completion never decodes candidates').not.toHaveBeenCalled()
      expect(restore, 'completion never restores source state').not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
      await f.close()
    }
  })
})
