import { CodedError } from '@sozai/error'
import { expect, test } from 'vitest'

import { FrameEpochError, isAppFrameStorageError, isFrameAhead } from '../src/crypto.js'
import { PeerErrors } from '../src/error-registry.js'

class ForeignFrameEpochError extends CodedError {
  #frameEpoch: number
  #handleEpoch: number

  constructor(frameEpoch: number, handleEpoch: number) {
    super(PeerErrors.params('FRAME_EPOCH_MISMATCH', { message: 'frame epoch differs' }))
    this.name = 'FrameEpochError'
    this.#frameEpoch = frameEpoch
    this.#handleEpoch = handleEpoch
  }

  get frameEpoch(): number {
    return this.#frameEpoch
  }

  get handleEpoch(): number {
    return this.#handleEpoch
  }
}

class ForeignAppFrameStorageError extends CodedError {
  constructor() {
    super(PeerErrors.params('APP_FRAME_STORAGE_FAILED', { message: 'write failed' }))
    this.name = 'AppFrameStorageError'
  }
}

test('frame and storage errors from another copy of the package are classified', () => {
  expect(isFrameAhead(new ForeignFrameEpochError(3, 2))).toBe(true)
  expect(isFrameAhead(new ForeignFrameEpochError(1, 2))).toBe(false)
  expect(isAppFrameStorageError(new ForeignAppFrameStorageError())).toBe(true)
})

test('unrelated errors are not classified', () => {
  expect(isFrameAhead(new FrameEpochError({ frameEpoch: 1, handleEpoch: 2 }))).toBe(false)
  expect(isFrameAhead(Object.assign(new Error('x'), { name: 'FrameEpochError' }))).toBe(false)
  expect(isFrameAhead(PeerErrors.create('FRAME_EPOCH_MISMATCH'))).toBe(false)
  expect(isFrameAhead({ name: 'FrameEpochError', frameEpoch: 3, handleEpoch: 2 })).toBe(false)
  expect(isAppFrameStorageError(new Error('write failed'))).toBe(false)
})
