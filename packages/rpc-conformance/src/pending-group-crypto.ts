import { describe, expect, test } from 'vitest'

import type { ConformanceGroupCrypto, ConformanceUnwrapResult } from './group-crypto.js'
import { cloneValue } from './memory-control-store.js'
import type {
  ConformanceGroupTransaction,
  ConformancePreOpenAppFrameRef,
  ConformanceStorageAppFrameRef,
  ConformanceStoragePendingAppFrame,
} from './persistence-fixture.js'

export type ConformanceExemptionScope =
  | {
      kind: 'topics'
      topics: Array<{
        protocol: string
        topicID: string
        after: string | null
        targetHead: string | null
      }>
    }
  | { kind: 'occurrence'; topicID: string; position: string; frameID: string }
  | { kind: 'unbounded'; topicID: string; after: string | null }
  | { kind: 'source'; key: { groupID: string; incarnation: number } }
export type ConformanceAppDrainExemption = {
  id: string
  key: { groupID: string; incarnation: number }
  transition: string
  scope: ConformanceExemptionScope
  cause: 'skip' | 'abandon' | 'manual-recovery' | 'successor' | 'drop-frame' | 'replace' | 'delete'
  at: number
}
export type ConformanceAppDrainNotice = {
  id: string
  exemption: Omit<ConformanceAppDrainExemption, 'transition'> & { transition: string | null }
}
export type ConformancePendingDrain = {
  abandon(
    params:
      | {
          exemption: ConformanceAppDrainExemption
          notice?: never
          drop?: { frameID: string; topicID: string; position: string }
        }
      | {
          exemption?: never
          notice: ConformanceAppDrainNotice & {
            exemption: {
              transition: null
              cause: 'drop-frame'
              scope: { kind: 'occurrence'; frameID: string; topicID: string; position: string }
            }
          }
          drop: { frameID: string; topicID: string; position: string }
        },
  ): Promise<void>
  exemptions(key: {
    groupID: string
    incarnation: number
  }): Promise<Array<ConformanceAppDrainExemption>>
  listAppDrainNotices(): Promise<Array<ConformanceAppDrainNotice>>
  ackAppDrainNotice(id: string): Promise<void>
}

export type ConformanceAppFrameRef = ConformanceStorageAppFrameRef
export type ConformancePendingAppFrame = ConformanceStoragePendingAppFrame

export type ConformanceGroupHandlerMetadata = {
  epoch: number
  incarnation: number
  frame?: ConformanceAppFrameRef
  idempotencyKey?: string
}

export type ConformanceDurableHandler<TContext, TTx extends ConformanceGroupTransaction> =
  | {
      mode?: 'at-least-once'
      handle(
        context: TContext &
          ConformanceGroupHandlerMetadata & {
            frame: ConformanceAppFrameRef
            idempotencyKey: string
          },
      ): Promise<void>
    }
  | {
      mode: 'transactional'
      handle(
        context: TContext &
          ConformanceGroupHandlerMetadata & {
            frame: ConformanceAppFrameRef
            idempotencyKey: string
            tx: TTx
          },
      ): Promise<void>
    }

export type ConformanceMetadataHandler<THandler> = THandler extends (
  context: infer TContext,
) => infer TResult
  ? (context: TContext & ConformanceGroupHandlerMetadata) => TResult
  : never

// Base handler contexts come from the consumer, keeping the policy mirror independent of RPC.
export type ConformanceGroupProcedureHandlers<
  TProtocol extends Record<string, { type: string; retain?: string }>,
  THandlers extends {
    [TProcedure in keyof TProtocol & string]: (context: never) => unknown
  },
  TTx extends ConformanceGroupTransaction = ConformanceGroupTransaction,
> = {
  [TProcedure in keyof TProtocol & string]: TProtocol[TProcedure] extends {
    type: 'event'
    retain: 'log'
  }
    ?
        | ConformanceDurableHandler<Parameters<THandlers[TProcedure]>[0], TTx>
        | ((
            context: Parameters<THandlers[TProcedure]>[0] & ConformanceGroupHandlerMetadata,
          ) => void | Promise<void>)
    : ConformanceMetadataHandler<THandlers[TProcedure]>
}

export type PendingCryptoUnwrapParams = {
  bytes: Uint8Array
  expectedAAD?: Uint8Array
  frame?: ConformancePreOpenAppFrameRef
}

export type PendingCrypto = Omit<ConformanceGroupCrypto, 'unwrap'> & {
  unwrap(
    params: PendingCryptoUnwrapParams,
  ): ConformanceUnwrapResult | Promise<ConformanceUnwrapResult>
  pending: ConformancePendingDrain & {
    list(): Promise<Array<ConformancePendingAppFrame>>
    complete(id: string): Promise<void>
  }
}

export type PendingCryptoFixture = {
  senderDID: string
  sender: ConformanceGroupCrypto
  receiver: PendingCrypto
  /** Construct a new port over the saved state and the same pending-record store. */
  restore(): Promise<PendingCrypto>
  prepareAppDrainAdoption(): Promise<{ transition: string; adopt(): Promise<void> }>
  failAbandonAfterFirstWrite(): void
  appDrainCursor(topicID: string): Promise<string | null>
  appDrainAdoptedCount(): Promise<number>
  failPersist(yes: boolean): void
  saveHandle(): Promise<void>
  /** Make an otherwise valid frame resolve without an authenticated sender. */
  unnamedSender?(): () => void
  encode?(text: string): Uint8Array
  frame?(ciphertext: Uint8Array, ref: ConformancePreOpenAppFrameRef): ConformancePreOpenAppFrameRef
  probeRestored?(): Promise<{
    unwrap(params: {
      bytes: Uint8Array
      expectedAAD?: Uint8Array
    }): Promise<ConformanceUnwrapResult>
  }>
  /** Verify that staging did not replace the receiver's live context owner. */
  liveContextOwned(): boolean
  /** Snapshot the live handle state to check a rejected staged open leaves it untouched. */
  liveState(): Uint8Array
  persistCalls(): number
  retainedEpochs?: number
  advance(): Promise<void>
}

export type PendingCryptoConformanceParams = {
  label: string
  createFixture(id: string): Promise<PendingCryptoFixture>
  isStorageError(error: unknown): boolean
}

const bytes = new TextEncoder()
const frame = (id: string, segment = 1, position = '1'): ConformancePreOpenAppFrameRef => ({
  groupID: 'pending-group',
  incarnation: 1,
  id,
  topicID: 'app-topic',
  protocol: 'chat',
  segment,
  position,
})

function encode(fixture: PendingCryptoFixture, text: string): Uint8Array {
  return fixture.encode?.(text) ?? bytes.encode(text)
}

function reference(
  fixture: PendingCryptoFixture,
  ciphertext: Uint8Array,
  id: string,
  segment = 1,
  position = '1',
): ConformancePreOpenAppFrameRef {
  const ref = frame(id, segment, position)
  return fixture.frame?.(ciphertext, ref) ?? ref
}

async function replay(
  fixture: PendingCryptoFixture,
  call: () => unknown,
  first: ConformanceUnwrapResult,
): Promise<void> {
  const calls = fixture.persistCalls()
  let result: unknown
  try {
    result = await call()
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return
  } finally {
    expect(fixture.persistCalls()).toBe(calls)
  }
  expect(result).toMatchObject({
    payload: first.payload,
    senderDID: first.senderDID,
    epoch: first.epoch,
    frameEpoch: first.frameEpoch,
  })
}

/** Ports may refuse a frame synchronously or through a rejected promise. */
async function refuses(call: () => unknown): Promise<void> {
  await expect((async () => await call())()).rejects.toThrow()
}

export function testPendingGroupCryptoConformance(params: PendingCryptoConformanceParams): void {
  const { label, createFixture, isStorageError } = params
  describe(`GroupCrypto pending conformance — ${label}`, () => {
    test('abandon, exemptions and self-contained notices survive restart; ack removes only the notice', async () => {
      const fixture = await createFixture('app-drain-notice')
      const pending = fixture.receiver.pending
      expect(pending).toHaveProperty('abandon', expect.any(Function))
      const key = reference(fixture, new Uint8Array(), 'key')
      const row: ConformanceAppDrainExemption = {
        id: 'give-up',
        key: { groupID: key.groupID, incarnation: key.incarnation },
        transition: 'transition',
        scope: { kind: 'unbounded', topicID: 'app-topic', after: null },
        cause: 'abandon',
        at: 17,
      }
      const expected = cloneValue(row)
      const clock = fixture.receiver.durableClock
      if (clock === undefined) throw new Error('Missing pending durable clock')
      const before = clock.current()
      await pending.exemptions(expected.key)
      await pending.listAppDrainNotices()
      expect(clock.current()).toBe(before)
      await pending.abandon({ exemption: row })
      expect(clock.current()).toBeGreaterThan(before)
      const afterAbandon = clock.current()
      await pending.abandon({ exemption: row })
      expect(clock.current(), 'identical decisions perform no durable write').toBe(afterAbandon)
      row.scope = { kind: 'source', key: row.key }
      const restoredCrypto = await fixture.restore()
      const restored = restoredCrypto.pending
      const restoredClock = restoredCrypto.durableClock
      if (restoredClock === undefined) throw new Error('Missing restored pending durable clock')
      expect(await restored.exemptions(expected.key)).toEqual([expected])
      const notices = await restored.listAppDrainNotices()
      expect(notices).toEqual([{ id: 'give-up', exemption: expected }])
      if (notices[0] !== undefined) notices[0].exemption.at = 99
      expect(await restored.listAppDrainNotices()).toEqual([{ id: 'give-up', exemption: expected }])
      await expect(restored.abandon({ exemption: { ...expected, at: 99 } })).rejects.toThrow()
      const otherKey = { ...expected.key, incarnation: expected.key.incarnation + 1 }
      await expect(restored.exemptions(otherKey)).rejects.toThrow()
      await expect(
        restored.abandon({ exemption: { ...expected, id: 'wrong-source', key: otherKey } }),
      ).rejects.toThrow()
      const beforeAck = restoredClock.current()
      await restored.ackAppDrainNotice('missing')
      await restored.ackAppDrainNotice(expected.id)
      expect(restoredClock.current()).toBeGreaterThan(beforeAck)
      await restored.ackAppDrainNotice(expected.id)
      expect(await restored.listAppDrainNotices()).toEqual([])
      expect(await restored.exemptions(expected.key)).toEqual([expected])
      const afterAck = restoredClock.current()
      await restored.abandon({ exemption: expected })
      expect(await restored.listAppDrainNotices()).toEqual([])
      expect(restoredClock.current(), 'identical decisions stay consumed after ack').toBe(afterAck)
    })

    test.each([false, true])(
      'replayed abandon after adoption writes nothing (acknowledged=%s)',
      async (acknowledged) => {
        const fixture = await createFixture('drain-adopt-replay')
        const adoption = await fixture.prepareAppDrainAdoption()
        const ref = reference(fixture, new Uint8Array(), 'key')
        const key = { groupID: ref.groupID, incarnation: ref.incarnation }
        const row: ConformanceAppDrainExemption = {
          id: 'adopted-give-up',
          key,
          transition: adoption.transition,
          scope: { kind: 'source', key },
          cause: 'abandon',
          at: 17,
        }
        await fixture.receiver.pending.abandon({ exemption: row })
        await adoption.adopt()
        const restored = await fixture.restore()
        expect(await restored.pending.exemptions(key)).toEqual([])
        if (acknowledged) await restored.pending.ackAppDrainNotice(row.id)
        const clock = restored.durableClock
        if (clock === undefined) throw new Error('Missing pending durable clock')
        const before = clock.current()
        await restored.pending.abandon({ exemption: row })
        expect(await restored.pending.exemptions(key)).toEqual([])
        expect(await restored.pending.listAppDrainNotices()).toEqual(
          acknowledged ? [] : [{ id: row.id, exemption: row }],
        )
        expect(clock.current(), 'consumed decisions perform no durable write').toBe(before)
      },
    )

    test('blind M2: first give-up after adoption refuses without notice or write', async () => {
      const fixture = await createFixture('drain-first-after-adoption')
      const adoption = await fixture.prepareAppDrainAdoption()
      await adoption.adopt()
      const ref = reference(fixture, new Uint8Array(), 'key')
      const key = { groupID: ref.groupID, incarnation: ref.incarnation }
      const before = fixture.receiver.durableClock?.current()
      await expect(
        fixture.receiver.pending.abandon({
          exemption: {
            id: 'too-late',
            key,
            transition: adoption.transition,
            scope: { kind: 'source', key },
            cause: 'skip',
            at: 17,
          },
        }),
      ).rejects.toThrow('already adopted')
      expect(await fixture.receiver.pending.exemptions(key)).toEqual([])
      expect(await fixture.receiver.pending.listAppDrainNotices()).toEqual([])
      expect(fixture.receiver.durableClock?.current()).toBe(before)
      expect(await fixture.appDrainAdoptedCount()).toBe(0)
    })

    test('adopted-transition tombstone count is bounded by decisions', async () => {
      const fixture = await createFixture('drain-adopt-bound')
      for (let index = 0; index < 3; index++) {
        await (await fixture.prepareAppDrainAdoption()).adopt()
        expect(await fixture.appDrainAdoptedCount()).toBe(0)
      }
      const adoption = await fixture.prepareAppDrainAdoption()
      const ref = reference(fixture, new Uint8Array(), 'key')
      const key = { groupID: ref.groupID, incarnation: ref.incarnation }
      const row: ConformanceAppDrainExemption = {
        id: 'adopted-give-up',
        key,
        transition: adoption.transition,
        scope: { kind: 'source', key },
        cause: 'abandon',
        at: 17,
      }
      await fixture.receiver.pending.abandon({ exemption: row })
      await adoption.adopt()
      expect(await fixture.receiver.pending.exemptions(key)).toEqual([])
      expect(await fixture.appDrainAdoptedCount()).toBe(1)
      await fixture.restore()
      expect(await fixture.appDrainAdoptedCount()).toBe(1)
      await (await fixture.prepareAppDrainAdoption()).adopt()
      expect(await fixture.appDrainAdoptedCount()).toBe(1)
    })

    for (const change of ['payload', 'id', 'transition'] as const) {
      test.each([false, true])(
        `conflicting adopted exemption ${change} refuses without writes (acknowledged=%s)`,
        async (acknowledged) => {
          const fixture = await createFixture('drain-adopt-conflict')
          const adoption = await fixture.prepareAppDrainAdoption()
          const ref = reference(fixture, new Uint8Array(), 'key')
          const key = { groupID: ref.groupID, incarnation: ref.incarnation }
          const row: ConformanceAppDrainExemption = {
            id: 'adopted-give-up',
            key,
            transition: adoption.transition,
            scope: { kind: 'source', key },
            cause: 'abandon',
            at: 17,
          }
          await fixture.receiver.pending.abandon({ exemption: row })
          await adoption.adopt()
          const restored = await fixture.restore()
          if (acknowledged) await restored.pending.ackAppDrainNotice(row.id)
          const clock = restored.durableClock
          if (clock === undefined) throw new Error('Missing pending durable clock')
          const before = clock.current()
          const conflict = {
            ...row,
            ...(change === 'payload' ? { at: 99 } : { [change]: `different-${change}` }),
          }
          await expect(restored.pending.abandon({ exemption: conflict })).rejects.toThrow(
            'Conflicting app drain exemption',
          )
          await restored.pending.abandon({ exemption: row })
          expect(await restored.pending.exemptions(key)).toEqual([])
          expect(await restored.pending.listAppDrainNotices()).toEqual(
            acknowledged ? [] : [{ id: row.id, exemption: row }],
          )
          expect(clock.current(), 'rejected and identical replays perform no durable write').toBe(
            before,
          )
        },
      )
    }

    test.each(['position', 'topic'] as const)(
      'drop preserves a saved record outside the exact occurrence: %s',
      async (different) => {
        const fixture = await createFixture('drain-exact-occurrence')
        const ciphertext = await fixture.sender.wrap({ bytes: encode(fixture, 'owed delivery') })
        const ref = reference(fixture, ciphertext, 'same-ciphertext', 1, '000000000005')
        await fixture.receiver.unwrap({ bytes: ciphertext, frame: ref })
        const before = await fixture.receiver.pending.list()
        expect(before).toHaveLength(1)
        const key = { groupID: ref.groupID, incarnation: ref.incarnation }
        const drop = {
          frameID: ref.id,
          topicID: different === 'topic' ? 'other-topic' : ref.topicID,
          position: different === 'position' ? '000000000002' : ref.position,
        }
        await fixture.receiver.pending.abandon({
          exemption: {
            id: 'drop-other-occurrence',
            key,
            transition: 'transition',
            scope: { kind: 'occurrence', ...drop },
            cause: 'drop-frame',
            at: 17,
          },
          drop,
        })
        expect(await fixture.receiver.pending.list()).toEqual(before)
        expect(await (await fixture.restore()).pending.list()).toEqual(before)
      },
    )

    test('drops without obligations stay row-free and replay idempotently after ack', async () => {
      const fixture = await createFixture('row-free-drops')
      let pending = fixture.receiver.pending
      for (let n = 1; n <= 4; n++) {
        const ciphertext = await fixture.sender.wrap({ bytes: encode(fixture, `drop ${n}`) })
        const ref = reference(fixture, ciphertext, `drop-${n}`, 1, `00000000000${n}`)
        const key = { groupID: ref.groupID, incarnation: ref.incarnation }
        const drop = { frameID: ref.id, topicID: ref.topicID, position: ref.position }
        const notice = {
          id: `drop-${n}`,
          exemption: {
            id: `drop-${n}`,
            key,
            transition: null,
            scope: { kind: 'occurrence' as const, ...drop },
            cause: 'drop-frame' as const,
            at: 17,
          },
        }
        const request = { notice, drop }
        if (n === 1) {
          fixture.failAbandonAfterFirstWrite()
          await expect(pending.abandon(request)).rejects.toThrow()
          expect(await pending.listAppDrainNotices()).toEqual([])
          expect(await fixture.appDrainCursor(ref.topicID)).toBeNull()
        }
        await expect(pending.abandon(request)).resolves.toBeUndefined()
        expect(await pending.exemptions(key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([notice])
        expect(await fixture.appDrainCursor(ref.topicID)).toBe(ref.position)
        await expect(fixture.receiver.unwrap({ bytes: ciphertext, frame: ref })).rejects.toThrow()
        await pending.ackAppDrainNotice(notice.id)
        const restored = (await fixture.restore()).pending
        await restored.abandon(request)
        expect(await restored.exemptions(key)).toEqual([])
        expect(await restored.listAppDrainNotices()).toEqual([])
        expect(await fixture.appDrainAdoptedCount()).toBe(0)
        pending = restored
      }
    })

    test('row-free notices refuse every cause except a matching drop-frame', async () => {
      const fixture = await createFixture('invalid-row-free-notice')
      const pending = fixture.receiver.pending
      const ref = reference(fixture, new Uint8Array(), 'drop', 1, '000000000002')
      const key = { groupID: ref.groupID, incarnation: ref.incarnation }
      for (const cause of ['skip', 'abandon', 'manual-recovery', 'successor'] as const) {
        const notice = {
          id: `invalid-${cause}`,
          exemption: {
            id: `invalid-${cause}`,
            key,
            transition: null,
            scope: {
              kind: 'occurrence',
              frameID: ref.id,
              topicID: ref.topicID,
              position: ref.position,
            },
            cause,
            at: 17,
          },
        }
        await expect(Reflect.apply(pending.abandon, pending, [{ notice }])).rejects.toThrow()
        expect(await pending.exemptions(key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([])
        expect(await fixture.appDrainCursor(ref.topicID)).toBeNull()
      }
    })

    test('drop requires its matching occurrence scope and drop-frame cause', async () => {
      const fixture = await createFixture('drain-drop-scope')
      const ref = reference(fixture, new Uint8Array(), 'drop', 1, '000000000002')
      const key = { groupID: ref.groupID, incarnation: ref.incarnation }
      const drop = { frameID: ref.id, topicID: ref.topicID, position: ref.position }
      const row: ConformanceAppDrainExemption = {
        id: 'drop-scope',
        key,
        transition: 'transition',
        scope: { kind: 'occurrence', ...drop },
        cause: 'drop-frame',
        at: 17,
      }
      const pending = fixture.receiver.pending
      for (const input of [
        { exemption: row },
        { exemption: { ...row, cause: 'abandon' as const }, drop },
        { exemption: { ...row, scope: { kind: 'source' as const, key } }, drop },
        ...[
          { frameID: 'other-frame' },
          { topicID: 'other-topic' },
          { position: '000000000003' },
        ].map((changed) => ({
          exemption: { ...row, scope: { kind: 'occurrence' as const, ...drop, ...changed } },
          drop,
        })),
      ]) {
        await expect(pending.abandon(input)).rejects.toThrow()
        expect(await pending.exemptions(key)).toEqual([])
        expect(await pending.listAppDrainNotices()).toEqual([])
        expect(await fixture.appDrainCursor(drop.topicID)).toBeNull()
      }
    })

    test('an oversized drop position refuses before any exemption or notice is saved', async () => {
      const fixture = await createFixture('app-drain-invalid-drop')
      const pending = fixture.receiver.pending
      const ref = reference(fixture, new Uint8Array(), 'invalid-drop', 1, 'x'.repeat(65))
      const key = { groupID: ref.groupID, incarnation: ref.incarnation }
      const drop = { frameID: ref.id, topicID: ref.topicID, position: ref.position }
      const exemption: ConformanceAppDrainExemption = {
        id: 'invalid-drop',
        key,
        transition: 'transition',
        scope: { kind: 'occurrence', ...drop },
        cause: 'drop-frame',
        at: 17,
      }
      await expect(pending.abandon({ exemption, drop })).rejects.toThrow()
      expect(await pending.exemptions(key)).toEqual([])
      expect(await pending.listAppDrainNotices()).toEqual([])
    })

    test('abandon rolls back both rows and drop coverage after a fault following the first row write', async () => {
      const fixture = await createFixture('app-drain-atomic')
      const pending = fixture.receiver.pending
      expect(pending).toHaveProperty('abandon', expect.any(Function))
      const sealed = await fixture.sender.wrap({ bytes: encode(fixture, 'dropped') })
      const ref = reference(fixture, sealed, 'drop', 1, '000000000002')
      const key = { groupID: ref.groupID, incarnation: ref.incarnation }
      const row: ConformanceAppDrainExemption = {
        id: 'drop',
        key,
        transition: 'transition',
        scope: {
          kind: 'occurrence',
          topicID: ref.topicID,
          position: ref.position,
          frameID: ref.id,
        },
        cause: 'drop-frame',
        at: 17,
      }
      const drop = { frameID: ref.id, topicID: ref.topicID, position: ref.position }
      fixture.failAbandonAfterFirstWrite()
      await expect(pending.abandon({ exemption: row, drop })).rejects.toThrow()
      expect(await pending.exemptions(key)).toEqual([])
      expect(await pending.listAppDrainNotices()).toEqual([])
      expect(await fixture.appDrainCursor(ref.topicID)).toBeNull()
      // Rollback must leave the ciphertext openable, including its done marker.
      await fixture.receiver.unwrap({ bytes: sealed, frame: ref })
      await pending.abandon({ exemption: row, drop })
      expect(await pending.list()).toEqual([])
      expect(await fixture.appDrainCursor(ref.topicID)).toBe(ref.position)
      const restored = await fixture.restore()
      await refuses(() => restored.unwrap({ bytes: sealed, frame: ref }))
      expect(await restored.pending.exemptions(key)).toEqual([row])
      expect(await restored.pending.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
    })

    test('every durable open, completion and external host write moves the clock on commit; reads and rollback do not', async () => {
      const fixture = await createFixture('durable-clock')
      const clock = fixture.receiver.durableClock
      expect(clock).toBeDefined()
      if (clock === undefined) throw new Error('Missing durable clock')
      const start = clock.current()
      await fixture.receiver.pending.list()
      expect(clock.current()).toBe(start)
      const sealed = await fixture.sender.wrap({ bytes: encode(fixture, 'clock') })
      fixture.failPersist(true)
      await expect(
        Promise.resolve().then(() =>
          fixture.receiver.unwrap({
            bytes: sealed,
            frame: reference(fixture, sealed, 'clock'),
          }),
        ),
      ).rejects.toThrow()
      expect(clock.current()).toBe(start)
      fixture.failPersist(false)
      await fixture.receiver.unwrap({ bytes: sealed, frame: reference(fixture, sealed, 'clock') })
      expect(clock.current()).toBeGreaterThan(start)
      const opened = clock.current()
      const records = await fixture.receiver.pending.list()
      expect(clock.current()).toBe(opened)
      const restored = await fixture.restore()
      const restoredClock = restored.durableClock
      expect(restoredClock).toBeDefined()
      if (restoredClock === undefined) throw new Error('Missing restored durable clock')
      const beforeCompletion = restoredClock.current()
      const id = records[0]?.frame.id
      if (id === undefined) throw new Error('Missing opened record')
      await restored.pending.complete(id)
      expect(restoredClock.current()).toBeGreaterThan(beforeCompletion)
      const completed = restoredClock.current()
      await fixture.saveHandle()
      expect(restoredClock.current()).toBeGreaterThan(completed)
    })

    test.each(['{', '{"payload":{"typ":"request","prc":"posted"}}'])(
      'malformed authenticated plaintext is a dead-frame refusal, not a storage fault: %s',
      async (text) => {
        const fixture = await createFixture('malformed-plaintext')
        const sealed = await fixture.sender.wrap({ bytes: bytes.encode(text) })
        const error = await Promise.resolve()
          .then(() =>
            fixture.receiver.unwrap({
              bytes: sealed,
              frame: reference(fixture, sealed, 'malformed'),
            }),
          )
          .then(
            () => undefined,
            (error: unknown) => error,
          )
        expect(error).toBeInstanceOf(Error)
        expect(isStorageError(error)).toBe(false)
        expect(error).toMatchObject({ message: 'unwrap: malformed app event plaintext' })
        expect(await fixture.receiver.pending.list()).toEqual([])
        const valid = await fixture.sender.wrap({ bytes: encode(fixture, 'valid sibling') })
        await fixture.receiver.unwrap({
          bytes: valid,
          frame: reference(fixture, valid, 'valid', 1, '2'),
        })
        expect(await fixture.receiver.pending.list()).toHaveLength(1)
      },
    )

    test('a past frame is refused before a durable open or store write', async () => {
      const fixture = await createFixture('epoch-refusal')
      const sealed = await fixture.sender.wrap({ bytes: encode(fixture, 'old frame') })
      const frameEpoch = fixture.sender.frameEpoch(sealed)
      if (frameEpoch == null) throw new Error('sender did not frame an epoch')
      const advances = (fixture.retainedEpochs ?? 4) + 1
      for (let i = 0; i < advances; i++) await fixture.advance()
      const calls = fixture.persistCalls()
      await expect(
        Promise.resolve().then(() =>
          fixture.receiver.unwrap({ bytes: sealed, frame: reference(fixture, sealed, 'old') }),
        ),
      ).rejects.toMatchObject({
        name: 'FrameEpochError',
        frameEpoch,
        handleEpoch: frameEpoch + advances,
      })
      expect(fixture.persistCalls()).toBe(calls)
      expect(await fixture.receiver.pending.list()).toEqual([])
    })

    test('a retained past-epoch durable unwrap saves one record', async () => {
      const fixture = await createFixture('retained-success')
      const payload = encode(fixture, 'retained')
      const sealed = await fixture.sender.wrap({ bytes: payload })
      const from = fixture.receiver.epoch()
      const advances = fixture.retainedEpochs ?? 4
      for (let i = 0; i < advances; i++) await fixture.advance()
      const calls = fixture.persistCalls()
      const ref = reference(fixture, sealed, 'retained')
      const first = await fixture.receiver.unwrap({ bytes: sealed, frame: ref })
      expect(first).toEqual({
        payload,
        senderDID: fixture.senderDID,
        epoch: from + advances,
        frameEpoch: from,
      })
      expect(fixture.persistCalls()).toBe(calls + 1)
      const records = await fixture.receiver.pending.list()
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ frame: ref, payload, senderDID: fixture.senderDID })
      await replay(fixture, () => fixture.receiver.unwrap({ bytes: sealed, frame: ref }), first)
      const restarted = await fixture.restore()
      await replay(fixture, () => restarted.unwrap({ bytes: sealed, frame: ref }), first)
      expect(fixture.persistCalls()).toBe(calls + 1)
      const restoredRecords = await restarted.pending.list()
      expect(restoredRecords).toHaveLength(1)
      expect(restoredRecords[0]).toMatchObject({
        frame: ref,
        payload,
        senderDID: fixture.senderDID,
      })
    })

    test('durable open saves a record and spent state; replay cannot save another', async () => {
      const fixture = await createFixture('success')
      const { sender, senderDID, receiver, restore, saveHandle } = fixture
      const payload = encode(fixture, 'first')
      const aad = bytes.encode('topic AAD')
      const sealed = await sender.wrap({ bytes: payload, aad })
      const ref = reference(fixture, sealed, 'first')
      const epoch = receiver.epoch()
      const first = await receiver.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref })
      expect(first).toMatchObject({
        payload,
        senderDID,
        epoch,
      })
      const records = await receiver.pending.list()
      expect(records).toHaveLength(1)
      expect(records[0]).toMatchObject({ frame: ref, payload, senderDID })
      await replay(
        fixture,
        () => receiver.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref }),
        first,
      )
      expect(await receiver.pending.list()).toHaveLength(1)
      await receiver.wrap({ bytes: encode(fixture, 'later send') })
      await saveHandle()
      const restarted = await restore()
      expect(await restarted.pending.list()).toHaveLength(1)
      await replay(
        fixture,
        () => restarted.unwrap({ bytes: sealed, expectedAAD: aad, frame: ref }),
        first,
      )
      expect(await restarted.pending.list()).toHaveLength(1)
    })

    test('wrong AAD leaves a durable frame openable without persisting', async () => {
      const fixture = await createFixture('wrong-aad')
      const payload = encode(fixture, 'aad retry')
      const aad = bytes.encode('correct AAD')
      const sealed = await fixture.sender.wrap({ bytes: payload, aad })
      const before = fixture.liveState()
      const calls = fixture.persistCalls()
      await refuses(() =>
        fixture.receiver.unwrap({
          bytes: sealed,
          expectedAAD: bytes.encode('wrong AAD'),
          frame: reference(fixture, sealed, 'wrong-aad'),
        }),
      )
      expect(fixture.persistCalls()).toBe(calls)
      expect(fixture.liveState()).toEqual(before)
      expect(await fixture.receiver.pending.list()).toEqual([])
      expect(
        await fixture.receiver.unwrap({
          bytes: sealed,
          expectedAAD: aad,
          frame: reference(fixture, sealed, 'wrong-aad'),
        }),
      ).toMatchObject({ payload, senderDID: fixture.senderDID })
      expect(fixture.persistCalls()).toBe(calls + 1)
    })

    test('failed storage leaves live and stored ratchets able to open the frame', async () => {
      const fixture = await createFixture('storage-failure')
      const sealed = await fixture.sender.wrap({ bytes: encode(fixture, 'retry') })
      fixture.failPersist(true)
      let failure: unknown
      try {
        await fixture.receiver.unwrap({ bytes: sealed, frame: reference(fixture, sealed, 'retry') })
      } catch (error) {
        failure = error
      }
      expect(isStorageError(failure)).toBe(true)
      expect(await fixture.receiver.pending.list()).toEqual([])
      expect(fixture.liveContextOwned()).toBe(true)
      const restarted = fixture.probeRestored
        ? await fixture.probeRestored()
        : await fixture.restore()
      expect(await restarted.unwrap({ bytes: sealed })).toMatchObject({
        payload: encode(fixture, 'retry'),
      })
      fixture.failPersist(false)
      expect(
        await fixture.receiver.unwrap({
          bytes: sealed,
          frame: reference(fixture, sealed, 'retry'),
        }),
      ).toMatchObject({
        payload: encode(fixture, 'retry'),
      })
      expect(fixture.liveContextOwned()).toBe(true)
    })

    test('unnamed sender is rejected before persistence without consuming the key', async ({
      skip,
    }) => {
      const fixture = await createFixture('unnamed')
      if (fixture.unnamedSender == null) {
        skip(
          'No unnamed-sender instrument; substitute coverage: legacy ports-conformance and registry-double unnamed-sender refusal/retry tests',
        )
        return
      }
      const sealed = await fixture.sender.wrap({ bytes: encode(fixture, 'unnamed') })
      const undo = fixture.unnamedSender()
      try {
        await refuses(() =>
          fixture.receiver.unwrap({ bytes: sealed, frame: reference(fixture, sealed, 'unnamed') }),
        )
        expect(await fixture.receiver.pending.list()).toEqual([])
        expect(fixture.liveContextOwned()).toBe(true)
      } finally {
        undo()
      }
      const restarted = await fixture.restore()
      expect(await restarted.unwrap({ bytes: sealed })).toMatchObject({
        payload: encode(fixture, 'unnamed'),
      })
      expect(
        await fixture.receiver.unwrap({
          bytes: sealed,
          frame: reference(fixture, sealed, 'unnamed'),
        }),
      ).toMatchObject({
        payload: encode(fixture, 'unnamed'),
      })
    })

    test('records survive restart, sort by segment and position, and complete idempotently', async () => {
      const fixture = await createFixture('records')
      const refs = new Map<string, ConformancePreOpenAppFrameRef>()
      for (const [id, segment, position] of [
        ['late', 2, '000000000010'],
        ['first', 1, '000000000002'],
        ['middle', 2, '000000000003'],
      ] as const) {
        const sealed = await fixture.sender.wrap({ bytes: encode(fixture, id) })
        const ref = reference(fixture, sealed, id, segment, position)
        refs.set(id, ref)
        await fixture.receiver.unwrap({ bytes: sealed, frame: ref })
      }
      const saved = await fixture.receiver.pending.list()
      const restarted = await fixture.restore()
      expect(await restarted.pending.list()).toEqual(saved)
      expect((await restarted.pending.list()).map((record) => record.frame.id)).toEqual([
        refs.get('first')?.id,
        refs.get('middle')?.id,
        refs.get('late')?.id,
      ])
      await restarted.pending.complete('missing')
      const middleID = refs.get('middle')?.id
      if (middleID == null) throw new Error('Missing middle frame')
      await restarted.pending.complete(middleID)
      await restarted.pending.complete(middleID)
      expect((await restarted.pending.list()).map((record) => record.frame.id)).toEqual([
        refs.get('first')?.id,
        refs.get('late')?.id,
      ])
    })

    test('completed IDs are never listed again after restart or a later open', async () => {
      const fixture = await createFixture('completed-id')
      const sealed = await fixture.sender.wrap({ bytes: encode(fixture, 'first') })
      const ref = reference(fixture, sealed, 'completed-id')
      await fixture.receiver.unwrap({ bytes: sealed, frame: ref })
      await fixture.receiver.pending.complete(ref.id)
      const restarted = await fixture.restore()
      expect((await restarted.pending.list()).map((row) => row.frame.id)).not.toContain(ref.id)
      const later = await fixture.sender.wrap({ bytes: encode(fixture, 'later') })
      // A host may refuse reuse outright, but must never resurrect the completed ID.
      try {
        await restarted.unwrap({ bytes: later, frame: ref })
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
      }
      expect((await restarted.pending.list()).map((row) => row.frame.id)).not.toContain(ref.id)
      expect(
        (await (await fixture.restore()).pending.list()).map((row) => row.frame.id),
      ).not.toContain(ref.id)
    })

    test.each([
      { positions: ['a', 'B'], expected: ['B', 'a'] },
      { positions: ['9', '10'], expected: ['10', '9'] },
    ])('pending positions use code-unit order: $positions', async ({ positions, expected }) => {
      const fixture = await createFixture(`positions-${positions.join('-')}`)
      for (const position of positions) {
        const sealed = await fixture.sender.wrap({ bytes: encode(fixture, position) })
        await fixture.receiver.unwrap({
          bytes: sealed,
          frame: reference(fixture, sealed, position, 1, position),
        })
      }
      expect((await fixture.receiver.pending.list()).map((row) => row.frame.position)).toEqual(
        expected,
      )
      const restarted = await fixture.restore()
      expect((await restarted.pending.list()).map((row) => row.frame.position)).toEqual(expected)
    })

    test('a storage failure is distinct from an unopenable frame', async () => {
      const fixture = await createFixture('dead')
      let failure: unknown
      try {
        await fixture.receiver.unwrap({
          bytes: new Uint8Array([0xff]),
          frame: reference(fixture, new Uint8Array([0xff]), 'dead'),
        })
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(Error)
      expect(isStorageError(failure)).toBe(false)
      expect(await fixture.receiver.pending.list()).toEqual([])
    })

    test('a below-epoch frame fails closed without persisting or changing live state', async () => {
      const fixture = await createFixture('past-epoch')
      const sealed = await fixture.sender.wrap({ bytes: encode(fixture, 'past') })
      const frameEpoch = fixture.sender.frameEpoch(sealed)
      if (frameEpoch == null) throw new Error('sender did not frame an epoch')
      const advances = (fixture.retainedEpochs ?? 4) + 1
      for (let i = 0; i < advances; i++) await fixture.advance()
      const before = fixture.liveState()
      const calls = fixture.persistCalls()
      for (let attempt = 0; attempt < 2; attempt++) {
        let failure: unknown
        try {
          await fixture.receiver.unwrap({
            bytes: sealed,
            frame: reference(fixture, sealed, 'past'),
          })
        } catch (error) {
          failure = error
        }
        expect(failure).toMatchObject({
          name: 'FrameEpochError',
          frameEpoch,
          handleEpoch: frameEpoch + advances,
        })
        expect(isStorageError(failure)).toBe(false)
        expect(fixture.persistCalls()).toBe(calls)
        expect(fixture.liveState()).toEqual(before)
        expect(await fixture.receiver.pending.list()).toEqual([])
      }
    })
  })
}
