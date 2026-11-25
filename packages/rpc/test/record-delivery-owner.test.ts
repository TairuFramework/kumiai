import { describe, expect, onTestFinished, test, vi } from 'vitest'

import type { GroupKey } from '../src/control/types.js'
import type { PendingAppFrame } from '../src/crypto.js'
import {
  type AttemptToken,
  createRecordDeliveryOwner,
  type DeliveryEvent,
  deliveryFailureFingerprint,
  type FinishDebt,
  type RecordDeliveryOwner,
} from '../src/record-delivery-owner.js'

const key: GroupKey = { groupID: 'group', incarnation: 1 }
function record(id = 'one', protocol = 'chat'): PendingAppFrame {
  return {
    frame: { ...key, id, protocol, topicID: 'topic', segment: 1, position: id, procedure: 'event' },
    payload: new Uint8Array([1]),
    senderDID: 'did:key:sender',
    epoch: 1,
    idempotencyKey: id,
  }
}
function state(owner: RecordDeliveryOwner, id = 'one') {
  const value = owner.snapshot().records.find((entry) => entry.id === id)
  if (!value) throw new Error(`Missing ${id}`)
  return value
}
function dispatch(owner: RecordDeliveryOwner): AttemptToken {
  const token = owner.beginDispatch('one', () => true)
  if (!token) throw new Error('Dispatch refused')
  return token
}
function debt(): FinishDebt {
  return {
    key,
    id: 'one',
    topicID: 'topic',
    record: record(),
    coverage: [
      {
        key: { ...key },
        topicID: 'topic',
        generation: 1,
        previous: null,
        through: 'one',
        prefix: [{ frame: { ...record().frame }, state: 'completed' }],
      },
    ],
    sourceGeneration: null,
  }
}
function committed(owner: RecordDeliveryOwner) {
  owner.completionCommitted({ key, ids: ['one'], writeVersion: 1 }, [debt()])
}
function scan(owner: RecordDeliveryOwner, pending: Array<PendingAppFrame> = []) {
  owner.reconcile({
    protocol: 'chat',
    read: owner.snapshot().revision,
    writeVersion: 2,
    pending,
    absent: [],
  })
}
const capture = (promise: Promise<void>) =>
  promise.then(
    () => ({ resolved: true }),
    (error: unknown) => ({ error }),
  )

describe('record delivery owner', () => {
  test('settlement retains only payload-free tombstones and rejects late work', () => {
    const writes = vi.spyOn(Map.prototype, 'set')
    onTestFinished(() => writes.mockRestore())
    const owner = createRecordDeliveryOwner(key)
    for (let index = 0; index < 100; index++) {
      const row = record(String(index))
      owner.register(row)
      const attempt = owner.beginDispatch(row.frame.id, () => true)
      if (!attempt) throw new Error('Dispatch refused')
      owner.completionCommitted({ key, ids: [row.frame.id], writeVersion: index + 1 }, [])
      const stored = writes.mock.calls.filter(([id]) => id === row.frame.id).at(-1)?.[1]
      expect(stored).toMatchObject({ id: row.frame.id, lifecycle: { kind: 'settled' } })
      expect(stored).not.toHaveProperty('record')
      expect(stored).not.toHaveProperty('payload')
      expect(stored).not.toHaveProperty('lifecycle.finishDebt')
      expect(owner.isSettled(row.frame.id)).toBe(true)
      expect(owner.record(row.frame.id)).toBeUndefined()
      expect(owner.finishDebt(row.frame.id)).toBeNull()
      expect(owner.status(row.frame.id)).toMatchObject({ lifecycle: { kind: 'settled' } })
      expect(owner.status(row.frame.id)).not.toHaveProperty('record')
      owner.register(row)
      owner.attemptFailed(attempt, 'late result', 10)
      owner.completionCommitted({ key, ids: [row.frame.id], writeVersion: index + 1 }, [
        {
          key,
          id: row.frame.id,
          topicID: row.frame.topicID,
          record: row,
          coverage: [],
          sourceGeneration: null,
        },
      ])
      expect(owner.beginDispatch(row.frame.id, () => true)).toBeNull()
      expect(owner.isSettled(row.frame.id)).toBe(true)
    }
    expect(owner.snapshot().records).toEqual([])
    expect(owner.activeIDs('chat')).toEqual([])
  })

  test.each(['idempotencyKey', 'topicID'] as const)(
    'settled tombstones reject completion debt with a changed %s',
    (field) => {
      const owner = createRecordDeliveryOwner(key)
      owner.register(record())
      owner.completionCommitted({ key, ids: ['one'], writeVersion: 1 }, [])
      const original = debt()
      const changed: FinishDebt =
        field === 'idempotencyKey'
          ? { ...original, record: { ...original.record, idempotencyKey: 'different' } }
          : {
              ...original,
              topicID: 'different',
              record: {
                ...original.record,
                frame: { ...original.record.frame, topicID: 'different' },
              },
            }
      expect(() =>
        owner.completionCommitted({ key, ids: ['one'], writeVersion: 2 }, [changed]),
      ).toThrow(TypeError)
      expect(owner.isSettled('one')).toBe(true)
      expect(owner.snapshot().records).toEqual([])
    },
  )

  test('attempts cannot revive settled records', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const token = dispatch(owner)
    owner.removeCommitted({ key, ids: ['one'], writeVersion: 1, reason: 'removed' })
    owner.attemptFailed(token, new Error('late'), 10)
    owner.register(record())
    expect(owner.status('one')?.lifecycle.kind).toBe('settled')
    expect(owner.beginDispatch('one', () => true)).toBeNull()
  })

  test('owner replacement rejects old tokens', () => {
    const old = createRecordDeliveryOwner(key)
    old.register(record())
    const token = dispatch(old)
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    dispatch(owner)
    owner.attemptFailed(token, 'obsolete', 10)
    expect(state(owner).lifecycle).toMatchObject({ failure: null, execution: 'running' })
  })

  test('obsolete attempts cannot overwrite a retry', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const old = dispatch(owner)
    owner.attemptFailed(old, 'first', 10)
    dispatch(owner)
    owner.attemptFailed(old, 'obsolete', 20)
    expect(state(owner).lifecycle).toMatchObject({
      execution: 'running',
      failure: { error: 'first' },
    })
  })

  test('proofs validate the exact key before changing any records', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    for (const wrong of [
      { ...key, incarnation: 2 },
      { ...key, groupID: 'other' },
    ]) {
      expect(() =>
        owner.completionCommitted({ key: wrong, ids: ['one'], writeVersion: 1 }, []),
      ).toThrow()
      expect(() =>
        owner.removeCommitted({ key: wrong, ids: ['one'], writeVersion: 1, reason: 'removed' }),
      ).toThrow()
    }
    expect(state(owner).lifecycle.kind).toBe('active')
  })

  test('reconcile visits every active ID', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    owner.register(record('two'))
    owner.attemptFailed(dispatch(owner), 'failed', 10)
    scan(owner, [record('three')])
    expect(owner.status('one')?.lifecycle).toEqual({ kind: 'settled', outcome: 'removed' })
    expect(owner.status('two')?.lifecycle.kind).toBe('settled')
    expect(state(owner, 'three').lifecycle.kind).toBe('active')
  })

  test('finishing survives absence', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const handler = dispatch(owner)
    committed(owner)
    owner.attemptFailed(handler, 'commit then throw', 10)
    scan(owner)
    owner.removeCommitted({ key, ids: ['one'], writeVersion: 3, reason: 'removed' })
    const finishing = state(owner)
    expect(finishing.lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      finishDebt: { id: 'one' },
    })
    expect(owner.beginDispatch('one', () => true)).toBeNull()
    const token = owner.beginFinish('one')
    expect(token).not.toBeNull()
    if (!token) throw new Error('Finish refused')
    owner.finishFailed(token, 'coverage', 20)
    const retry = owner.beginFinish('one')
    if (!retry) throw new Error('Retry refused')
    owner.finishSucceeded(token)
    expect(state(owner).lifecycle.kind).toBe('active')
    owner.finishSucceeded(retry)
    expect(owner.status('one')?.lifecycle).toEqual({ kind: 'settled', outcome: 'delivered' })
  })

  test.each([undefined, null, false, 0, ''])('failure values are tagged: %s', async (error) => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    owner.attemptFailed(dispatch(owner), error, 10)
    const scope = owner.scope(['one'], [])
    owner.seal(scope)
    expect(await capture(owner.join(scope))).toHaveProperty('error', error)
    expect(state(owner).lifecycle).toMatchObject({ failure: { error } })
  })

  test('retry start, re-registration and empty scheduling retain failure', async () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    owner.attemptFailed(dispatch(owner), 'failed', 10)
    dispatch(owner)
    owner.register(record())
    owner.beginDispatch('missing', () => true)
    expect(state(owner).lifecycle).toMatchObject({ failure: { error: 'failed' } })
    const scope = owner.scope(['one'], [])
    owner.seal(scope)
    expect(await capture(owner.join(scope))).toHaveProperty('error', 'failed')
  })

  test('equivalent fresh errors stall once, changed fingerprints update, settlement resumes once', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const events: Array<DeliveryEvent> = []
    owner.subscribe((event) => events.push(event))
    owner.attemptFailed(dispatch(owner), new Error('same'), 10)
    const latest = new Error('same')
    owner.attemptFailed(dispatch(owner), latest, 20)
    const latestState = state(owner).lifecycle
    if (latestState.kind !== 'active') throw new Error('Unexpected settlement')
    expect(latestState.failure?.error).toBe(latest)
    expect(events.map((event) => event.change)).toEqual(['stalled'])
    owner.attemptFailed(dispatch(owner), new Error('changed'), 30)
    committed(owner)
    expect(events.map((event) => event.change)).toEqual(['stalled', 'updated'])
    const token = owner.beginFinish('one')
    if (!token) throw new Error('Finish refused')
    owner.finishSucceeded(token)
    owner.finishSucceeded(token)
    expect(events.map((event) => event.change)).toEqual([
      'stalled',
      'updated',
      'resumed',
      'settled',
    ])
  })

  test('subscriptions are atomic under reentrancy', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const seen: Array<number> = []
    let attached = false
    let attachedSnapshot: ReturnType<RecordDeliveryOwner['snapshot']> | undefined
    owner.subscribe(() => {
      if (attached) return
      attached = true
      const subscription = owner.subscribe((next) => seen.push(next.revision))
      attachedSnapshot = subscription.snapshot
      owner.removeCommitted({ key, ids: ['one'], writeVersion: 1, reason: 'removed' })
    })
    const revisions: Array<number> = []
    owner.subscribe((event) => revisions.push(event.revision))
    owner.attemptFailed(dispatch(owner), 'failed', 10)
    expect(attachedSnapshot?.revision).toBe(revisions[0])
    expect(attachedSnapshot?.records[0]?.lifecycle).toMatchObject({ failure: { error: 'failed' } })
    expect(seen.length).toBe(2)
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b))
    expect(seen.every((revision) => revision > (revisions[0] ?? Number.POSITIVE_INFINITY))).toBe(
      true,
    )
  })

  test('reattaching a listener fences notifications covered by its new snapshot', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const events: Array<DeliveryEvent> = []
    const listener = (event: DeliveryEvent) => events.push(event)
    let unsubscribe = () => {}
    let snapshotRevision = -1
    owner.subscribe(() => {
      unsubscribe()
      const subscription = owner.subscribe(listener)
      snapshotRevision = subscription.snapshot.revision
      unsubscribe = subscription.unsubscribe
    })
    unsubscribe = owner.subscribe(listener).unsubscribe
    owner.attemptFailed(dispatch(owner), 'failure', 10)
    expect(events.every((event) => event.revision > snapshotRevision)).toBe(true)
    expect(events).toEqual([])
  })

  test('scopes expand until sealed and joins observe discovery independently', async () => {
    const owner = createRecordDeliveryOwner(key)
    const scope = owner.scope([], ['chat'])
    let done = false
    const joined = owner.join(scope).then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(false)
    owner.register(record())
    owner.include(scope, ['one'])
    owner.seal(scope)
    expect(() => owner.include(scope, ['two'])).toThrow()
    owner.discoveryFailed('chat', 1, undefined)
    expect(await capture(owner.join(scope))).toHaveProperty('error', undefined)
    // The original observer also rejects; retry ownership remains active.
    await expect(joined).rejects.toBeUndefined()
    scan(owner, [record()])
    owner.removeCommitted({ key, ids: ['one'], writeVersion: 3, reason: 'removed' })
    await expect(owner.join(scope)).resolves.toBeUndefined()
  })

  test('stale reads and writes cannot overwrite later transitions or discovery', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const read = owner.snapshot().revision
    owner.attemptFailed(dispatch(owner), 'newer', 10)
    owner.reconcile({ protocol: 'chat', read, writeVersion: 0, pending: [], absent: [] })
    expect(state(owner).lifecycle.kind).toBe('active')
    committed(owner)
    owner.reconcile({ protocol: 'chat', read: 100, writeVersion: 0, pending: [], absent: [] })
    expect(state(owner).lifecycle).toMatchObject({ phase: 'finishing' })
    owner.discoveryFailed('chat', 200, 'new read failed')
    owner.reconcile({ protocol: 'chat', read: 199, writeVersion: 2, pending: [], absent: [] })
    expect(owner.snapshot().discovery[0]?.failure).toEqual({ error: 'new read failed' })
  })

  test('eligibility is synchronous and rechecked against reentrant settlement', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    expect(owner.beginDispatch('one', () => false)).toBeNull()
    expect(
      owner.beginDispatch('one', () => {
        owner.removeCommitted({ key, ids: ['one'], writeVersion: 1, reason: 'removed' })
        return true
      }),
    ).toBeNull()
  })

  test('snapshots and events own records, keys, bytes and finish coverage', () => {
    const owner = createRecordDeliveryOwner(key)
    const input = record()
    owner.register(input)
    input.payload[0] = 9
    const first = owner.snapshot()
    const copied = first.records[0]
    if (!copied) throw new Error('Missing snapshot record')
    copied.record.payload[0] = 8
    expect(state(owner).record.payload[0]).toBe(1)
    const finishDebt = debt()
    owner.completionCommitted({ key, ids: ['one'], writeVersion: 1 }, [finishDebt])
    finishDebt.record.payload[0] = 7
    const finishing = state(owner).lifecycle
    if (finishing.kind !== 'active' || finishing.finishDebt === null)
      throw new Error('Missing debt')
    expect(Object.isFrozen(finishing.finishDebt.coverage[0]?.prefix)).toBe(true)
    expect(finishing).toMatchObject({ finishDebt: { record: { payload: new Uint8Array([1]) } } })
  })

  test('owner failure rejects joins with arbitrary values and fences admission', async () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const scope = owner.scope(['one'], [])
    owner.seal(scope)
    owner.fail(undefined)
    expect(await capture(owner.join(scope))).toHaveProperty('error', undefined)
    expect(owner.beginDispatch('one', () => true)).toBeNull()
    expect(owner.snapshot()).toMatchObject({ lifetime: 'failed', fatal: { error: undefined } })
  })

  test('completion then throw retains finishing diagnostics without resuming', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const handler = dispatch(owner)
    committed(owner)
    owner.attemptFailed(handler, undefined, 10)
    expect(state(owner).lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      failure: { phase: 'finishing', error: undefined },
    })
    expect(owner.beginDispatch('one', () => true)).toBeNull()
  })

  test('waiting joins observe failure before a reentrant listener settles it', async () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const scope = owner.scope(['one'], [])
    owner.seal(scope)
    const result = capture(owner.join(scope))
    owner.subscribe(() =>
      owner.removeCommitted({ key, ids: ['one'], writeVersion: 1, reason: 'removed' }),
    )
    owner.attemptFailed(dispatch(owner), undefined, 10)
    expect(await result).toHaveProperty('error', undefined)
    await expect(owner.join(scope)).resolves.toBeUndefined()
  })

  test('record and discovery failures remain independent across successful reads', async () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    owner.attemptFailed(dispatch(owner), 'record failed', 10)
    owner.discoveryFailed('chat', 1, 'read failed')
    const scope = owner.scope(['one'], ['chat'])
    owner.seal(scope)
    scan(owner, [record()])
    expect(await capture(owner.join(scope))).toHaveProperty('error', 'record failed')
    owner.discoveryFailed('chat', 100, null)
    owner.removeCommitted({ key, ids: ['one'], writeVersion: 2, reason: 'removed' })
    expect(await capture(owner.join(scope))).toHaveProperty('error', null)
  })

  test('fingerprints use phase, stable codes, names/messages and primitive types', () => {
    expect(
      deliveryFailureFingerprint('dispatching', Object.assign(new Error('a'), { code: 'E' })),
    ).toBe(deliveryFailureFingerprint('dispatching', Object.assign(new Error('b'), { code: 'E' })))
    expect(deliveryFailureFingerprint('pending', new Error('a'))).not.toBe(
      deliveryFailureFingerprint('finishing', new Error('a')),
    )
    expect(deliveryFailureFingerprint('pending', 1)).not.toBe(
      deliveryFailureFingerprint('pending', '1'),
    )
  })
})

function proofOnly(owner: RecordDeliveryOwner, outcome: 'delivered' | 'removed', id = 'one') {
  const proof = { key, ids: [id], writeVersion: 5 }
  if (outcome === 'delivered') owner.completionCommitted(proof, [])
  else owner.removeCommitted({ ...proof, reason: 'removed' })
}

describe('proof-only settlements and input validation', () => {
  test.each(['delivered', 'removed'] as const)(
    'proof-before-register fences late registration: %s',
    (outcome) => {
      const owner = createRecordDeliveryOwner(key)
      proofOnly(owner, outcome)
      const before = owner.snapshot()
      owner.register(record())
      expect(owner.snapshot()).toEqual(before)
      expect(owner.beginDispatch('one', () => true)).toBeNull()
      committed(owner)
      expect(owner.snapshot().records).toEqual([])
      owner.register(record('two'))
      expect(state(owner, 'two').lifecycle.kind).toBe('active')
    },
  )

  test.each(['delivered', 'removed'] as const)(
    'tombstones prevent revival while unrelated records reconcile normally: %s',
    (outcome) => {
      for (const protocol of ['chat', 'other']) {
        const owner = createRecordDeliveryOwner(key)
        const read = owner.snapshot().revision
        proofOnly(owner, outcome)
        owner.reconcile({
          protocol,
          read,
          writeVersion: 4,
          pending: [record('one', protocol), record('two', protocol)],
          absent: [],
        })
        expect(owner.snapshot().records.map((entry) => entry.id)).toEqual(['two'])
        expect(owner.snapshot().discovery).toEqual([{ protocol, read, failure: null }])
        const before = owner.snapshot()
        owner.register(record('one', protocol))
        owner.register(record('two', protocol))
        expect(owner.snapshot()).toEqual(before)
        owner.reconcile({
          protocol,
          read: before.revision,
          writeVersion: 4,
          pending: [],
          absent: [],
        })
        expect(owner.status('two')?.lifecycle).toEqual({ kind: 'settled', outcome: 'removed' })
      }
    },
  )

  test.each(['delivered', 'removed'] as const)(
    'sealed joins over proof-only IDs resolve: %s',
    async (outcome) => {
      const owner = createRecordDeliveryOwner(key)
      const scope = owner.scope(['one'], [])
      owner.seal(scope)
      let resolved = false
      const joined = owner.join(scope).then(() => {
        resolved = true
      })
      proofOnly(owner, outcome)
      await Promise.resolve()
      expect(resolved).toBe(true)
      await joined
      await expect(owner.join(scope)).resolves.toBeUndefined()
    },
  )

  test('absence cannot settle a running attempt or discard its later finish debt', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    dispatch(owner)
    scan(owner)
    expect(state(owner).lifecycle).toMatchObject({ kind: 'active', execution: 'running' })
    owner.completionCommitted({ key, ids: ['one'], writeVersion: 3 }, [debt()])
    expect(state(owner).lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      finishDebt: { id: 'one' },
    })
  })

  test('finish debt derives its record from the registered owner record', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const different = record()
    different.payload[0] = 9
    owner.completionCommitted({ key, ids: ['one'], writeVersion: 1 }, [
      { ...debt(), topicID: different.frame.topicID, record: different },
    ])
    const current = state(owner)
    if (current.lifecycle.kind !== 'active') throw new Error('Missing finishing state')
    expect(current.lifecycle.finishDebt?.record).toBe(current.record)
    expect(current.lifecycle.finishDebt?.record).toEqual(record())
    expect(current.lifecycle.finishDebt?.topicID).toBe(current.record.frame.topicID)
  })

  test.each(['protocol', 'topic', 'idempotency key'])(
    'finish debt rejects registered record metadata mismatch atomically: %s',
    (field) => {
      const owner = createRecordDeliveryOwner(key)
      owner.register(record())
      owner.register(record('two'))
      const different = record('two')
      if (field === 'protocol') different.frame.protocol = 'different'
      if (field === 'topic') different.frame.topicID = 'different-topic'
      if (field === 'idempotency key') different.idempotencyKey = 'different-key'
      const second: FinishDebt = {
        ...debt(),
        id: 'two',
        topicID: different.frame.topicID,
        record: different,
        coverage: debt().coverage.map((coverage) => ({
          ...coverage,
          topicID: different.frame.topicID,
        })),
      }
      const before = owner.snapshot()
      expect(() =>
        owner.completionCommitted({ key, ids: ['one', 'two'], writeVersion: 5 }, [debt(), second]),
      ).toThrow('Finish debt mismatch')
      expect(owner.snapshot()).toEqual(before)
    },
  )

  test('scope lookup requires the identical issued handle', async () => {
    const owner = createRecordDeliveryOwner(key)
    const scope = owner.scope([], [])
    const copy = { ...scope }
    expect(() => owner.seal(copy)).toThrow('Delivery scope mismatch')
    expect(() => owner.include(copy, ['one'])).toThrow('Delivery scope mismatch')
    expect(() => owner.join(copy)).toThrow('Delivery scope mismatch')
    owner.seal(scope)
    await expect(owner.join(scope)).resolves.toBeUndefined()
  })

  const invalidDebts: Array<[string, (value: FinishDebt) => FinishDebt]> = [
    ['ID outside proof', (value) => ({ ...value, id: 'outside', record: record('outside') })],
    ['record ID', (value) => ({ ...value, record: record('outside') })],
    ['topic', (value) => ({ ...value, topicID: 'outside' })],
    ['debt key', (value) => ({ ...value, key: { ...key, incarnation: 2 } })],
    [
      'record key',
      (value) => ({
        ...value,
        record: { ...value.record, frame: { ...value.record.frame, groupID: 'outside' } },
      }),
    ],
    [
      'coverage key',
      (value) => ({
        ...value,
        coverage: value.coverage.map((coverage) => ({
          ...coverage,
          key: { ...key, incarnation: 2 },
        })),
      }),
    ],
  ]
  test.each(invalidDebts)(
    'invalid finish debt validates before any mutation: %s',
    (_name, invalidate) => {
      const owner = createRecordDeliveryOwner(key)
      owner.register(record())
      owner.register(record('two'))
      const second: FinishDebt = { ...debt(), id: 'two', record: record('two') }
      const before = owner.snapshot()
      expect(() =>
        owner.completionCommitted({ key, ids: ['one', 'two'], writeVersion: 5 }, [
          debt(),
          invalidate(second),
        ]),
      ).toThrow()
      expect(owner.snapshot()).toEqual(before)
    },
  )

  test('reconcile validates every record key and protocol before mutation', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    owner.reconcile({
      protocol: 'chat',
      read: 10,
      writeVersion: 10,
      pending: [record()],
      absent: [],
    })
    for (const invalid of [
      record('two', 'outside'),
      { ...record('two'), frame: { ...record('two').frame, incarnation: 2 } },
    ]) {
      const before = owner.snapshot()
      for (const version of [11, 9]) {
        expect(() =>
          owner.reconcile({
            protocol: 'chat',
            read: version,
            writeVersion: version,
            pending: [record(), invalid],
            absent: [],
          }),
        ).toThrow()
        expect(owner.snapshot()).toEqual(before)
      }
    }
  })

  test('successful discovery fences lower and equal read failures', () => {
    const owner = createRecordDeliveryOwner(key)
    owner.reconcile({ protocol: 'chat', read: 5, writeVersion: 1, pending: [], absent: [] })
    const before = owner.snapshot()
    owner.discoveryFailed('chat', 4, 'old')
    expect(owner.snapshot()).toEqual(before)
    owner.discoveryFailed('chat', 5, 'duplicate')
    expect(owner.snapshot()).toEqual(before)
  })

  test.each([false, true])(
    'scope handles are not retained by the owner, sealed: %s',
    async (sealed) => {
      const collect = global.gc
      expect(collect).toBeTypeOf('function')
      if (collect === undefined) throw new Error('RPC tests require exposed GC')
      const owner = createRecordDeliveryOwner(key)
      function createScope() {
        const scope = owner.scope([], [])
        if (sealed) {
          owner.seal(scope)
          void owner.join(scope)
        }
        return new WeakRef(scope)
      }
      const reference = createScope()
      for (let attempt = 0; attempt < 100; ++attempt) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        collect()
        if (reference.deref() === undefined) break
      }
      expect(reference.deref()).toBeUndefined()
      // Keep the owner alive throughout collection.
      expect(owner.snapshot().lifetime).toBe('open')
    },
  )
})

test('scheduling queries exclude payloads and settled history while provider copies stay isolated', () => {
  const owner = createRecordDeliveryOwner(key)
  owner.register(record())
  owner.register(record('past', 'history'))
  owner.removeCommitted({ key, ids: ['past'], writeVersion: 1, reason: 'removed' })
  expect(owner.activeIDs('history')).toEqual([])
  expect(owner.record('past')).toBeUndefined()
  expect(owner.activeIDs('chat')).toEqual(['one'])
  expect(owner.status('one')).not.toHaveProperty('record')
  const token = dispatch(owner)
  expect(owner.status('one')?.lifecycle).toMatchObject({
    phase: 'dispatching',
    attempt: token.attempt,
  })
  committed(owner)
  const status = owner.status('one')
  expect(Object.isFrozen(status)).toBe(true)
  expect(status?.lifecycle).not.toHaveProperty('finishDebt')
  const saved = owner.record('one')
  const finishing = owner.finishDebt('one')
  if (!saved || !finishing) throw new Error('Missing provider copy')
  saved.payload[0] = 9
  finishing.record.payload[0] = 8
  expect(owner.record('one')?.payload[0]).toBe(1)
  const finish = owner.beginFinish('one')
  if (!finish) throw new Error('Missing finish token')
  owner.finishSucceeded(finish)
  expect(owner.activeIDs('chat')).toEqual([])
  expect(owner.status('one')?.lifecycle).toMatchObject({ kind: 'settled' })
  expect(owner.finishDebt('one')).toBeNull()
  expect(owner.version()).toBe(owner.snapshot().revision)
  expect(owner.discoveryRead('unread')).toBe(-1)
})

test('settled status queries return distinct frozen lifecycle copies', () => {
  const owner = createRecordDeliveryOwner(key)
  owner.register(record())
  owner.removeCommitted({ key, ids: ['one'], writeVersion: 1, reason: 'removed' })
  const first = owner.status('one')
  const second = owner.status('one')
  expect(first?.lifecycle).toEqual({ kind: 'settled', outcome: 'removed' })
  expect(second?.lifecycle).not.toBe(first?.lifecycle)
  expect(Object.isFrozen(first?.lifecycle)).toBe(true)
  expect(Object.isFrozen(second?.lifecycle)).toBe(true)
})

test('waiting for a handler clears stale health but resumes its notice only at settlement', async () => {
  const owner = createRecordDeliveryOwner(key)
  owner.register(record())
  const events: Array<DeliveryEvent> = []
  owner.subscribe((event) => events.push(event))
  owner.attemptFailed(dispatch(owner), new Error('old dispatcher'), 100)
  owner.waitingForHandler('chat')
  const scope = owner.scope(['one'], [])
  owner.seal(scope)
  const joining = owner.join(scope)
  expect(state(owner).lifecycle).toMatchObject({ failure: null })
  expect(events.map((event) => event.change)).toEqual(['stalled'])
  committed(owner)
  expect(events.map((event) => event.change)).toEqual(['stalled'])
  const token = owner.beginFinish('one')
  if (!token) throw new Error('Missing finish')
  owner.finishSucceeded(token)
  await joining
  expect(events.map((event) => event.change)).toEqual(['stalled', 'resumed', 'settled'])
})

test.each([undefined, null, new Error('dispatch unavailable')])(
  'fresh joins of one sealed terminal scope recover from arbitrary failure: %s',
  async (error) => {
    const owner = createRecordDeliveryOwner(key)
    owner.register(record())
    const scope = owner.scope(['one'], ['chat'])
    owner.seal(scope)
    let pending = true
    const before = owner.join(scope).finally(() => {
      pending = false
    })
    void before.catch(() => {})
    await Promise.resolve()
    expect(pending).toBe(true)
    owner.attemptFailed(dispatch(owner), error, 100)
    await expect(before).rejects.toBe(error)
    await expect(owner.join(scope)).rejects.toBe(error)
    owner.removeCommitted({ key, ids: ['one'], writeVersion: 2, reason: 'removed' })
    await expect(owner.join(scope)).resolves.toBeUndefined()
    expect(() => owner.include(scope, ['later'])).toThrow('Delivery scope sealed')
  },
)

test('unsubscribing a queued observer suppresses its callback while health and finishing continue', async () => {
  const owner = createRecordDeliveryOwner(key)
  owner.register(record())
  const seen: Array<DeliveryEvent> = []
  let unsubscribe = () => {}
  owner.subscribe((event) => {
    if (event.change === 'stalled') unsubscribe()
  })
  unsubscribe = owner.subscribe((event) => seen.push(event)).unsubscribe
  const failure = new Error('still owned after disposal')
  owner.attemptFailed(dispatch(owner), failure, 10)
  expect(seen).toEqual([])
  expect(owner.failure()?.error).toBe(failure)
  committed(owner)
  expect(state(owner).lifecycle).toMatchObject({ phase: 'finishing', failure: { error: failure } })
  const token = owner.beginFinish('one')
  if (!token) throw new Error('Finish refused')
  owner.finishSucceeded(token)
  const scope = owner.scope(['one'], [])
  owner.seal(scope)
  await expect(owner.join(scope)).resolves.toBeUndefined()
  expect(owner.failure()).toBeNull()
  expect(seen).toEqual([])
})

test('a repeated join re-evaluates current failure without another executor transition', async () => {
  const owner = createRecordDeliveryOwner(key)
  owner.register(record())
  const scope = owner.scope(['one'], [])
  owner.seal(scope)
  const first = capture(owner.join(scope))
  owner.attemptFailed(dispatch(owner), new Error('first failure'), 10)
  expect(await first).toMatchObject({ error: { message: 'first failure' } })
  const latest = new Error('current failure')
  owner.attemptFailed(dispatch(owner), latest, 20)
  let observation: { error?: unknown; resolved?: boolean } | undefined
  const repeated = capture(owner.join(scope)).then((result) => {
    observation = result
  })
  await vi.waitFor(() => expect(observation).toEqual({ error: latest }))
  await repeated
})
