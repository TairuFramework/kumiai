import { toUTF } from '@sozai/codec'
import { expect, test } from 'vitest'

import { closeControlBuild } from '../src/control/slot.js'
import type { ControlSlot, Operation, StagedAdoption } from '../src/control/types.js'
import { asLogPosition } from '../src/cursor.js'
import { sealDeliveredEntries } from './fixtures/commits.js'
import { createMemoryHostDatabase } from './fixtures/host-db.js'
import {
  createMemoryGroupMLS,
  encodeMemoryControlJournal,
  memoryEntryID,
} from './fixtures/memory-group-mls.js'

test.each([false, true])(
  'competing rotation prevents own candidate settlement (restart %s)',
  async (restart) => {
    const groupID = `competing-adoption-${restart}`
    const hostDB = createMemoryHostDatabase()
    const options = { groupID, members: ['alice', 'bob'] }
    const alice = createMemoryGroupMLS({ ...options, localDID: 'alice' })
    let bob = createMemoryGroupMLS({ ...options, hostDB, localDID: 'bob' })
    await bob.persistInitialState()
    await bob.persistInitialState()
    const source = await bob.readRecoverySource()
    if (source.identity === null) throw new Error('Missing source identity')

    const before = bob.serializeState()
    const ownCommit = bob.buildCommit()
    bob.adopt(ownCommit)
    const candidate = bob.serializeState()
    const ownAuthenticator = bob.authenticator()
    bob.restoreState(before)
    const prepared = await saveCandidate(bob, source, before, candidate)
    const otherCommit = alice.buildCommit()
    expect(ownCommit).not.toEqual(otherCommit)
    const beforeCompetitor = await bob.control().load()
    await bob.processCommit({
      commit: otherCommit,
      context: {
        adoption: (staged) => ({
          mutationID: 'competitor',
          changes: {
            ...closeControlBuild(beforeCompetitor, { kind: 'lost' }, 1, 'lost'),
            putApplied: [
              {
                epoch: prepared.slot.epoch,
                digest: 'competitor',
                payloadDigest: 'competitor-payload',
                sequenceID: '002',
                opID: null,
                removed: false,
              },
            ],
            cursor: { position: asLogPosition('002'), epoch: staged.epochAfter },
          },
        }),
      },
    })
    const priorMutation = await bob.control().lastMutation()
    if (restart) {
      const saved = await hostDB.loadState(groupID)
      if (saved == null) throw new Error('missing saved state')
      bob = createMemoryGroupMLS({ ...options, hostDB, localDID: 'bob' })
      bob.restoreState(saved)
    }
    const current = bob.serializeState()
    const write = { mutationID: 'wrong-branch', changes: { deleteOperations: ['rotation'] } }
    expect(
      await bob.adoptOperation(
        prepared.slot.journal,
        { ...(await bob.readEvidence()).source, occurrence: prepared.proof },
        write,
      ),
    ).toBe('moved')
    expect(bob.authenticator()).not.toEqual(ownAuthenticator)
    expect(bob.serializeState()).toEqual(current)
    expect(await hostDB.loadState(groupID)).toEqual(current)
    expect(await hostDB.control(groupID, { groupID, incarnation: 1 }).lastMutation()).toBe(
      priorMutation,
    )
  },
)

test('own rotation identity survives installation and idempotent replay after restart', async () => {
  const groupID = 'rotation-replay'
  const hostDB = createMemoryHostDatabase()
  const options = { groupID, hostDB, localDID: 'bob', members: ['alice', 'bob'] }
  const bob = createMemoryGroupMLS(options)
  await bob.persistInitialState()
  const source = await bob.readRecoverySource()
  if (source.identity === null) throw new Error('Missing source identity')

  const before = bob.serializeState()
  bob.adopt(bob.buildCommit())
  const candidate = bob.serializeState()
  const authenticator = bob.authenticator()
  bob.restoreState(before)
  const prepared = await saveCandidate(bob, source, before, candidate)
  const write = {
    mutationID: 'own-branch',
    changes: {
      commitOnce: null,
      cursor: { position: asLogPosition('001'), epoch: source.identity.epoch + 1 },
      putOutcomes: [
        {
          id: 'landed',
          opID: 'rotation',
          at: 1,
          kind: 'landed' as const,
          position: asLogPosition('001'),
        },
      ],
      deleteOperations: ['rotation'],
      putApplied: [
        {
          epoch: source.identity.epoch,
          digest: 'own',
          payloadDigest: 'payload',
          sequenceID: '001',
          opID: 'rotation',
          removed: false,
        },
      ],
    },
  }
  expect(
    await bob.adoptOperation(
      prepared.slot.journal,
      { ...(await bob.readEvidence()).source, occurrence: prepared.proof },
      write,
    ),
  ).toBe('installed')
  const saved = await hostDB.loadState(groupID)
  if (saved == null) throw new Error('missing saved state')
  const restored = createMemoryGroupMLS(options)
  restored.restoreState(saved)
  expect(restored.authenticator()).toEqual(authenticator)
  expect(
    await restored.adoptOperation(
      prepared.slot.journal,
      { ...(await restored.readEvidence()).source, occurrence: prepared.proof },
      write,
    ),
  ).toBe('noop')
})

test.each([false, true])(
  'memory MLS co-commits staged state and control (removal %s)',
  async (removed) => {
    const hostDB = createMemoryHostDatabase()
    const groupID = `adoption-${removed}`
    const reader = createMemoryGroupMLS({
      groupID,
      hostDB,
      localDID: 'reader',
      members: ['admin', 'reader'],
    })
    const author = createMemoryGroupMLS({
      groupID,
      localDID: 'admin',
      members: ['admin', 'reader'],
    })
    const token = 'role:reader=member'
    const commit = author.buildCommit([token], { removes: removed ? ['reader'] : [] })
    const staged: Array<StagedAdoption> = []
    const mutationID = crypto.randomUUID()
    const result = await reader.processCommit({
      commit,
      context: {
        sealedEntries: await sealDeliveredEntries(reader.epoch(), [token]),
        adoption: (summary) => {
          expect(reader.epoch()).toBe(0)
          expect(reader.leaves()).toContain('reader')
          expect(reader.ledgerIDs()).toEqual([])
          staged.push(summary)
          return {
            mutationID,
            changes: { cursor: { position: asLogPosition('1'), epoch: summary.epochAfter } },
          }
        },
      },
    })
    const epochAfter = removed ? 0 : 1
    expect(result).toEqual({ applied: true, advanced: !removed, epochBefore: 0, epochAfter })
    expect(staged).toHaveLength(1)
    expect(staged[0]).toMatchObject({ epochAfter, removed })
    expect(staged[0]?.epochAuthenticator).toBeInstanceOf(Uint8Array)
    expect(reader.ledgerIDs()).toEqual([memoryEntryID(token)])
    const state = await hostDB.loadState(groupID)
    if (state == null) throw new Error('state was not saved')
    expect(JSON.parse(toUTF(state))).toMatchObject({ epoch: epochAfter })
    expect(await hostDB.control(groupID, { groupID, incarnation: 1 }).lastMutation()).toBe(
      mutationID,
    )
    expect((await hostDB.control(groupID, { groupID, incarnation: 1 }).load()).cursor).toEqual({
      position: '1',
      epoch: epochAfter,
    })
  },
)

test.each([false, true])(
  'memory MLS failed save leaves state and control unchanged (removal %s)',
  async (removed) => {
    const hostDB = createMemoryHostDatabase()
    const groupID = `adoption-failed-${removed}`
    const reader = createMemoryGroupMLS({
      groupID,
      hostDB,
      localDID: 'reader',
      members: ['admin', 'reader'],
    })
    const author = createMemoryGroupMLS({
      groupID,
      localDID: 'admin',
      members: ['admin', 'reader'],
    })
    const token = 'role:reader=member'
    const commit = author.buildCommit([token], { removes: removed ? ['reader'] : [] })
    hostDB.failNext('mid-save')
    const context = {
      sealedEntries: await sealDeliveredEntries(reader.epoch(), [token]),
      adoption: () => ({
        mutationID: crypto.randomUUID(),
        changes: { cursor: { position: asLogPosition('1'), epoch: 1 } },
      }),
    }
    await expect(reader.processCommit({ commit, context })).rejects.toThrow(
      'Injected transaction failure',
    )
    expect(reader.epoch()).toBe(0)
    expect(reader.leaves()).toEqual(['admin', 'reader'])
    expect(reader.ledgerIDs()).toEqual([])
    expect(reader.commits()).toBe(0)
    expect(await reader.getLedger()).toEqual([])
    expect(await hostDB.loadState(groupID)).toBeNull()
    expect(await hostDB.control(groupID, { groupID, incarnation: 1 }).lastMutation()).toBeNull()
    expect((await hostDB.control(groupID, { groupID, incarnation: 1 }).load()).cursor).toBeNull()
    // Resolved bodies must roll back too: retry still needs the frame's resolver.
    await expect(reader.processCommit({ commit, context: {} })).rejects.toThrow(
      /missing ledger entries/,
    )
    await expect(reader.processCommit({ commit, context })).resolves.toMatchObject({
      applied: true,
    })
  },
)

async function saveCandidate(
  bob: ReturnType<typeof createMemoryGroupMLS>,
  source: Awaited<ReturnType<typeof bob.readRecoverySource>>,
  before: Uint8Array,
  candidate: Uint8Array,
) {
  if (source.identity === null) throw new Error('Missing source identity')
  const op: Operation & { stage: 'intent' } = {
    id: 'rotation',
    kind: 'rotation',
    revokes: false,
    body: new Uint8Array(),
    seq: 1,
    enqueuedAt: 0,
    deadline: 30_000,
    stage: 'intent',
  }
  await bob.control().apply({ putOperations: [op] }, 'enqueue')
  const slot: ControlSlot = {
    opID: op.id,
    kind: op.kind,
    revokes: op.revokes,
    enqueuedAt: op.enqueuedAt,
    deadline: op.deadline,
    incarnation: 1,
    epoch: source.identity.epoch,
    authenticatorBefore: source.identity.authenticator,
    head: null,
    expectedHead: null,
    publishID: 'own',
    payload: new Uint8Array([1]),
    payloadDigest: 'payload',
    digest: 'own',
    bodies: [],
    welcome: null,
    journal: encodeMemoryControlJournal({ source, sourceState: before, candidate }),
  }
  expect(await bob.saveBuilt(op, slot, source, 'built')).toBe('saved')
  const proof = {
    source,
    coverage: 'complete' as const,
    position: asLogPosition('001'),
    payloadDigest: slot.payloadDigest,
  }
  return { slot, proof }
}
