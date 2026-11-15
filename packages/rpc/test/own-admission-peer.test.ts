import { encodeMultibase } from '@kokuin/token'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import { type AdmissionContext, EvictionRefused } from '../src/admission.js'
import * as rejoin from '../src/control/rejoin.js'
import * as slot from '../src/control/slot.js'
import { asLogPosition } from '../src/cursor.js'
import * as directed from '../src/directed.js'
import type { GroupTransaction } from '../src/handler-completion.js'
import * as interim from '../src/interim-admission.js'
import type * as EpochRuntime from '../src/peer-epoch.js'
import { commitTopic } from '../src/topic.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import {
  buildCapturedRejoinRecord,
  buildLedgerCommit,
  buildLegacyRejoinRecord,
  makeMLSPeer,
  seedBuiltOperation,
  type TestPeer,
} from './fixtures/peer.js'

const capturedEpoch = vi.hoisted(() => ({
  sealError: undefined as undefined | (() => Error | undefined),
  build: undefined as undefined | (() => Promise<void>),
  seal: undefined as
    | undefined
    | ReturnType<typeof EpochRuntime.createEpochRuntime>['sealForSegment'],
}))
vi.mock('../src/peer-epoch.js', async (original) => {
  const module = await original<typeof EpochRuntime>()
  return {
    ...module,
    createEpochRuntime: (
      params: Parameters<
        typeof module.createEpochRuntime<Record<never, never>, GroupTransaction>
      >[0],
    ) => {
      capturedEpoch.sealError = params.sealError
      const runtime = module.createEpochRuntime<Record<never, never>, GroupTransaction>(params)
      capturedEpoch.build = runtime.buildEpoch
      capturedEpoch.seal = runtime.sealForSegment
      return runtime
    },
  }
})

const secret = new Uint8Array(32).fill(83)
const peers: Array<TestPeer> = []
afterEach(async () => {
  await Promise.all(peers.map(({ peer }) => peer.dispose()))
  await Promise.all(peers.splice(0).map(({ peer }) => peer.drained()))
  vi.restoreAllMocks()
})
function admission() {
  let refuse = true
  const base = interim.createInterimAdmission()
  const context: AdmissionContext = {
    admit: vi.fn((report) => (refuse ? null : base.admit(report))),
    validate: base.validate,
  }
  vi.spyOn(interim, 'createInterimAdmission').mockReturnValue(context)
  return {
    context,
    allow: () => {
      refuse = false
    },
  }
}

test.each(['EvictionRefused', 'SubmissionFenceError'] as const)(
  'portable fence abort clears anchor.pending (%s)',
  async (name) => {
    const gate = admission()
    const hub = new FakeHub()
    const member = makeMLSPeer(hub, 'alice', secret, {
      mls: createMemoryGroupMLS({
        groupID: 'portable-fence-abort',
        localDID: 'alice',
        recoverySecret: secret,
        epoch: 2,
        members: ['alice', 'bob'],
        retainKeysForEpochs: 0,
      }),
    })
    peers.push(member)
    await member.peer.replay()
    const built = await seedBuiltOperation(member, buildLedgerCommit(member, []))
    await hub.publish({
      topicID: commitTopic(secret),
      senderDID: 'alice',
      payload: built.slot.payload,
      retain: 'log',
    })
    const before = await member.anchorStore.load()
    const beforeState = await member.database.loadState(member.control.key.groupID)
    let refuse = true
    let validations = 0
    let sealed = false
    let sealing: Promise<void> | undefined
    member.database.bindTransactions(async (_groupID, work) =>
      work(async (_record, publish, context) => {
        if (context !== undefined) {
          validations++
          if (refuse) {
            if (sealing === undefined) {
              if (capturedEpoch.seal === undefined) throw new Error('Missing ephemeral seal')
              sealing = capturedEpoch.seal('chat', new Uint8Array([1])).then(() => {
                sealed = true
              })
              void sealing.catch(() => {})
              expect(sealed, 'seal waits behind the tentative anchor').toBe(false)
            }
            if (name === 'SubmissionFenceError') {
              // A portable provider rejects synchronously at its atomic write boundary.
              const error = new Error('Submission fence refused')
              error.name = name
              throw error
            }
            const validate = gate.context.validate
            gate.context.validate = () => false
            try {
              context.fence()
            } finally {
              gate.context.validate = validate
            }
          } else context.fence()
        }
        publish()
      }),
    )
    gate.allow()
    const result = await member.controlWalk.walkCommits().catch((error: unknown) => error)
    if (name === 'SubmissionFenceError') expect(result).toMatchObject({ name })
    else expect(result).toBe(false)
    expect(validations).toBeGreaterThan(0)
    expect(await member.database.loadState(member.control.key.groupID)).toEqual(beforeState)
    expect((await member.anchorStore.load())?.pending).toBeUndefined()
    expect(await member.anchorStore.load()).toEqual(before)
    expect(capturedEpoch.sealError?.()).toBeUndefined()
    if (capturedEpoch.seal === undefined) throw new Error('Missing ephemeral seal')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(sealed, 'known-unlanded abort releases the seal barrier').toBe(true)
    await sealing
    await capturedEpoch.seal('chat', new Uint8Array([1]))
    refuse = false
    expect(await member.controlWalk.walkCommits()).toBe(true)
    expect(member.mls.epoch()).toBe(3)
    expect((await member.control.load()).commitOnce).toBeNull()
  },
)

for (const route of ['own walk', 'operation adoption'] as const)
  for (const thrown of [false, true])
    test(`${route} refusal restores anchor and releases delivery (throws=${thrown})`, async () => {
      const gate = admission()
      const hub = new FakeHub()
      const mls = createMemoryGroupMLS({
        groupID: 'own-refusal',
        localDID: 'alice',
        recoverySecret: secret,
        members: ['alice', 'bob'],
        epoch: 2,
        retainKeysForEpochs: 0,
      })
      const results: Array<unknown> = []
      const peerResults: Array<unknown> = []
      const consume = slot.consumeOwnOccurrence
      let captured: Parameters<typeof consume> | undefined
      vi.spyOn(slot, 'consumeOwnOccurrence').mockImplementation(async (...args) => {
        const adopt = args[0].adoption.adopt
        args[0].adoption = {
          adopt: async (...input) => {
            try {
              const result = await adopt(...input)
              peerResults.push(result)
              return result
            } catch (error) {
              peerResults.push(error)
              throw error
            }
          },
        }
        captured = args
        if (route === 'operation adoption') return 'unavailable'
        const result = await consume(...args)
        results.push(result)
        return result
      })
      const member = makeMLSPeer(hub, 'alice', secret, {
        mls,
        adopt: async (...args) => {
          const result = await mls.adoptOperation(...args)
          if (thrown && typeof result === 'object')
            throw new EvictionRefused(result.prerequisite.report)
          return result
        },
      })
      peers.push(member)
      await member.peer.replay()
      const built = await seedBuiltOperation(member, buildLedgerCommit(member, []))
      await hub.publish({
        topicID: commitTopic(secret),
        senderDID: 'alice',
        payload: built.slot.payload,
        retain: 'log',
      })
      const beforeControl = await member.control.load()
      const beforeAnchor = await member.anchorStore.load()
      expect(await member.controlWalk.walkCommits().catch((error: unknown) => error)).toBe(false)
      if (route === 'operation adoption') {
        if (captured === undefined) throw new Error('Own walk did not reach adoption')
        results.push(await consume(...captured).catch((error: unknown) => error))
      }
      expect(results).toContainEqual(
        expect.objectContaining({
          prerequisite: { kind: 'app-drain', report: expect.objectContaining({ path: 'own' }) },
        }),
      )
      expect(peerResults).toContainEqual(
        expect.objectContaining({
          prerequisite: { kind: 'app-drain', report: expect.objectContaining({ path: 'own' }) },
        }),
      )
      expect(peerResults.some((value) => value instanceof Error)).toBe(false)
      expect(await member.control.load()).toEqual(beforeControl)
      expect(await member.anchorStore.load()).toEqual(beforeAnchor)
      await member.peer.protocol('chat').dispatch('chat/changed', { data: { delivered: true } })
      gate.allow()
      if (route === 'operation adoption') {
        if (captured === undefined) throw new Error('Missing captured adoption')
        expect(await consume(...captured)).toBe('installed')
      } else {
        expect(await member.controlWalk.walkCommits()).toBe(true)
      }
      expect(member.mls.epoch()).toBe(3)
      expect((await member.control.load()).commitOnce).toBeNull()
    })

for (const kind of ['legacy', 'captured'] as const)
  for (const anchorState of ['ready', 'recovery-required', 'restore-failed'] as const)
    test(`${kind} replacement refusal preserves anchor safety (${anchorState})`, async () => {
      let sealReply:
        | Parameters<typeof directed.createUnroutedTagResponder>[0]['sealReply']
        | undefined
      const createResponder = directed.createUnroutedTagResponder
      vi.spyOn(directed, 'createUnroutedTagResponder').mockImplementation((params) => {
        sealReply = params.sealReply
        return createResponder(params)
      })
      const gate = admission()
      const hub = new FakeHub()
      const mls = createMemoryGroupMLS({
        groupID: 'replacement-refusal',
        localDID: 'alice',
        recoverySecret: secret,
        members: ['alice', 'bob'],
      })
      if (kind === 'legacy') Reflect.deleteProperty(mls, 'capturedRecovery')
      let member = makeMLSPeer(hub, 'alice', secret, {
        mls,
        members: ['alice', 'bob'],
        recovery: { deadlineMs: 10_000, timeoutMs: 1000, getDelayMs: () => 0 },
      })
      peers.push(member)
      await member.peer.replay()
      const record =
        kind === 'legacy'
          ? await buildLegacyRejoinRecord(member)
          : await buildCapturedRejoinRecord(member.mls, null)
      const confirmed = {
        ...record,
        stage: 'confirmed' as const,
        position: asLogPosition('000000000001'),
        verdict: new Uint8Array([1]),
        ...('format' in record ? { switchMutationID: 'replacement-write' } : {}),
      }
      if ('format' in confirmed) {
        const port = member.mls.capturedRecovery
        if (port === undefined) throw new Error('Missing captured recovery')
        const pending = await port.restoreRecovery(confirmed.candidate, confirmed.requestKey)
        const key = await pending.confirmationKey({
          position: confirmed.position,
          commitDigest: confirmed.digest,
        })
        const responder = createMemoryGroupMLS({
          groupID: 'replacement-refusal',
          localDID: 'bob',
          recoverySecret: secret,
          members: ['alice', 'bob'],
        })
        confirmed.verdict = new Uint8Array(
          await responder.sealRecoveryVerdict({
            request: confirmed.request,
            verdict: {
              groupID: 'replacement-refusal',
              requestID: confirmed.requestID,
              position: confirmed.position,
              commitDigest: confirmed.digest,
              verdict: 'confirmed',
              epoch: confirmed.epochAfter,
              tag: encodeMultibase(hmac(sha256, key, fromUTF(confirmed.requestID))),
            },
          }),
        )
        confirmed.candidate = pending.serialize()
      }
      await member.control.apply({ putRejoin: confirmed }, 'confirmed')
      const results: Array<unknown> = []
      // Drive the peer's adoption closure directly, keeping the confirmed record fixed.
      let adopt: (() => Promise<unknown>) | undefined
      if (kind === 'legacy')
        vi.spyOn(rejoin, 'stepLegacyRejoin').mockImplementation(async (deps, saved) => {
          adopt = () =>
            deps.adopt(saved, () => ({
              mutationID: 'legacy-write',
              anchorLanded: saved.digest,
              changes: { putRejoin: { ...saved, stage: 'adopted' } },
            }))
          results.push(await adopt())
          return { ...saved, stage: 'refused', refusal: 'binding' }
        })
      else
        vi.spyOn(rejoin, 'stepRejoin').mockImplementation(async (deps, saved) => {
          adopt = () =>
            deps.adopt(saved, () => {
              throw new Error('Peer owns captured write')
            })
          results.push(await adopt())
          return saved
        })
      if (anchorState === 'recovery-required') {
        await member.peer.dispose()
        await member.peer.drained()
        const saved = await member.anchorStore.load()
        if (saved === null) throw new Error('Missing anchor')
        await member.anchorStore.save({
          ...saved,
          pending: {
            epochBefore: 0,
            epochAfter: 1 + member.mls.epoch(),
            rosterBefore: ['alice', 'bob'],
            forced: true,
            advance: 'lost-anchor-rotation',
            landed: true,
          },
        })
        member = makeMLSPeer(hub, 'alice', secret, { mls, restartOf: member })
        peers.push(member)
        await member.peer.replay()
        // Startup with a captured recovery leaves runtimes unbuilt; exercise their real seal callbacks.
        if (kind === 'captured') await capturedEpoch.build?.()
      }
      let restoreFails = anchorState === 'restore-failed'
      const save = member.anchorStore.save
      vi.spyOn(member.anchorStore, 'save').mockImplementation(async (value) => {
        if (restoreFails && value.pending === undefined) throw new Error('anchor restore failed')
        await save(value)
      })
      const beforeControl = await member.control.load()
      const beforeAnchor = await member.anchorStore.load()
      expect(await member.peer.recover().catch((error: unknown) => error)).toMatchObject({
        advanced: false,
      })
      expect(results).toContainEqual(
        expect.objectContaining({
          prerequisite: {
            kind: 'app-drain',
            report: expect.objectContaining({ path: 'replacement' }),
          },
        }),
      )
      expect(await member.control.load()).toEqual(beforeControl)
      if (anchorState === 'ready') {
        expect(await member.anchorStore.load()).toEqual(beforeAnchor)
        await member.peer.protocol('chat').dispatch('chat/changed', { data: { delivered: true } })
      } else {
        const message =
          anchorState === 'recovery-required'
            ? 'app anchor requires confirmed recovery'
            : 'app anchor unavailable after failed epoch advance'
        // Check the real peer latch first, so a missing error fails without waiting on its barrier.
        expect(capturedEpoch.sealError?.()?.message).toBe(message)
        if (capturedEpoch.seal === undefined) throw new Error('Missing ephemeral seal')
        await expect(capturedEpoch.seal('chat', new Uint8Array([1]))).rejects.toThrow(message)
        if (sealReply === undefined) throw new Error('Missing directed seal')
        await expect(sealReply('bob', new Uint8Array([1]))).rejects.toThrow(message)
        if (anchorState === 'restore-failed')
          expect((await member.anchorStore.load())?.pending).toBeDefined()
      }
      restoreFails = false
      gate.allow()
      if (adopt === undefined) throw new Error('Recovery did not reach adoption')
      await adopt()
      expect(member.mls.epoch()).toBe(confirmed.epochAfter)
      expect((await member.control.load()).rejoin?.stage).toBe('adopted')
      expect(capturedEpoch.sealError?.()).toBeUndefined()
      if (capturedEpoch.seal === undefined) throw new Error('Missing ephemeral seal')
      await capturedEpoch.seal('chat', new Uint8Array([1]))
      if (sealReply === undefined) throw new Error('Missing directed seal')
      await sealReply('bob', new Uint8Array([1]))
    })
