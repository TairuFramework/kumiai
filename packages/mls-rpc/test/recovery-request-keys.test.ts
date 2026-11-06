import * as Mls from '@kumiai/mls'
import type { GroupMLS } from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { createLedgerEntrySlot } from '../src/mls.js'
import { DisplacedGroupHandleError } from '../src/persistence-errors.js'
import * as Codec from '../src/recovery-codec.js'
import { RecoveryCandidateError } from '../src/recovery-codec.js'
import * as Keys from '../src/recovery-request-keys.js'
import { createRecoveryContinuationPort } from '../src/registry/continuation.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { recoveryTrustInputs } from '../src/registry/trust.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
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
        await port.openRecoveryVerdict(s.record.verdict, s.record.requestID, s.record.requestKey),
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
      const forkRequest = await port.createRecoveryRequest('fork-route')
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
      const key = await pending.confirmationKey(s.record.position, s.record.digest)
      expect(key).toHaveLength(32)
      expect(decode, 'live candidate continuation reaches the real decoder').toHaveBeenCalled()
      expect(await pending.confirmationKey(s.record.position, s.record.digest)).toEqual(key)
      await s.f.device.groups.ports(s.key).control.apply(
        {
          putRejoin: { ...s.record, candidate: pending.serialize() },
        },
        crypto.randomUUID(),
      )
      expect(await pending.confirmationKey(s.record.position, s.record.digest)).toEqual(key)
      expect(await pending.confirmationKey(s.record.position, s.record.digest)).toEqual(key)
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
        await pending.confirmationKey(s.record.position, s.record.digest),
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
        pending.confirmationKey(s.record.position, s.record.digest),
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
      const held = await port.createRecoveryRequest('ledger-request')
      const sealed = await port.sealLedger(held.request)
      const expected = await port.getLedger()
      expect(await port.openSealedLedger(sealed, 'ledger-request', held.requestKey)).toEqual(
        expected,
      )
      const primitive = vi.spyOn(Mls, 'openSealedLedger')
      primitive.mockClear()
      await expect(
        port.openSealedLedger(sealed, 'other-request', held.requestKey),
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

  test('released request references grant no further key authority', async () => {
    const s = await sourceReplayFixture(mode)
    try {
      const port = await open(s)
      expect(
        typeof port.releaseRecoveryRequest,
        'managed ports expose transaction-free release',
      ).toBe('function')
      const held = await port.createRecoveryRequest('release-me')
      const verdict = {
        groupID: s.key.groupID,
        requestID: 'release-me',
        position: 'position',
        commitDigest: 'digest',
        verdict: 'refused' as const,
        reason: 'policy' as const,
      }
      const sealed = await Mls.sealRecoveryVerdict({
        group: await s.f.restoreCommittedSender(s.key.groupID),
        identity: s.f.identity,
        request: new TextDecoder().decode(held.request),
        verdict,
      })
      expect(
        await port.openRecoveryVerdict(sealed, 'release-me', held.requestKey),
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
      await expect(port.openRecoveryVerdict(sealed, 'release-me', copy)).rejects.toThrow()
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
