import type { GroupHandle } from '@kumiai/mls'
import type { ConformanceWelcomeRestoreFixture } from '@kumiai/rpc-conformance'
import { testWelcomeRestoreConformance } from '@kumiai/rpc-conformance'
import { afterEach, expectTypeOf, vi } from 'vitest'

import {
  createWelcomeRestoreFixture,
  type WelcomeRestoreFixture,
} from './fixtures/welcome-restore.js'

expectTypeOf<WelcomeRestoreFixture>().toExtend<ConformanceWelcomeRestoreFixture<GroupHandle>>()
expectTypeOf<keyof WelcomeRestoreFixture>().toEqualTypeOf<
  keyof ConformanceWelcomeRestoreFixture<GroupHandle>
>()
expectTypeOf<
  Awaited<ReturnType<WelcomeRestoreFixture['reopen']>>
>().toEqualTypeOf<WelcomeRestoreFixture>()

for (const mode of ['real-mls', 'double'] as const) {
  testWelcomeRestoreConformance({
    name: `sealed memory / ${mode}`,
    createFixture: (options) => createWelcomeRestoreFixture({ ...options, mode }),
  })
}

afterEach(() => vi.restoreAllMocks())
