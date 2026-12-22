import { TopicDeniedError } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import { isAccessDenied, isPermanentSubscribeFailure } from '../src/hub-errors.js'

test('topic denial is permanent without denying the connection', () => {
  const named = new Error('refused')
  named.name = 'TopicDeniedError'
  for (const error of [new TopicDeniedError('refused'), named]) {
    expect(isPermanentSubscribeFailure(error)).toBe(true)
    expect(isAccessDenied(error)).toBe(false)
  }
})
