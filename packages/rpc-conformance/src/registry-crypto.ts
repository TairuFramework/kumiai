import { describe, expect, test } from 'vitest'

import type { ConformanceAppDrainExemption } from './pending-group-crypto.js'
import type {
  ConformanceOpenAppInput,
  ConformanceOpenAppResult,
  ConformanceStoragePendingAppFrame,
  RegistryCryptoFixture,
} from './persistence-fixture.js'

export type RegistryCryptoConformanceParams = {
  label: string
  createFixture(id: string): Promise<RegistryCryptoFixture>
}

const encode = (text: string) =>
  new TextEncoder().encode(
    JSON.stringify({ payload: { typ: 'event', prc: 'posted', data: { text } }, v: 2 }),
  )

function opened(
  results: Array<ConformanceOpenAppResult>,
): Array<ConformanceStoragePendingAppFrame> {
  return results.map((result) => {
    expect(result.kind).toBe('opened')
    if (result.kind !== 'opened') throw new Error('Expected an opened frame')
    return result.record
  })
}

export function testRegistryCryptoConformance(params: RegistryCryptoConformanceParams): void {
  const run = async (id: string, fn: (fixture: RegistryCryptoFixture) => Promise<void>) => {
    const fixture = await params.createFixture(id)
    try {
      await fn(fixture)
    } finally {
      await fixture.close()
    }
  }
  const input = async (
    fixture: RegistryCryptoFixture,
    position: string,
  ): Promise<ConformanceOpenAppInput> => {
    const ciphertext = await fixture.seal(encode(position))
    return { ciphertext, frame: fixture.frame(ciphertext, position) }
  }
  const batch = async (fixture: RegistryCryptoFixture) => {
    const inputs: Array<ConformanceOpenAppInput> = []
    for (const position of ['000000000001', '000000000002', '000000000003'])
      inputs.push(await input(fixture, position))
    return inputs
  }

  describe(`Registry crypto conformance — ${params.label}`, () => {
    test('abandon atomically writes exemption, full notice, done marker and cursor coverage', () =>
      run('drain-atomic', async (fixture) => {
        const access = await fixture.access()
        expect(access.pending).toHaveProperty('abandon', expect.any(Function))
        const inputFrame = await input(fixture, '000000000002')
        const drop = {
          frameID: inputFrame.frame.id,
          topicID: fixture.topicID,
          position: inputFrame.frame.position,
        }
        const row: ConformanceAppDrainExemption = {
          id: 'drop',
          key: fixture.key,
          transition: 'transition',
          scope: { kind: 'occurrence', ...drop },
          cause: 'drop-frame',
          at: 17,
        }
        const before = await fixture.inspectRows()
        const fault = fixture.armNextWorkFault('after-first-write')
        await expect(access.pending.abandon({ exemption: row, drop })).rejects.toThrow()
        await fault.mutationID
        const restarted = await fixture.reopen()
        const pending = (await restarted.access()).pending
        expect(await restarted.inspectRows()).toEqual(before)
        expect(await pending.exemptions(fixture.key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([])
        expect(opened(await (await restarted.access()).openBatch([inputFrame]))).toHaveLength(1)
        await pending.abandon({ exemption: row, drop })
        expect(await pending.list()).toEqual([])
        expect(await (await restarted.access()).openBatch([inputFrame])).toMatchObject([
          { kind: 'refused', reason: 'duplicate' },
        ])
        await fixture.clearTransport()
        expect(await pending.exemptions(fixture.key)).toEqual([row])
        expect(await pending.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
        expect(await (await restarted.access()).openBatch([inputFrame])).toMatchObject([
          { kind: 'refused', reason: 'duplicate' },
        ])
        await pending.ackAppDrainNotice(row.id)
        expect(await pending.listAppDrainNotices()).toEqual([])
        expect(await pending.exemptions(fixture.key)).toEqual([row])
      }))

    test('drops without obligations write only notices and coverage and replay after ack', () =>
      run('row-free-drops', async (fixture) => {
        let pending = (await fixture.access()).pending
        for (let n = 1; n <= 4; n++) {
          const frame = await input(fixture, `00000000000${n}`)
          const drop = {
            frameID: frame.frame.id,
            topicID: fixture.topicID,
            position: frame.frame.position,
          }
          const notice = {
            id: `drop-${n}`,
            exemption: {
              id: `drop-${n}`,
              key: fixture.key,
              transition: null,
              scope: { kind: 'occurrence' as const, ...drop },
              cause: 'drop-frame' as const,
              at: 17,
            },
          }
          const request = { notice, drop }
          if (n === 2) {
            const before = await fixture.inspectRows()
            const fault = fixture.armNextWorkFault('after-first-write')
            await expect(pending.abandon(request)).rejects.toThrow()
            await fault.mutationID
            expect(await fixture.inspectRows()).toEqual(before)
          }
          await expect(pending.abandon(request)).resolves.toBeUndefined()
          expect(await pending.exemptions(fixture.key)).toEqual([])
          expect(await pending.listAppDrainNotices()).toEqual([notice])
          expect(await (await fixture.access()).openBatch([frame])).toMatchObject([
            { kind: 'refused', reason: 'duplicate' },
          ])
          await pending.ackAppDrainNotice(notice.id)
          const restored = (await (await fixture.reopen()).access()).pending
          const before = await fixture.inspectRows()
          await restored.abandon(request)
          expect(await fixture.inspectRows()).toEqual(before)
          expect(await restored.listAppDrainNotices()).toEqual([])
          expect(await restored.exemptions(fixture.key)).toEqual([])
          pending = restored
        }
      }))

    test('row-free notices refuse every cause except a matching drop-frame', () =>
      run('invalid-row-free-notice', async (fixture) => {
        const pending = (await fixture.access()).pending
        const frame = await input(fixture, '000000000002')
        const before = await fixture.inspectRows()
        for (const cause of ['skip', 'abandon', 'manual-recovery', 'successor'] as const) {
          const notice = {
            id: `invalid-${cause}`,
            exemption: {
              id: `invalid-${cause}`,
              key: fixture.key,
              transition: null,
              scope: {
                kind: 'occurrence',
                frameID: frame.frame.id,
                topicID: fixture.topicID,
                position: frame.frame.position,
              },
              cause,
              at: 17,
            },
          }
          await expect(Reflect.apply(pending.abandon, pending, [{ notice }])).rejects.toThrow()
          expect(await pending.exemptions(fixture.key)).toEqual([])
          expect(await pending.listAppDrainNotices()).toEqual([])
          expect(await fixture.inspectRows()).toEqual(before)
        }
        expect(opened(await (await fixture.access()).openBatch([frame]))).toHaveLength(1)
      }))

    test.each([false, true])(
      'replayed abandon after adoption writes nothing (acknowledged=%s)',
      (acknowledged) =>
        run('drain-adopt-replay', async (fixture) => {
          const adoption = await fixture.prepareAppDrainAdoption()
          const row: ConformanceAppDrainExemption = {
            id: 'adopted-give-up',
            key: fixture.key,
            transition: adoption.transition,
            scope: { kind: 'source', key: fixture.key },
            cause: 'abandon',
            at: 17,
          }
          await (await fixture.access()).pending.abandon({ exemption: row })
          await adoption.adopt()
          const restarted = await fixture.reopen()
          const pending = (await restarted.access()).pending
          expect(await pending.exemptions(fixture.key)).toEqual([])
          if (acknowledged) await pending.ackAppDrainNotice(row.id)
          await restarted.clearTransport()
          const before = await restarted.inspectRows()
          await pending.abandon({ exemption: row })
          expect(await pending.exemptions(fixture.key)).toEqual([])
          expect(await pending.listAppDrainNotices()).toEqual(
            acknowledged ? [] : [{ id: row.id, exemption: row }],
          )
          expect(
            await restarted.inspectRows(),
            'consumed decisions perform no durable write',
          ).toEqual(before)
        }),
    )

    test('adopted-transition tombstone count is bounded by decisions', () =>
      run('drain-adopt-bound', async (fixture) => {
        for (let index = 0; index < 3; index++) {
          await (await fixture.prepareAppDrainAdoption()).adopt()
          expect((await fixture.inspectRows())['app-drain-adopted']?.size ?? 0).toBe(0)
        }
        const adoption = await fixture.prepareAppDrainAdoption()
        const row: ConformanceAppDrainExemption = {
          id: 'adopted-give-up',
          key: fixture.key,
          transition: adoption.transition,
          scope: { kind: 'source', key: fixture.key },
          cause: 'abandon',
          at: 17,
        }
        await (await fixture.access()).pending.abandon({ exemption: row })
        await adoption.adopt()
        expect(await (await fixture.access()).pending.exemptions(fixture.key)).toEqual([])
        expect((await fixture.inspectRows())['app-drain-adopted']?.size).toBe(1)
        const restarted = await fixture.reopen()
        expect((await restarted.inspectRows())['app-drain-adopted']?.size).toBe(1)
        await (await restarted.prepareAppDrainAdoption()).adopt()
        expect((await restarted.inspectRows())['app-drain-adopted']?.size).toBe(1)
      }))

    test('first abandon refuses a transition still retained in applied commits', () =>
      run('drain-already-applied', async (fixture) => {
        const adoption = await fixture.prepareAppDrainAdoption()
        await adoption.adopt()
        const pending = (await fixture.access()).pending
        const before = await fixture.inspectRows()
        await expect(
          pending.abandon({
            exemption: {
              id: 'late-give-up',
              key: fixture.key,
              transition: adoption.transition,
              scope: { kind: 'source', key: fixture.key },
              cause: 'abandon',
              at: 17,
            },
          }),
        ).rejects.toThrow('App drain transition already adopted')
        expect(await pending.exemptions(fixture.key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([])
        expect(await fixture.inspectRows()).toEqual(before)
      }))

    for (const change of ['payload', 'id', 'transition'] as const) {
      test.each([false, true])(
        `conflicting adopted exemption ${change} refuses without writes (acknowledged=%s)`,
        (acknowledged) =>
          run('drain-adopt-conflict', async (fixture) => {
            const adoption = await fixture.prepareAppDrainAdoption()
            const row: ConformanceAppDrainExemption = {
              id: 'adopted-give-up',
              key: fixture.key,
              transition: adoption.transition,
              scope: { kind: 'source', key: fixture.key },
              cause: 'abandon',
              at: 17,
            }
            await (await fixture.access()).pending.abandon({ exemption: row })
            await adoption.adopt()
            const restarted = await fixture.reopen()
            const pending = (await restarted.access()).pending
            if (acknowledged) await pending.ackAppDrainNotice(row.id)
            const before = await restarted.inspectRows()
            const conflict = {
              ...row,
              ...(change === 'payload' ? { at: 99 } : { [change]: `different-${change}` }),
            }
            await expect(pending.abandon({ exemption: conflict })).rejects.toThrow(
              'Conflicting app drain exemption',
            )
            await pending.abandon({ exemption: row })
            expect(await pending.exemptions(fixture.key)).toEqual([])
            expect(await pending.listAppDrainNotices()).toEqual(
              acknowledged ? [] : [{ id: row.id, exemption: row }],
            )
            expect(await restarted.inspectRows()).toEqual(before)
          }),
      )
    }

    test('pre-open reference carries no procedure; opened record derives it', () =>
      run('procedure', async (fixture) => {
        const frame = await input(fixture, '000000000001')
        expect(frame.frame).not.toHaveProperty('procedure')
        expect(frame.frame).not.toHaveProperty('idempotencyKey')
        const access = await fixture.access()
        const results = await access.openBatch([frame])
        const [record] = opened(results)
        expect(results[0]).toMatchObject({ handleEpoch: record?.epoch })
        expect(record).toEqual({
          frame: { ...frame.frame, procedure: 'posted' },
          payload: encode('000000000001'),
          senderDID: fixture.senderDID,
          epoch: expect.any(Number),
          idempotencyKey: JSON.stringify([
            'kumiai/frame/v1',
            fixture.key.groupID,
            fixture.key.incarnation,
            fixture.topicID,
            frame.frame.position,
            frame.frame.protocol,
            'posted',
          ]),
        })
        expect(await access.pending.list()).toEqual([record])
      }))

    test('open N, crash mid-batch commits all or none', () =>
      run('rollback', async (fixture) => {
        const inputs = await batch(fixture)
        const before = await fixture.inspectRows()
        const fault = fixture.armNextWorkFault('after-first-write')
        await expect((await fixture.access()).openBatch(inputs)).rejects.toThrow()
        await fault.mutationID
        const restarted = await fixture.reopen()
        try {
          expect(await restarted.inspectRows()).toEqual(before)
          const access = await restarted.access()
          expect(await access.pending.list()).toEqual([])
          expect(opened(await access.openBatch(inputs))).toHaveLength(3)
          expect(await access.pending.list()).toHaveLength(3)
        } finally {
          await restarted.close()
        }
      }))

    test('ambiguous commit resolves the whole batch once', () =>
      run('ambiguous', async (fixture) => {
        const inputs = await batch(fixture)
        const fault = fixture.armNextWorkFault('commit-then-reject')
        const records = opened(await (await fixture.access()).openBatch(inputs))
        expect(records).toHaveLength(3)
        const mutationID = await fault.mutationID
        const restarted = await fixture.reopen()
        try {
          expect(await restarted.resolve(mutationID)).toBe('committed')
          const before = await restarted.inspectRows()
          const access = await restarted.access()
          expect(opened(await access.openBatch(inputs))).toEqual(records)
          expect(await access.pending.list()).toEqual(records)
          expect(await restarted.inspectRows()).toEqual(before)
        } finally {
          await restarted.close()
        }
      }))

    test('registry durable unwrap preserves saved record metadata', () =>
      run('saved-metadata', async (fixture) => {
        const frame = await input(fixture, '000000000001')
        const crypto = await fixture.crypto()
        const first = await crypto.unwrap({ bytes: frame.ciphertext, frame: frame.frame })
        const epoch = first.epoch
        const key = JSON.stringify([
          'kumiai/frame/v1',
          fixture.key.groupID,
          fixture.key.incarnation,
          fixture.topicID,
          frame.frame.position,
          'chat',
          'posted',
        ])
        const saved = {
          frame: { ...frame.frame, procedure: 'posted' },
          payload: encode('000000000001'),
          senderDID: fixture.senderDID,
          epoch,
          idempotencyKey: key,
        }
        expect(first).toEqual({
          payload: saved.payload,
          senderDID: saved.senderDID,
          frameEpoch: epoch,
          epoch,
        })
        expect(await crypto.pending.list()).toEqual([saved])
        await fixture.advanceRegistry()
        const restarted = await fixture.reopen()
        try {
          const restored = await restarted.crypto()
          expect(await restored.unwrap({ bytes: frame.ciphertext, frame: frame.frame })).toEqual({
            payload: saved.payload,
            senderDID: saved.senderDID,
            frameEpoch: epoch,
            epoch: epoch + 1,
          })
          expect(await restored.unwrapBatch([frame])).toEqual([
            { kind: 'opened', record: saved, handleEpoch: epoch + 1 },
          ])
          expect(await restored.pending.list()).toEqual([saved])
          for (const wrong of [
            { ...frame.frame, groupID: `${frame.frame.groupID}-wrong` },
            { ...frame.frame, incarnation: frame.frame.incarnation + 1 },
          ]) {
            await expect(
              restored.unwrap({ bytes: frame.ciphertext, frame: wrong }),
            ).rejects.toMatchObject({ name: 'AppFrameStorageError' })
            await expect(restored.unwrapBatch([{ ...frame, frame: wrong }])).rejects.toMatchObject({
              name: 'AppFrameStorageError',
            })
          }
        } finally {
          await restarted.close()
        }
      }))

    test('replay resolves saved pending before reopening', () =>
      run('replay', async (fixture) => {
        const frame = await input(fixture, '000000000001')
        const initial = await (await fixture.access()).openBatch([frame])
        const records = opened(initial)
        const epoch = records[0]?.epoch
        if (epoch === undefined) throw new Error('Missing opened frame epoch')
        expect(initial[0]).toMatchObject({ handleEpoch: epoch })
        await fixture.advanceRegistry()
        const restarted = await fixture.reopen()
        try {
          const before = await restarted.inspectRows()
          const access = await restarted.access()
          const replay = await access.openBatch([frame])
          expect(opened(replay)).toEqual(records)
          expect(replay[0]).toMatchObject({ handleEpoch: epoch + 1, record: { epoch } })
          expect(await access.pending.list()).toEqual(records)
          expect(records[0]?.frame.incarnation).toBe(fixture.key.incarnation)
          expect(await restarted.inspectRows()).toEqual(before)
        } finally {
          await restarted.close()
        }
      }))

    test('completed frame refetch is refused without a key or row', () =>
      run('completed', async (fixture) => {
        const frame = await input(fixture, '000000000001')
        const access = await fixture.access()
        expect(opened(await access.openBatch([frame]))).toHaveLength(1)
        await access.pending.complete(frame.frame.id)
        const restarted = await fixture.reopen()
        try {
          const before = await restarted.inspectRows()
          const access = await restarted.access()
          expect(await access.openBatch([frame])).toEqual([
            {
              kind: 'refused',
              frame: frame.frame,
              reason: 'invalid-ciphertext',
              keyConsumed: false,
            },
          ])
          expect(await access.pending.list()).toEqual([])
          expect(await restarted.inspectRows()).toEqual(before)
        } finally {
          await restarted.close()
        }
      }))

    test('future and unopenable inputs leave pending empty', () =>
      run('future', async (fixture) => {
        const ciphertext = await fixture.sealAhead(encode('future'))
        const future = { ciphertext, frame: fixture.frame(ciphertext, '000000000002') }
        const junk = new Uint8Array([0xff])
        const access = await fixture.access()
        const before = await fixture.inspectRows()
        expect(
          await access.openBatch([
            { ciphertext: junk, frame: fixture.frame(junk, '000000000001') },
            future,
          ]),
        ).toMatchObject([
          { kind: 'refused', reason: 'invalid-ciphertext', keyConsumed: false },
          { kind: 'held', reason: 'future-epoch' },
        ])
        expect(await access.pending.list()).toEqual([])
        expect(await fixture.inspectRows()).toEqual(before)
        await fixture.advanceRegistry()
        const [record] = opened(await (await fixture.access()).openBatch([future]))
        expect(record).toMatchObject({ payload: encode('future'), senderDID: fixture.senderDID })
      }))

    test('frames open across an epoch transition, retained epoch included', () =>
      run('epochs', async (fixture) => {
        const old = await input(fixture, '000000000001')
        await fixture.advanceRegistry()
        const current = await input(fixture, '000000000002')
        const access = await fixture.access()
        const results = await access.openBatch([old, current])
        const records = opened(results)
        expect(records).toHaveLength(2)
        const epoch = records[0]?.epoch
        if (epoch === undefined) throw new Error('Missing retained frame epoch')
        expect(results).toMatchObject([
          { handleEpoch: epoch + 1, record: { epoch } },
          { handleEpoch: epoch + 1, record: { epoch: epoch + 1 } },
        ])
        expect(records.map((record) => record.payload)).toEqual([
          encode('000000000001'),
          encode('000000000002'),
        ])
        expect(await access.pending.list()).toEqual(records)
      }))

    test('pending order survives reopen', () =>
      run('order', async (fixture) => {
        const inputs: Array<ConformanceOpenAppInput> = []
        for (const [segment, position] of [
          [2, '000000000010'],
          [1, '000000000002'],
          [2, '000000000003'],
        ] as const) {
          const frame = await input(fixture, position)
          frame.frame.segment = segment
          inputs.push(frame)
        }
        const access = await fixture.access()
        const records = opened(await access.openBatch(inputs))
        const sorted = [records[1], records[2], records[0]]
        expect(await access.pending.list()).toEqual(sorted)
        const restarted = await fixture.reopen()
        try {
          expect(await (await restarted.access()).pending.list()).toEqual(sorted)
        } finally {
          await restarted.close()
        }
      }))

    test('duplicate and invalid positions write nothing', () =>
      run('positions', async (fixture) => {
        const valid = await input(fixture, '000000000001')
        const access = await fixture.access()
        expect(opened(await access.openBatch([valid]))).toHaveLength(1)
        const empty = await input(fixture, '')
        const long = await input(fixture, 'x'.repeat(65))
        const before = await fixture.inspectRows()
        expect(
          await access.openBatch([
            { ...valid, frame: { ...valid.frame, position: '000000000002' } },
            empty,
            long,
          ]),
        ).toMatchObject([
          { kind: 'refused', reason: 'duplicate', keyConsumed: false },
          { kind: 'refused', reason: 'invalid-position', keyConsumed: false },
          { kind: 'refused', reason: 'invalid-position', keyConsumed: false },
        ])
        expect(await fixture.inspectRows()).toEqual(before)
        expect(await access.pending.list()).toHaveLength(1)
        for (const [at, rejected] of [empty, long].entries()) {
          expect(
            opened(
              await access.openBatch([
                { ...rejected, frame: { ...rejected.frame, position: `00000000000${at + 3}` } },
              ]),
            ),
          ).toHaveLength(1)
        }
      }))
  })
}
