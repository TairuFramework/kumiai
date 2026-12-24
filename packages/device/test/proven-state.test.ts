import type { AppOutbox, AppOutboxEntry, CommitCursor } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { moveCursor, readProvenPosition, watchOutbox } from '../src/proven-state.js'

const cursor = { source: 'hub:one', position: '000000000004', epoch: 3 }

test('a position is proven only by a sound cursor of the same log and epoch', () => {
  const read = (changes: object) =>
    readProvenPosition({ cursor: { ...cursor, ...changes }, epoch: 3, logSource: 'hub:one' })
  expect(read({})).toBe('000000000004')
  expect(read({ unproven: true })).toBeUndefined()
  expect(read({ stranded: true })).toBeUndefined()
  expect(read({ epoch: 2 })).toBeUndefined()
  expect(read({ source: 'hub:two' })).toBeUndefined()
  expect(read({ position: null })).toBeUndefined()
  expect(readProvenPosition({ cursor: null, epoch: 3, logSource: 'hub:one' })).toBeUndefined()
})

test('a move keeps the mark of a cursor that proves nothing', () => {
  const move = (changes: object) =>
    moveCursor({
      cursor: { ...cursor, ...changes },
      epoch: 3,
      logSource: 'hub:two',
    })
  const marked = { source: 'hub:two', position: null, epoch: 3, unproven: true }
  expect(move({})).toBeNull()
  expect(move({ unproven: true })).toEqual(marked)
  expect(move({ stranded: true })).toEqual(marked)
  expect(move({ epoch: 2 })).toEqual(marked)
  expect(moveCursor({ cursor: null, epoch: 3, logSource: 'hub:two' })).toBeNull()
})

test('a watched outbox reports an unproven cursor once it is stored and passes on every call', async () => {
  const calls: Array<string> = []
  class RecordingOutbox implements AppOutbox {
    #calls = calls
    #failing = false
    async getCommitCursor(): Promise<CommitCursor> {
      this.#calls.push('get')
      return cursor
    }
    async putCommitCursor(value: CommitCursor | null) {
      if (this.#failing) throw new Error('disk full')
      this.#calls.push(`write ${value?.position}`)
    }
    async put({ seq }: AppOutboxEntry) {
      this.#calls.push(`put ${seq}`)
    }
    async list(): Promise<Array<AppOutboxEntry>> {
      this.#calls.push('list')
      return []
    }
    async remove(seq: number) {
      this.#calls.push(`remove ${seq}`)
    }
    async clear() {
      this.#calls.push('clear')
    }
    fail() {
      this.#failing = true
    }
  }
  const outbox = new RecordingOutbox()
  const watched = watchOutbox(outbox, () => calls.push('unproven'))
  const entry = { protocol: 'app', prc: 'note', data: new Uint8Array(), lastAttempt: null }
  expect(await watched.getCommitCursor()).toBe(cursor)
  expect(await watched.list()).toEqual([])
  await watched.put({ seq: 1, ...entry })
  await watched.remove(1)
  await watched.clear()
  await watched.putCommitCursor(null)
  await watched.putCommitCursor({ ...cursor, stranded: true })
  await watched.putCommitCursor({ ...cursor, unproven: true })
  expect(calls).toEqual([
    'get',
    'list',
    'put 1',
    'remove 1',
    'clear',
    'write undefined',
    'write 000000000004',
    'write 000000000004',
    'unproven',
  ])
  outbox.fail()
  await expect(watched.putCommitCursor({ ...cursor, unproven: true })).rejects.toThrow('disk full')
  expect(calls).toHaveLength(9)
})
