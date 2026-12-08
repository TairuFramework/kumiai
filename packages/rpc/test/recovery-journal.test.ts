import { fromUTF, toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import { digestAppliedCommit } from '../src/classify.js'
import { encodeCommitFrame } from '../src/commit-frame.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import {
  classifyRecordSuccessor,
  drainedOwedIntent,
  mergeOwedIntent,
  type OwedEntriesIntent,
  recoveryAdoptionFingerprint,
  settleOwedIntent,
} from '../src/recovery-journal.js'

const commit = fromUTF('recovery commit')
const commitDigest = digestAppliedCommit(commit)

function message(sequenceID: string, bytes: Uint8Array = commit) {
  return {
    sequenceID,
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit: bytes, sealedEntries: new Uint8Array() }),
    }),
  }
}

test('the adoption fingerprint is stable, key-bound and not the key', () => {
  const key = new Uint8Array(32).fill(1)
  const fingerprint = recoveryAdoptionFingerprint(key)
  expect(recoveryAdoptionFingerprint(key)).toBe(fingerprint)
  expect(recoveryAdoptionFingerprint(new Uint8Array(32).fill(2))).not.toBe(fingerprint)
  expect(fingerprint).not.toContain(toB64U(key))
})

test('the first successor with the record digest is found', () => {
  expect(
    classifyRecordSuccessor({
      commitDigest,
      page: { messages: [message('000002')], gap: false, head: '000002', after: null },
    }),
  ).toEqual({ kind: 'found', position: '000002' })
})

test('another commit at the expected head proves nothing while the record follows it', () => {
  const log = [message('000001', fromUTF('another commit')), message('000002')]
  const after = '000001'
  expect(
    classifyRecordSuccessor({
      commitDigest,
      page: {
        messages: log.filter((entry) => entry.sequenceID > after),
        gap: false,
        head: '000002',
        after,
      },
    }),
  ).toEqual({ kind: 'found', position: '000002' })
})

test('a different first successor means the race was lost', () => {
  expect(
    classifyRecordSuccessor({
      commitDigest,
      page: {
        messages: [message('000002', fromUTF('another commit')), message('000003')],
        gap: false,
        head: '000003',
        after: '000001',
      },
    }),
  ).toEqual({ kind: 'lost', position: '000002' })
})

test('an empty fully covered page is absent and a gap is open', () => {
  for (const head of [null, '000002', '000001']) {
    expect(
      classifyRecordSuccessor({
        commitDigest,
        page: { messages: [], gap: false, head, after: '000002' },
      }),
    ).toEqual({ kind: 'absent' })
  }
  for (const messages of [[], [message('000002')]]) {
    expect(
      classifyRecordSuccessor({
        commitDigest,
        page: { messages, gap: true, head: '000002', after: null },
      }),
    ).toEqual({ kind: 'open' })
  }
  expect(
    classifyRecordSuccessor({
      commitDigest,
      page: { messages: [], gap: false, head: null, after: null },
    }),
  ).toEqual({ kind: 'absent' })
})

test('an undecodable first successor counts as lost', () => {
  const payloads = [
    new Uint8Array([255]),
    encodeHandshakeFrame({ kind: HANDSHAKE_KIND.commit, payload: new Uint8Array([255]) }),
    encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryRequest,
      payload: encodeCommitFrame({ commit, sealedEntries: new Uint8Array() }),
    }),
  ]
  for (const payload of payloads) {
    expect(
      classifyRecordSuccessor({
        commitDigest,
        page: {
          messages: [{ sequenceID: '000002', payload }, message('000003')],
          gap: false,
          head: '000003',
          after: '000001',
        },
      }),
    ).toEqual({ kind: 'lost', position: '000002' })
  }
})

test('merging an intent keeps owed entries and unions awaiting entries in order', () => {
  const current: OwedEntriesIntent = {
    owed: ['a'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'one',
      trigger: 'automatic',
      entries: ['x', 'y'],
    },
  }
  const awaiting = {
    publishID: 'recovery-a',
    attemptID: 'two',
    trigger: 'consumer' as const,
    entries: ['y', 'z'],
  }
  expect(mergeOwedIntent({ current, awaiting })).toEqual({
    owed: ['a'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'two',
      trigger: 'consumer',
      entries: ['x', 'y', 'z'],
    },
  })
  expect(mergeOwedIntent({ current: null, awaiting })).toEqual({
    owed: [],
    awaitingBootstrap: awaiting,
  })
  expect(mergeOwedIntent({ current: { owed: ['a'], awaitingBootstrap: null }, awaiting })).toEqual({
    owed: ['a'],
    awaitingBootstrap: awaiting,
  })
  expect(current.awaitingBootstrap?.entries).toEqual(['x', 'y'])
})

test('settling an intent appends owed entries and ends the bootstrap wait', () => {
  const current: OwedEntriesIntent = {
    owed: ['a', 'b'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'one',
      trigger: 'automatic',
      entries: ['x'],
    },
  }
  expect(settleOwedIntent({ current, owed: ['b', 'c', 'c'] })).toEqual({
    owed: ['a', 'b', 'c'],
    awaitingBootstrap: null,
  })
  expect(settleOwedIntent({ current: null, owed: ['b', 'b', 'c'] })).toEqual({
    owed: ['b', 'c'],
    awaitingBootstrap: null,
  })
  expect(current.owed).toEqual(['a', 'b'])
})

test('draining an intent keeps a pending bootstrap and otherwise completes it', () => {
  const awaitingBootstrap = {
    publishID: 'recovery-a',
    attemptID: 'one',
    trigger: 'automatic' as const,
    entries: ['x'],
  }
  expect(drainedOwedIntent({ owed: ['a'], awaitingBootstrap })).toEqual({
    owed: [],
    awaitingBootstrap,
  })
  expect(drainedOwedIntent({ owed: ['a'], awaitingBootstrap: null })).toBeNull()
  expect(drainedOwedIntent({ owed: [], awaitingBootstrap: null })).toBeNull()
})

test('an empty page whose head is past the expected head is open, not absent', () => {
  for (const after of ['000002', null]) {
    expect(
      classifyRecordSuccessor({
        commitDigest,
        page: { messages: [], gap: false, head: '000005', after },
      }),
    ).toEqual({ kind: 'open' })
  }
})
