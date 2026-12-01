import { DEFAULT_RATE_LIMITS } from '@kumiai/hub-server'
import { describe, expect, test } from 'vitest'

import { HUB_REQUEST_PACE } from '../src/request-pacer.js'

describe('createHubLike — request pacing', () => {
  // The hub counts publishes, subscribes and unsubscribes against one per-DID bucket and
  // refuses the excess; a device answering several sync sessions at once exceeds it.
  test('paces below the hub per-DID limit by default', () => {
    expect(HUB_REQUEST_PACE.rate).toBeLessThan(DEFAULT_RATE_LIMITS.perDID.rate)
    expect(HUB_REQUEST_PACE.burst).toBeLessThan(DEFAULT_RATE_LIMITS.perDID.burst)
  })
})
