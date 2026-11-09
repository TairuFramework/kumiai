import { expect, test } from 'vitest'

import { encodeCommitFrame } from '../src/commit-frame.js'
import { publicControlSnapshot, type ReadyControlScope } from '../src/control-batch.js'
import { prepareControlOccurrence } from '../src/control-prepare.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { UnsupportedLedgerEntriesVersionError } from '../src/ledger-entries.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

test.each(['commit', 'entries-outer', 'entries-inner', 'malformed'] as const)(
  'buffered control distinguishes unsupported %s bytes from malformed input',
  async (kind) => {
    const mls = createMemoryGroupMLS()
    let snapshot = await mls.control().load()
    const source = await mls.readRecoverySource()
    const scope: ReadyControlScope = {
      source,
      control: () => snapshot,
      anchor: () => null,
      readEpoch: async () => mls.epoch(),
      isLedgerComplete: async () => true,
      readCommitHeader: async () => ({ epoch: mls.epoch(), committerDID: 'other' }),
      rosterEntries: async () => [],
      exportSecret: async () => {
        throw new Error('No export on refused bytes')
      },
      validation: { restoreValidation: async () => null },
      prepareOwn: async () => {
        throw new Error('No own commit')
      },
      prepareCommit: async ({ commit: _commit, context: options }) => {
        expect(options.sealedEntries).toEqual(new Uint8Array([255]))
        throw new UnsupportedLedgerEntriesVersionError()
      },
      consumeOwnOccurrence: async () => {
        throw new Error('No own commit')
      },
      stageControl(changes) {
        snapshot = { ...snapshot, ...changes }
      },
      stageAnchor() {
        throw new Error('No anchor')
      },
    }
    const inner = encodeCommitFrame({
      commit: new Uint8Array([1]),
      sealedEntries: new Uint8Array([255]),
    })
    if (kind === 'commit') inner[0] = 255
    const payload = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: kind === 'malformed' ? new Uint8Array() : inner,
    })
    const result = await prepareControlOccurrence({
      scope,
      page: {
        topicID: 'commits',
        generation: 0,
        after: null,
        result: {
          messages: [{ topicID: 'commits', sequenceID: '01', senderDID: 'other', payload }],
          head: '01',
          oldest: '01',
          gap: false,
        },
      },
      index: 0,
      localDID: 'local',
      ownCommitDigest: () => null,
      adoption: () => () => {
        throw new Error('No applied commit')
      },
      newID: () => crypto.randomUUID(),
    })
    expect(result.consumed).toBe(true)
    expect(snapshot.cursor?.position).toBe('01')
    expect(result.diagnostic?.kind).toBe(kind === 'malformed' ? undefined : 'unknown-version')
    expect(snapshot.strand).toBeNull()
    expect(snapshot.controlHold).toBeNull()
  },
)

test.each(['legacy', 'captured'] as const)(
  'public control projection removes private %s row fields and copies public data',
  async (kind) => {
    const mls = createMemoryGroupMLS()
    const snapshot = await mls.control().load()
    const marker = new TextEncoder().encode('private-row-marker')
    snapshot.outcomes = [
      {
        id: 'lost',
        opID: null,
        at: 1,
        kind: 'unknown',
        lostCommit: { kind: 'invite', journal: marker },
      },
    ]
    snapshot.rejoin = {
      id: 'rejoin',
      stage: 'built',
      publishID: 'publish',
      expectedHead: null,
      payload: new Uint8Array([1]),
      payloadDigest: 'digest',
      requestID: 'request',
      request: new Uint8Array([2]),
      requestKey: marker,
      candidate: marker,
      candidateIdentity: {
        ...mls.control().key,
        incarnation: 2,
        epoch: 1,
        authenticator: new Uint8Array([4]),
      },
      source: { key: mls.control().key, epoch: 0, authenticator: new Uint8Array([3]), head: null },
      digest: 'commit',
      epochAfter: 1,
      ledgerBefore: [],
      conflictEpoch: null,
    }
    if (kind === 'captured')
      snapshot.rejoin = {
        ...snapshot.rejoin,
        format: 2,
        source: {
          key: mls.control().key,
          identity: null,
          stateVersion: 1,
          trust: { credential: marker },
          trustDigest: 'trust',
          lifetimeRevision: 1,
        },
        target: {
          targetID: 'hub',
          topicID: 'commits',
          groupInfoEpoch: 0,
          groupInfoAuthenticator: new Uint8Array([3]),
          captureHead: null,
        },
        captureHead: null,
        searchFrom: null,
        trigger: 'automatic',
        authorisationID: null,
        switchMutationID: null,
        destinationKey: null,
      }
    const projected = publicControlSnapshot(snapshot)
    expect(projected.rejoin).not.toHaveProperty('requestKey')
    expect(projected.rejoin).not.toHaveProperty('candidate')
    expect(projected.rejoin).not.toHaveProperty('source.trust')
    expect(projected.outcomes[0]).not.toHaveProperty('lostCommit.journal')
    expect(projected.rejoin?.id).toBe('rejoin')
    projected.rejoin?.payload.fill(99)
    expect(snapshot.rejoin.payload).toEqual(new Uint8Array([1]))
    if (process.env.TYPE_TEST_ONLY === '1') {
      // @ts-expect-error Private journals are absent from public snapshots.
      projected.commitOnce?.journal
      // @ts-expect-error Recovery candidates remain private.
      projected.rejoin?.candidate
      // @ts-expect-error Recovery request keys remain private.
      projected.rejoin?.requestKey
      const lost = projected.outcomes[0]
      if (lost?.kind === 'unknown') {
        // @ts-expect-error Lost-commit journals remain private.
        lost.lostCommit?.journal
      }
    }
  },
)
