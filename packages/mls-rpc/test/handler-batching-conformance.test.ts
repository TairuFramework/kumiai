import { encodeEventFrame } from '@kumiai/broadcast'
import { decodeClientState, encodeClientState } from '@kumiai/mls'
import { appFrameIdempotencyKey, bindAppCompletionCoverage } from '@kumiai/rpc'
import {
  type HandlerConformanceParams,
  testHandlerBatchingConformance,
  testHandlerCompletionConformance,
} from '@kumiai/rpc-conformance'
import { expect, test } from 'vitest'

import type { MemoryTransaction, PendingAppFrame } from '../src/persistence-types.js'
import { createHandlerConformanceFixture } from './fixtures/handler-conformance.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import { createStorageFixture, writeSideRow } from './fixtures/storage-persistence.js'
import { makeStorageSeed } from './fixtures/storage-seed.js'

for (const mode of ['real-mls', 'double'] as const) {
  const params: HandlerConformanceParams<MemoryTransaction> = {
    label: mode,
    ownershipContext: createAsyncLocalOwnershipContext,
    writeSideRow,
    async lowerEpochCandidate(groupID) {
      const seed = await makeStorageSeed({ id: groupID, incarnation: 1, epoch: 2, mode })
      const state = seed.state.state === null ? undefined : decodeClientState(seed.state.state)
      if (state === undefined) throw new Error('Missing candidate state')
      state.historicalReceiverData.clear()
      seed.state.state = encodeClientState(state)
      return seed
    },
    createFixture: (id, options) => createHandlerConformanceFixture({ id, mode, ...options }),
  }
  testHandlerCompletionConformance(params)
  testHandlerBatchingConformance(params)
}

for (const mode of ['real-mls', 'double'] as const) {
  test(`terminal restart drains once through canonical completion (${mode})`, async () => {
    const groupID = crypto.randomUUID()
    const f = await createStorageFixture({ id: groupID, mode })
    const key = { groupID, incarnation: 1 }
    const frame = {
      ...key,
      id: 'terminal-completion',
      topicID: 'saved-topic',
      protocol: 'chat',
      procedure: 'posted',
      segment: 3,
      position: 'Z',
    }
    const record = {
      frame,
      payload: encodeEventFrame({ prc: 'posted', data: {} }),
      senderDID: 'other',
      epoch: 3,
      idempotencyKey: appFrameIdempotencyKey(frame),
    }
    try {
      await f.entry().run(
        { groupID: key.groupID, mutationID: crypto.randomUUID() },
        async (reads, closing) => {
          const source = await reads.state(1)
          if (source === null || source.deleted) throw new Error('Missing source')
          const state = { ...source, terminal: true, version: source.version + 1 }
          return closing.freeze({
            source: key,
            reason: 'terminal',
            prepared: { expected: await reads.lifetime(), value: state },
            domain: { states: [state], lifetime: null },
          })
        },
        async (stores, state) => {
          await stores.incarnation(1).state.save(state)
          const pending = stores.incarnation(1).pending
          await pending.complete((await pending.list()).map((saved) => saved.frame.id))
          await pending.put([record])
          await stores.incarnation(1).cursor.save(frame.topicID, 'A')
        },
      )
      await f.reopen()
      const completion = f.ports.completion(key)
      expect(f.ports.completion(key), 'completion is canonical for the exact key').toBe(completion)
      let completed = false
      const coverage = bindAppCompletionCoverage(completion, {
        capture: () =>
          completed
            ? []
            : [
                {
                  key,
                  topicID: frame.topicID,
                  generation: 1,
                  previous: 'A',
                  through: 'Z',
                  prefix: [{ frame, state: 'pending' }],
                },
              ],
        current: () => true,
        committed: () => {
          completed = true
        },
      })
      if (coverage === undefined) throw new Error('Missing completion coverage')
      f.armNextWorkFault('before-commit')
      await expect(
        completion.transact([frame.id], async (tx) => {
          await writeSideRow(tx, record.idempotencyKey, new Uint8Array([1]))
        }),
      ).rejects.toThrow()
      expect(
        await f.entry().read(key.groupID, (reads) => reads.pendingFrames(1)),
        'failed completion retains plaintext',
      ).toEqual([record])
      expect(await f.entry().read(key.groupID, (reads) => reads.appCursor(1, frame.topicID))).toBe(
        'A',
      )
      expect(
        await f.inspectSideRow(record.idempotencyKey),
        'host effect rolls back with completion',
      ).toBeNull()
      let effects = 0
      const effect = async (tx: MemoryTransaction, records: Array<PendingAppFrame>) => {
        expect(records, 'restart preserves original idempotency key and epoch').toEqual([record])
        await writeSideRow(tx, record.idempotencyKey, new Uint8Array([1]))
        effects++
      }
      await expect(
        completion.transact([frame.id], effect),
        'terminal completion needs no source admission',
      ).resolves.toBeUndefined()
      await completion.transact([frame.id], effect)
      expect(effects, 'duplicate completion has no duplicate host effect').toBe(1)
      expect(await f.inspectSideRow(record.idempotencyKey)).toEqual(new Uint8Array([1]))
      expect(await f.entry().read(key.groupID, (reads) => reads.pendingFrames(1))).toEqual([])
      expect(
        await f.entry().read(key.groupID, (reads) => reads.appCursor(1, frame.topicID)),
        'completion and cursor co-commit',
      ).toBe('Z')
      coverage.unbind()
    } finally {
      await f.close()
    }
  })
}
