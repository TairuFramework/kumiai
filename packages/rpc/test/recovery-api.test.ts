import { expect, test } from 'vitest'

import * as rpc from '../src/index.js'

test.each(['classifyRecordSuccessor', 'mergeOwedIntent', 'settleOwedIntent', 'drainedOwedIntent'])(
  'the package keeps %s internal',
  (name) => {
    expect(rpc).not.toHaveProperty(name)
  },
)
