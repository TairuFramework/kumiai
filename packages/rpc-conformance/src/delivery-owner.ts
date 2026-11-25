import { defer } from '@sozai/async'
import { describe, expect, onTestFinished, test } from 'vitest'

import type {
  ConformanceDeliveryEvent,
  ConformanceFinishDebt,
  ConformanceRecordDeliveryOwner,
} from './delivery-types.js'
import { handlerRecord } from './handler-completion.js'
import type { ConformanceGroupKey } from './persistence-fixture.js'

export type DeliveryOwnerFixture = {
  key: ConformanceGroupKey
  owner: ConformanceRecordDeliveryOwner
  close(): Promise<void>
}
export type DeliveryOwnerConformanceParams = {
  label: string
  create(): Promise<DeliveryOwnerFixture>
}
export function deliveryDebt(key: ConformanceGroupKey, id = 'one'): ConformanceFinishDebt {
  const record = handlerRecord(key, id, id === 'two' || id === 'y' ? '002' : '001')
  return { key, id, topicID: record.frame.topicID, record, coverage: [], sourceGeneration: null }
}
export function deliveryAttempt(owner: ConformanceRecordDeliveryOwner, id = 'one') {
  const token = owner.beginDispatch(id, () => true)
  if (!token) throw new Error('Dispatch refused')
  return token
}

export function testDeliveryOwnerConformance(params: DeliveryOwnerConformanceParams): void {
  describe(`RecordDeliveryOwner -- ${params.label}`, () => {
    async function setup() {
      const f = await params.create()
      onTestFinished(() => f.close())
      const debt = deliveryDebt(f.key)
      const proof = { key: f.key, ids: [debt.id], writeVersion: 1 }
      f.owner.register(debt.record)
      return { ...f, debt, proof }
    }

    test.each(['groupID', 'incarnation'] as const)(
      'fences exact %s before mutation',
      async (field) => {
        const { owner, key, debt, proof } = await setup()
        const wrong = { ...key, [field]: field === 'groupID' ? 'other' : key.incarnation + 1 }
        const before = owner.snapshot()
        expect(() =>
          owner.register({ ...debt.record, frame: { ...debt.record.frame, ...wrong } }),
        ).toThrow()
        expect(() => owner.completionCommitted({ ...proof, key: wrong }, [])).toThrow()
        expect(() => owner.removeCommitted({ ...proof, key: wrong, reason: 'removed' })).toThrow()
        expect(owner.snapshot()).toEqual(before)
      },
    )

    test('fences foreign owners and obsolete attempts', async () => {
      const f = await setup()
      const other = await setup()
      const first = deliveryAttempt(f.owner)
      f.owner.attemptStopped(first)
      const second = deliveryAttempt(f.owner)
      expect(second.attempt).toBeGreaterThan(first.attempt)
      const before = f.owner.snapshot()
      other.owner.attemptStopped(deliveryAttempt(other.owner))
      for (const token of [first, deliveryAttempt(other.owner)]) {
        f.owner.attemptFailed(token, new Error('late'), 99)
        f.owner.attemptStopped(token)
        f.owner.finishSucceeded(token)
      }
      expect(f.owner.snapshot()).toEqual(before)
      expect(f.owner.beginDispatch('one', () => true)).toBeNull()
      f.owner.attemptFailed(second, new Error('current'), 100)
      expect(f.owner.failure()?.error).toMatchObject({ message: 'current' })
    })

    test('eligibility is synchronous and reentrant changes fence admission', async () => {
      const { owner, proof } = await setup()
      expect(owner.beginDispatch('one', () => false)).toBeNull()
      expect(
        owner.beginDispatch('one', () => {
          owner.removeCommitted({ ...proof, reason: 'removed' })
          return true
        }),
      ).toBeNull()
      expect(owner.isSettled('one')).toBe(true)
    })

    test.each(['delivered', 'removed'] as const)(
      'payload-free %s tombstones reject late work',
      async (outcome) => {
        const { owner, proof, debt } = await setup()
        const token = deliveryAttempt(owner)
        if (outcome === 'delivered') owner.completionCommitted(proof, [])
        else owner.removeCommitted({ ...proof, reason: 'removed' })
        const before = owner.status('one')
        owner.register(debt.record)
        owner.reconcile({
          protocol: 'chat',
          read: owner.version(),
          writeVersion: 2,
          pending: [debt.record],
          absent: [],
        })
        owner.completionCommitted(proof, [debt])
        owner.attemptFailed(token, new Error('late'), 5)
        owner.finishSucceeded(token)
        expect(owner.status('one')).toEqual(before)
        expect(owner.record('one')).toBeUndefined()
        expect(owner.finishDebt('one')).toBeNull()
        expect(owner.snapshot().records).toEqual([])
        expect(owner.activeIDs('chat')).toEqual([])
        expect(owner.status('one')).not.toHaveProperty('record')
        expect(owner.status('one')).not.toHaveProperty('lifecycle.finishDebt')
      },
    )

    test.each(['idempotencyKey', 'topicID', 'protocol'] as const)(
      'late completion rejects mismatched %s atomically',
      async (field) => {
        const { owner, proof, debt } = await setup()
        owner.completionCommitted(proof, [])
        const record = {
          ...debt.record,
          frame: { ...debt.record.frame },
          payload: debt.record.payload.slice(),
        }
        if (field === 'idempotencyKey') record.idempotencyKey = 'other'
        else record.frame[field] = 'other'
        const wrong = { ...debt, record, topicID: record.frame.topicID }
        const before = owner.snapshot()
        expect(() =>
          owner.completionCommitted({ ...proof, ids: ['new', 'one'] }, [wrong]),
        ).toThrow()
        expect(owner.snapshot()).toEqual(before)
        expect(owner.isSettled('new')).toBe(false)
      },
    )

    test('proof-only tombstones prevent resurrection', async () => {
      const { owner, key } = await setup()
      owner.removeCommitted({ key, ids: ['unknown'], writeVersion: 1, reason: 'removed' })
      owner.register(handlerRecord(key, 'unknown'))
      expect(owner.isSettled('unknown')).toBe(true)
      expect(owner.record('unknown')).toBeUndefined()
      expect(owner.beginDispatch('unknown', () => true)).toBeNull()
    })

    test('snapshots and subscription effects are isolated and revision ordered under reentry', async () => {
      const { owner, debt, proof } = await setup()
      debt.record.payload[0] = 99
      expect(owner.record('one')?.payload[0]).not.toBe(99)
      const original = owner.snapshot()
      original.records[0]?.record.payload.fill(88)
      expect(owner.record('one')?.payload[0]).not.toBe(88)
      const first: Array<ConformanceDeliveryEvent> = []
      const second: Array<ConformanceDeliveryEvent> = []
      const a = owner.subscribe((event) => {
        first.push(event)
        event.record.payload.fill(77)
        if (event.change === 'stalled') owner.completionCommitted(proof, [])
      })
      const b = owner.subscribe((event) => second.push(event))
      onTestFinished(() => {
        a.unsubscribe()
        b.unsubscribe()
      })
      const token = deliveryAttempt(owner)
      owner.attemptFailed(token, new Error('failure'), 10)
      expect(second.map((event) => event.change)).toEqual(['stalled', 'resumed', 'settled'])
      expect(first.map((event) => event.revision)).toEqual(second.map((event) => event.revision))
      expect(second[0]?.revision).toBeGreaterThan(a.snapshot.revision)
      expect(second[1]?.revision).toBeGreaterThan(second[0]?.revision ?? -1)
      expect(second[0]?.record.payload[0]).not.toBe(77)
      expect(original.records[0]?.lifecycle).toMatchObject({ kind: 'active', phase: 'pending' })
    })

    test('finishing survives row removal and stale dispatch results until exact finish success', async () => {
      const { owner, proof, debt } = await setup()
      const dispatch = deliveryAttempt(owner)
      owner.completionCommitted(proof, [debt])
      owner.removeCommitted({ ...proof, reason: 'removed' })
      owner.reconcile({
        protocol: 'chat',
        read: owner.version(),
        writeVersion: 2,
        pending: [],
        absent: [],
      })
      expect(owner.status('one')?.lifecycle).toMatchObject({ kind: 'active', phase: 'finishing' })
      expect(owner.beginDispatch('one', () => true)).toBeNull()
      const finish = owner.beginFinish('one')
      expect(finish).not.toBeNull()
      if (!finish) throw new Error('Finish refused')
      owner.finishSucceeded(dispatch)
      expect(owner.isSettled('one')).toBe(false)
      owner.finishFailed(finish, new Error('cursor'), 100)
      expect(owner.finishDebt('one')).toEqual(debt)
      const retried = owner.beginFinish('one')
      if (!retried) throw new Error('Retry refused')
      owner.finishSucceeded(finish)
      expect(owner.isSettled('one')).toBe(false)
      owner.finishSucceeded(retried)
      expect(owner.isSettled('one')).toBe(true)
    })

    test('attemptStopped and finishStopped release execution without fabricating failure or settlement', async () => {
      const { owner, proof, debt } = await setup()
      owner.attemptStopped(deliveryAttempt(owner))
      expect(owner.status('one')?.lifecycle).toMatchObject({
        phase: 'pending',
        execution: 'ready',
        failure: null,
      })
      const next = deliveryAttempt(owner)
      owner.completionCommitted(proof, [debt])
      const finish = owner.beginFinish('one')
      if (!finish) throw new Error('Finish refused')
      owner.finishStopped(finish)
      expect(owner.status('one')?.lifecycle).toMatchObject({
        phase: 'finishing',
        execution: 'ready',
        failure: null,
      })
      expect(owner.finishDebt('one')).toEqual(debt)
      const retried = owner.beginFinish('one')
      if (!retried) throw new Error('Retry refused')
      owner.finishStopped(finish)
      owner.attemptStopped(next)
      expect(owner.status('one')?.lifecycle).toMatchObject({
        phase: 'finishing',
        execution: 'running',
      })
      owner.finishSucceeded(retried)
    })

    test('stale reads and write versions cannot settle newer work', async () => {
      const { owner, debt } = await setup()
      const read = owner.version()
      owner.attemptFailed(deliveryAttempt(owner), new Error('recent'), 10)
      owner.reconcile({ protocol: 'chat', read, writeVersion: 1, pending: [], absent: [] })
      expect(owner.isSettled('one')).toBe(false)
      owner.reconcile({
        protocol: 'chat',
        read: owner.version(),
        writeVersion: 10,
        pending: [debt.record],
        absent: [],
      })
      owner.reconcile({
        protocol: 'chat',
        read: owner.version(),
        writeVersion: 9,
        pending: [],
        absent: [],
      })
      expect(owner.isSettled('one')).toBe(false)
    })

    test.each([undefined, null, new Error('failed')])(
      'health joins reject the actual failure %s while work remains',
      async (error) => {
        const { owner, proof } = await setup()
        const scope = owner.scope(['one'], ['chat'])
        owner.seal(scope)
        owner.attemptFailed(deliveryAttempt(owner), error, 10)
        await expect(owner.join(scope)).rejects.toBe(error)
        expect(owner.isSettled('one')).toBe(false)
        owner.removeCommitted({ ...proof, reason: 'removed' })
        await owner.join(scope)
      },
    )

    test('discovery recovery cannot erase an independent record failure', async () => {
      const { owner, proof, debt } = await setup()
      const recordError = new Error('record')
      const readError = new Error('read')
      owner.attemptFailed(deliveryAttempt(owner), recordError, 10)
      owner.discoveryFailed('chat', owner.version(), readError)
      owner.reconcile({
        protocol: 'chat',
        read: owner.version(),
        writeVersion: 2,
        pending: [debt.record],
        absent: [],
      })
      const scope = owner.scope(['one'], ['chat'])
      owner.seal(scope)
      await expect(owner.join(scope)).rejects.toBe(recordError)
      owner.removeCommitted({ ...proof, reason: 'removed' })
      await owner.join(scope)
    })

    test('current tokens cannot cross dispatch and finish phases', async () => {
      const { owner, proof, debt } = await setup()
      const dispatch = deliveryAttempt(owner)
      const before = owner.snapshot()
      owner.finishSucceeded(dispatch)
      owner.finishFailed(dispatch, new Error('wrong phase'), 10)
      owner.finishStopped(dispatch)
      expect(owner.snapshot()).toEqual(before)
      owner.completionCommitted(proof, [debt])
      const finish = owner.beginFinish('one')
      if (!finish) throw new Error('Finish refused')
      const finishing = owner.snapshot()
      owner.attemptStopped(finish)
      expect(owner.snapshot()).toEqual(finishing)
      expect(owner.finishDebt('one')).toEqual(debt)
    })

    test('reconcile preserves running dispatch and finishing debt', async () => {
      const { owner, proof, debt } = await setup()
      deliveryAttempt(owner)
      const reconcile = () =>
        owner.reconcile({
          protocol: 'chat',
          read: owner.version(),
          writeVersion: 2,
          pending: [],
          absent: [{ id: 'one', outcome: 'delivered' }],
        })
      reconcile()
      expect(owner.status('one')?.lifecycle).toMatchObject({
        phase: 'dispatching',
        execution: 'running',
      })
      owner.completionCommitted(proof, [debt])
      reconcile()
      expect(owner.isSettled('one')).toBe(false)
      expect(owner.finishDebt('one')).toEqual(debt)
    })

    test.each(['delivered', 'removed'] as const)(
      'absence uses %s evidence or defaults to removal',
      async (outcome) => {
        const { owner, key } = await setup()
        owner.register(deliveryDebt(key, 'two').record)
        owner.reconcile({
          protocol: 'chat',
          read: owner.version(),
          writeVersion: 2,
          pending: [],
          absent: [{ id: 'one', outcome }],
        })
        expect(owner.status('one')?.lifecycle).toEqual({ kind: 'settled', outcome })
        expect(owner.status('two')?.lifecycle).toEqual({ kind: 'settled', outcome: 'removed' })
      },
    )

    test('unsealed empty joins wait for sealing', async () => {
      const { owner } = await setup()
      const scope = owner.scope([], [])
      const settled = defer<boolean>()
      const join = owner.join(scope).then(() => settled.resolve(true))
      const turn = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 0))
      expect(await Promise.race([settled.promise, turn])).toBe(false)
      owner.seal(scope)
      await join
    })

    test('discovery subscriptions ignore stale reads and waiting clears health without resume', async () => {
      const { owner, debt } = await setup()
      const notices: Array<string> = []
      const records: Array<string> = []
      const subscription = owner.subscribeDiscovery((event) => notices.push(event.change))
      const recordSubscription = owner.subscribe((event) => records.push(event.change))
      onTestFinished(() => {
        subscription.unsubscribe()
        recordSubscription.unsubscribe()
      })
      const read = owner.version()
      const failure = new Error('read')
      owner.discoveryFailed('chat', read, failure)
      expect(notices).toEqual(['stalled'])
      for (const stale of [read - 1, read]) owner.discoveryFailed('chat', stale, new Error('stale'))
      expect(owner.failure('chat')?.error).toBe(failure)
      expect(notices).toEqual(['stalled'])
      owner.reconcile({
        protocol: 'chat',
        read: owner.version(),
        writeVersion: 1,
        pending: [debt.record],
        absent: [],
      })
      expect(notices).toEqual(['stalled', 'resumed'])
      owner.attemptFailed(deliveryAttempt(owner), new Error('handler'), 10)
      expect(records).toEqual(['stalled'])
      owner.waitingForHandler('chat')
      expect(owner.failure('chat')).toBeNull()
      expect(records).toEqual(['stalled'])
      subscription.unsubscribe()
      owner.discoveryFailed('chat', owner.version(), new Error('later'))
      expect(notices).toEqual(['stalled', 'resumed'])
    })

    test('scopes fence identity, sealing and terminal failure', async () => {
      const { owner } = await setup()
      const scope = owner.scope([], [])
      expect(() => owner.include({ ...scope }, ['one'])).toThrow()
      owner.seal(scope)
      expect(() => owner.include(scope, ['one'])).toThrow()
      const failure = new Error('terminal')
      owner.fail(failure)
      await expect(owner.join(scope)).rejects.toBe(failure)
      expect(owner.beginDispatch('one', () => true)).toBeNull()
    })
  })
}
