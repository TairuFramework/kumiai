import { fromUTF, toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import { digestAppliedCommit } from '../src/classify.js'
import type { RecoveryRecord } from '../src/recovery-journal.js'
import {
  decodeOwedIntent,
  encodeOwedIntent,
  encodeRecoveryAttempt,
  openRecoveryRecord,
  type RecoveryAttempt,
  RecoveryRecordError,
  recoveryIdentity,
} from '../src/recovery-record.js'

const attempt: RecoveryAttempt = {
  expectedHead: null,
  commit: new Uint8Array([255, 0]),
  epoch: 2,
  requestID: 'request',
  request: new Uint8Array([3]),
  freshIn: null,
  delegated: null,
}

function record(): RecoveryRecord {
  return {
    publishID: 'publication',
    identity: recoveryIdentity(attempt.commit),
    content: encodeRecoveryAttempt(attempt),
    position: null,
    fingerprint: null,
    abandoned: false,
  }
}

function json(value: unknown): Uint8Array {
  return new Uint8Array([1, ...fromUTF(JSON.stringify(value))])
}

function refused(value: RecoveryRecord): void {
  try {
    openRecoveryRecord(value)
    expect.fail('Expected refusal')
  } catch (error) {
    expect(error).toBeInstanceOf(RecoveryRecordError)
    expect(error).toMatchObject({
      publishID: typeof value.publishID === 'string' ? value.publishID : null,
      cause: expect.anything(),
    })
  }
}

test.each([
  null,
  {
    chainID: 'chain',
    parent: 'parent',
    child: 'child',
    rotation: new Uint8Array([255]),
    delegation: new Uint8Array([128]),
    notAfter: 600,
  },
])('an attempt round trips with delegated bytes %s', (delegated) => {
  const value = { ...attempt, delegated }
  expect(
    openRecoveryRecord({ ...record(), content: encodeRecoveryAttempt(value) }).attempt,
  ).toEqual(value)
})

test('an unknown version is refused with the publishID', () =>
  refused({ ...record(), content: new Uint8Array([2]) }))
test('a record whose identity is not its commit digest is refused', () =>
  refused({ ...record(), identity: new Uint8Array(32) }))

const content = { ...attempt, commit: '_wA', request: 'Aw' }
for (const field of Object.keys(content)) {
  test(`a missing or mistyped content field is refused: ${field}`, () => {
    const missing: Record<string, unknown> = { ...content }
    delete missing[field]
    refused({ ...record(), content: json(missing) })
    refused({ ...record(), content: json({ ...content, [field]: [] }) })
  })
}
test.each([
  { ...content, extra: true },
  { ...content, epoch: -1 },
  { ...content, epoch: 1.5 },
  { ...content, commit: '!!!' },
  { ...content, commit: '_wA=' },
])('invalid content is refused: %s', (value) => refused({ ...record(), content: json(value) }))

test.each([
  { publishID: 3 },
  { publishID: '' },
  { identity: 'digest' },
  { identity: new Uint8Array(31) },
  { content: 'content' },
  { position: 3 },
  { position: '' },
  { fingerprint: 'fingerprint' },
  { fingerprint: new Uint8Array(31) },
  { abandoned: null },
  { fingerprint: new Uint8Array(32) },
  { abandoned: true },
])('a malformed envelope is refused: %s', (change) =>
  refused({ ...record(), ...change } as RecoveryRecord),
)

test.each([
  null,
  {
    publishID: 'publication',
    attemptID: 'attempt',
    trigger: 'automatic' as const,
    entries: ['entry'],
  },
])('an intent round trips with bootstrap entries %s', (awaitingBootstrap) => {
  const intent = { owed: ['owed'], inFlight: ['flight'], awaitingBootstrap }
  expect(decodeOwedIntent(encodeOwedIntent(intent))).toEqual(intent)
})
test('an unknown intent version is refused', () => {
  expect(() => decodeOwedIntent(new Uint8Array([2]))).toThrow(RecoveryRecordError)
  try {
    decodeOwedIntent(new Uint8Array([2]))
  } catch (error) {
    expect(error).toMatchObject({ publishID: null })
  }
})

const delegated = {
  chainID: 'chain',
  parent: 'parent',
  child: 'child',
  rotation: '_w',
  delegation: 'gA',
  notAfter: 600,
}
for (const field of Object.keys(delegated)) {
  test(`missing or mistyped delegated field is refused: ${field}`, () => {
    const missing: Record<string, unknown> = { ...delegated }
    delete missing[field]
    refused({ ...record(), content: json({ ...content, delegated: missing }) })
    refused({
      ...record(),
      content: json({ ...content, delegated: { ...delegated, [field]: [] } }),
    })
  })
}
test.each([
  { ...delegated, extra: true },
  { ...delegated, notAfter: -1 },
  { ...delegated, notAfter: 1.5 },
  { ...delegated, rotation: '!' },
  { ...delegated, delegation: 'gB' },
])('invalid delegated content is refused: %s', (value) =>
  refused({ ...record(), content: json({ ...content, delegated: value }) }),
)

test.each([
  {},
  { owed: [], awaitingBootstrap: null, extra: true },
  { owed: [1], awaitingBootstrap: null },
  { owed: [], awaitingBootstrap: null, inFlight: null },
  { owed: [], awaitingBootstrap: {} },
  {
    owed: [],
    awaitingBootstrap: { publishID: 'p', attemptID: 'a', trigger: 'invalid', entries: [] },
  },
])('malformed intent is refused: %s', (value) => {
  expect(() => decodeOwedIntent(json(value))).toThrow(RecoveryRecordError)
})

test('an intent without in-flight entries round trips', () => {
  const intent = { owed: [], awaitingBootstrap: null }
  expect(decodeOwedIntent(encodeOwedIntent(intent))).toEqual(intent)
})

test('the recovery identity is the raw commit digest', () => {
  const identity = recoveryIdentity(attempt.commit)
  expect(identity).toHaveLength(32)
  expect(toB64U(identity)).toBe(digestAppliedCommit(attempt.commit))
})
