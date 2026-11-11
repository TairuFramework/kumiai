import { randomIdentity } from '@kokuin/token'
import { decodeClientState, encodeClientState, encodeGroupAnchor } from '@kumiai/mls'
import { asLogPosition, encodeCommitFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '@kumiai/rpc'
import { testCommitOnceConformance } from '@kumiai/rpc-conformance'
import { expect, test } from 'vitest'

import { testControlCrashBoundaries } from './fixtures/control-crash.js'
import { buildRealUnavailableCommit, createRealGroup } from './fixtures/real-group.js'
import {
  createControlCrashHarness,
  runControlProofConflict,
  runControlSlotGuards,
} from './fixtures/storage-persistence.js'
import { makeStorageSeed } from './fixtures/storage-seed.js'

const { tagMemoryCommit } = (await import(
  new URL('../../rpc/test/fixtures/memory-group-mls.ts', import.meta.url).href
)) as {
  tagMemoryCommit(commit: Uint8Array, authenticator: Uint8Array): Uint8Array
}

for (const mode of ['double', 'real-mls'] as const) {
  testControlCrashBoundaries(mode)
  for (const ownership of ['supplied', 'absent'] as const) {
    testCommitOnceConformance({
      label: `sealed provider: ${mode} / ownership context ${ownership}`,
      scenarios: ['ownership-conflict', 'slot-guards'],
      run: (scenario) =>
        scenario === 'slot-guards'
          ? runControlSlotGuards(mode, ownership)
          : runControlProofConflict(mode, 'built', ownership),
    })
  }
  test(`delivered missing proposal skips before own installation without Welcome (${mode})`, async () => {
    const real = mode === 'real-mls' ? await createRealGroup(3, 'control-crash') : undefined
    const seed =
      real === undefined
        ? undefined
        : await makeStorageSeed({ id: 'control-crash', incarnation: 1, epoch: 3, mode })
    if (seed !== undefined && real !== undefined) {
      const handle = real.committer.handle
      seed.confirmedTranscriptHash = handle.state.groupContext.confirmedTranscriptHash.slice()
      seed.state = {
        ...seed.state,
        state: encodeClientState(handle.state),
        epochAuthenticator: handle.state.keySchedule.epochAuthenticator,
        credential: handle.credential,
        ledger: handle.ledgerTokens,
      }
      seed.trust = {
        ...seed.trust,
        genesisAnchor: encodeGroupAnchor(handle.anchor),
        installed: {
          ...seed.key,
          epoch: 3,
          authenticator: handle.state.keySchedule.epochAuthenticator,
        },
        signerTree: handle.state.ratchetTree,
        registry: handle.registry,
        credential: handle.credential,
        ledger: handle.ledgerTokens,
        spentEpochAuthenticators: [handle.state.keySchedule.epochAuthenticator],
      }
    }
    const h = await createControlCrashHarness(mode, seed)
    try {
      await h.peer.resync()
      const built = await h.build()
      expect(await h.saveBuilt(built.intent, built.slot, built.expected, 'built')).toBe('saved')
      const competitor = real?.members[0]
      if (real !== undefined && competitor === undefined) throw new Error('Missing competitor')
      const before = await h.groups.loadState(h.key)
      if (before === null || before.deleted) throw new Error('Missing source state')
      const commit =
        real === undefined || competitor === undefined
          ? tagMemoryCommit(
              new TextEncoder().encode(
                JSON.stringify({
                  epoch: 3,
                  committerDID: randomIdentity().id,
                  entryIDs: [],
                  missingProposal: true,
                }),
              ),
              before.epochAuthenticator,
            )
          : await buildRealUnavailableCommit({
              ...real,
              committer: competitor,
              members: [real.committer],
            })
      const topicID = await h.topic()
      const prefixPayload = encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
      })
      const prefix = await h.hub.publish({
        senderDID: h.localDID,
        topicID,
        retain: 'log',
        payload: prefixPayload,
      })
      await h.hub.publish({
        senderDID: h.localDID,
        topicID,
        retain: 'log',
        payload: built.slot.payload,
        publishID: built.slot.publishID,
      })
      await h.controlWalk.walkCommits()
      const saved = await h.control.load()
      expect(h.observations.ownAdoptions).toBe(1)
      expect(saved.controlHold).toBeNull()
      expect(saved.strand).toBeNull()
      expect(saved.commitOnce).toBeNull()
      expect(saved.applied).toMatchObject([{ epoch: built.slot.epoch, opID: built.slot.opID }])
      expect(saved.welcomes).toEqual([])
      expect(saved.outcomes).toContainEqual(
        expect.objectContaining({ opID: built.slot.opID, kind: 'unknown' }),
      )
      expect(await h.groups.loadState(h.key)).toMatchObject({
        epoch: before.epoch + 1,
      })
      expect(h.observations.welcomeDeliveries).toBe(0)
      const validation = await h.validation.restoreValidation(built.slot)
      expect(
        await validation?.validateFrame(
          {
            position: asLogPosition(prefix.sequenceID),
            payload: prefixPayload,
            senderDID: h.localDID,
          },
          built.slot,
        ),
      ).toEqual({ kind: 'unavailable', reason: 'missing-proposal' })
    } finally {
      await h.fixture.close()
    }
  })
}

test('double control builds and reconstructs independent memory MLS state', async () => {
  const h = await createControlCrashHarness('double')
  try {
    const stored = await h.groups.loadState(h.key)
    if (stored === null || stored.deleted || stored.state === null) throw new Error('Missing state')
    const state = decodeClientState(stored.state)
    if (state === undefined) throw new Error('Invalid state')
    expect(new TextDecoder().decode(state.confirmationTag)).toMatch(/^\{"epoch":3,"slots":/)
    const built = await h.build()
    const { decodeControlJournal } = await import('../src/control-journal.js')
    const candidate = decodeClientState(decodeControlJournal(built.slot.journal).candidate)
    if (candidate === undefined) throw new Error('Invalid candidate')
    expect(JSON.parse(new TextDecoder().decode(candidate.confirmationTag))).toMatchObject({
      epoch: 4,
    })
    await h.saveBuilt(built.intent, built.slot, built.expected, 'built')
    const reopened = await h.reopen()
    expect((await reopened.control.load()).commitOnce).toEqual(built.slot)
  } finally {
    await h.fixture.close()
  }
})
