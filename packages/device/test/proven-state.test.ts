import { expect, test } from 'vitest'

import { moveCursor, readProvenPosition } from '../src/proven-state.js'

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
