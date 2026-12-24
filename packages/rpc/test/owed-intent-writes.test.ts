import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { createOwedIntent } from '../src/peer-owed-intent.js'
import { createPeerState } from '../src/peer-state.js'
import { mergeOwedIntent, type OwedEntriesIntent } from '../src/recovery-journal.js'
import { decodeOwedIntent, encodeOwedIntent } from '../src/recovery-record.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

function fixture() {
  const memory = createMemoryRecoveryJournal()
  const putIntent = vi.fn(memory.putIntent)
  const getIntent = vi.fn(memory.getIntent)
  const recoveryJournal = { ...memory, putIntent, getIntent }
  const mls = createMemoryGroupMLS({ epoch: 1 })
  const intent = createOwedIntent({
    state: createPeerState({ epoch: 1 }),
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
  return { memory, mls, putIntent, getIntent, intent, merge, stored }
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
