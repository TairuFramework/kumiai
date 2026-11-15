import { encodeMultibase } from '@kokuin/token'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import { type AdmissionContext, EvictionRefused } from '../src/admission.js'
import * as rejoin from '../src/control/rejoin.js'
import * as slot from '../src/control/slot.js'
import { asLogPosition } from '../src/cursor.js'
import * as interim from '../src/interim-admission.js'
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
  test(`${kind} replacement refusal restores anchor and releases delivery`, async () => {
    const gate = admission()
    const hub = new FakeHub()
    const mls = createMemoryGroupMLS({
      groupID: 'replacement-refusal',
      localDID: 'alice',
      recoverySecret: secret,
      members: ['alice', 'bob'],
    })
    if (kind === 'legacy') Reflect.deleteProperty(mls, 'capturedRecovery')
    const member = makeMLSPeer(hub, 'alice', secret, {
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
    expect(await member.anchorStore.load()).toEqual(beforeAnchor)
    await member.peer.protocol('chat').dispatch('chat/changed', { data: { delivered: true } })
    gate.allow()
    if (adopt === undefined) throw new Error('Recovery did not reach adoption')
    await adopt()
    expect(member.mls.epoch()).toBe(confirmed.epochAfter)
    expect((await member.control.load()).rejoin?.stage).toBe('adopted')
  })
