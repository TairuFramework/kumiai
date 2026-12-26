import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { createOwedIntent } from '../src/peer-owed-intent.js'
import { createPeerState } from '../src/peer-state.js'
import { mergeOwedIntent, type OwedEntriesIntent } from '../src/recovery-journal.js'
import {
  decodeOwedIntent,
  encodeOwedIntent,
  type OpenRecoveryRecord,
  RecoveryRecordError,
} from '../src/recovery-record.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

const refused = (publishID: string): OpenRecoveryRecord => ({
  publishID,
  identity: new Uint8Array(32),
  content: new Uint8Array(),
  position: '000000000001',
  fingerprint: null,
  abandoned: false,
  attempt: {
    expectedHead: null,
    commit: new Uint8Array(),
    epoch: 2,
    requestID: 'request',
    request: new Uint8Array(),
    freshIn: null,
    delegated: null,
  },
})

function fixture() {
  const memory = createMemoryRecoveryJournal()
  const putIntent = vi.fn(memory.putIntent)
  const getIntent = vi.fn(memory.getIntent)
  const recoveryJournal = { ...memory, putIntent, getIntent }
  const mls = createMemoryGroupMLS({ epoch: 1 })
  const state = createPeerState({ epoch: 1 })
  const intent = createOwedIntent({
    state,
    host: { mls, recoveryJournal },
    reportedBlocks: new Map(),
    assertLive: () => {},
    blockRecovery: (error) => {
      throw error
    },
  })
  const merge = (entries: Array<string>): Promise<void> =>
    intent.updateIntent(recoveryJournal, (current) =>
      mergeOwedIntent({
        current,
        awaiting: { publishID: 'publish', attemptID: 'attempt', trigger: 'automatic', entries },
      }),
    )
  const stored = async (): Promise<OwedEntriesIntent | null> => {
    const bytes = await memory.getIntent()
    return bytes == null ? null : decodeOwedIntent(bytes)
  }
  const retain = (publishID: string): Promise<void> =>
    intent.retainUnadoptedIntent(refused(publishID), recoveryJournal)
  const expectRetained = async (entries: Array<string>): Promise<void> => {
    expect(await stored()).toEqual({ owed: [], inFlight: entries, awaitingBootstrap: null })
    expect(state.awaitingBootstrap).toBeNull()
    expect(state.inFlightEntries).toEqual(entries)
    expect(intent.isUncertain()).toBe(false)
  }
  return {
    memory,
    mls,
    state,
    putIntent,
    getIntent,
    intent,
    merge,
    stored,
    retain,
    expectRetained,
  }
}

test('an identical intent is written once and a changed intent is written again', async () => {
  const f = fixture()
  await f.merge(['a'])
  await f.merge(['a'])
  expect(f.putIntent).toHaveBeenCalledTimes(1)
  await f.merge(['b'])
  expect(f.putIntent).toHaveBeenCalledTimes(2)
  expect((await f.stored())?.awaitingBootstrap?.entries).toEqual(['a', 'b'])
})

test('an identical intent loaded from the journal is not rewritten', async () => {
  const f = fixture()
  await f.merge(['a'])
  await f.intent.loadIntent()
  await f.merge(['a'])
  expect(f.putIntent).toHaveBeenCalledTimes(1)
})

test('a failed write is reloaded and retried even when the update is the same', async () => {
  const f = fixture()
  await f.merge(['a'])
  f.putIntent.mockRejectedValueOnce(new Error('disk full'))
  await expect(f.merge(['b'])).rejects.toThrow('disk full')
  expect(f.getIntent).not.toHaveBeenCalled()
  await f.merge(['b'])
  expect(f.getIntent).toHaveBeenCalledTimes(1)
  expect(f.putIntent).toHaveBeenCalledTimes(3)
  expect((await f.stored())?.awaitingBootstrap?.entries).toEqual(['a', 'b'])
})

test('an update after a failed write compares against the reloaded intent', async () => {
  const f = fixture()
  await f.merge(['a'])
  f.putIntent.mockImplementationOnce(async (content) => {
    await f.memory.putIntent(content)
    throw new Error('connection lost')
  })
  await expect(f.merge(['b'])).rejects.toThrow('connection lost')
  await f.merge(['a'])
  expect(f.getIntent).toHaveBeenCalledTimes(1)
  expect(f.putIntent).toHaveBeenCalledTimes(2)
  expect((await f.stored())?.awaitingBootstrap?.entries).toEqual(['a', 'b'])
  expect(f.intent.isUncertain()).toBe(false)
})

test('retained entries are the same in memory and in the journal', async () => {
  const f = fixture()
  await f.merge(['a'])
  await f.retain('another publication')
  expect((await f.stored())?.awaitingBootstrap?.entries).toEqual(['a'])
  await f.retain('publish')
  await f.expectRetained(['a'])
  await f.retain('publish')
  expect(f.putIntent).toHaveBeenCalledTimes(2)
})

test('entries of an unacknowledged write are retained', async () => {
  const f = fixture()
  f.putIntent.mockImplementationOnce(async (content) => {
    await f.memory.putIntent(content)
    throw new Error('connection lost')
  })
  await expect(f.merge(['a'])).rejects.toThrow('connection lost')
  await f.retain('publish')
  await f.expectRetained(['a'])
})

test.each([false, true])('a failed retention is repeated, applied=%s', async (applied) => {
  const f = fixture()
  await f.merge(['a'])
  f.putIntent.mockImplementationOnce(async (content) => {
    if (applied) await f.memory.putIntent(content)
    throw new Error('connection lost')
  })
  await expect(f.retain('publish')).rejects.toThrow('connection lost')
  f.getIntent.mockRejectedValueOnce(new Error('read failed'))
  await expect(f.retain('publish')).rejects.toThrow('read failed')
  await f.retain('publish')
  await f.expectRetained(['a'])
})

test('an uncertain intent that cannot be read back is not overwritten', async () => {
  const f = fixture()
  await f.merge(['a'])
  const malformed = new Uint8Array([1, 2, 3])
  f.putIntent.mockImplementationOnce(async () => {
    await f.memory.putIntent(malformed)
    throw new Error('connection lost')
  })
  await expect(f.merge(['b'])).rejects.toThrow('connection lost')
  await expect(f.retain('publish')).rejects.toBeInstanceOf(RecoveryRecordError)
  expect(await f.memory.getIntent()).toEqual(malformed)
})

type Fixture = ReturnType<typeof fixture>
const readers: Record<string, (f: Fixture) => Promise<unknown>> = {
  loadIntent: (f) => f.intent.loadIntent(),
  readIntentBytes: (f) => f.intent.readIntentBytes(),
  drainOwed: (f) => f.intent.drainOwed(),
  settleClosed: (f) =>
    f.intent.settleClosed({ port: f.mls, unadopted: null, keepBootstrap: false }),
}

test.each(Object.keys(readers))(
  'a read of %s that ends late does not bring a released entry back',
  async (name) => {
    const f = fixture()
    await f.memory.putIntent(encodeOwedIntent({ owed: ['a', 'b'], awaitingBootstrap: null }))
    await f.intent.loadIntent()
    f.putIntent.mockRejectedValueOnce(new Error('disk full'))
    await expect(f.intent.release(['a'])).rejects.toThrow('disk full')
    const entered = Promise.withResolvers<void>()
    const delivered = Promise.withResolvers<void>()
    f.getIntent.mockImplementationOnce(async () => {
      const bytes = await f.memory.getIntent()
      entered.resolve()
      await delivered.promise
      return bytes
    })
    const reading = readers[name]?.(f)
    await entered.promise
    const release = f.intent.release(['a'])
    await new Promise((resolve) => setImmediate(resolve))
    delivered.resolve()
    await Promise.all([reading, release])
    expect((await f.stored())?.owed).toEqual(['b'])
    await f.intent.release(['b'])
    expect(await f.stored()).toBeNull()
  },
)
