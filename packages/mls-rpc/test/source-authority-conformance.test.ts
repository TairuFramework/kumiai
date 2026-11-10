import { testSourceAuthorityConformance } from '@kumiai/rpc-conformance'
import { afterEach, vi } from 'vitest'

import { createSourceAuthorityFixture } from './fixtures/source-authority.js'

for (const mode of ['real-mls', 'double'] as const) {
  testSourceAuthorityConformance({
    name: `sealed memory / ${mode}`,
    createFixture: (options) => createSourceAuthorityFixture({ ...options, mode }),
  })
}

afterEach(() => vi.restoreAllMocks())
