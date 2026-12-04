import type { StoredMessage } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'

import type { WireHub } from './log-hub-over-wire.js'

type GapLog = LogHub & {
  published: Array<StoredMessage>
  trim(topicID: string, before: string): void
  head(topicID: string): string | null
  hideFrom(readerDID: string, sequenceID: string): void
  revealTo(readerDID: string, sequenceID: string): void
}

/** Real MLS peers over the gap-capable retained-log fixture. */
export function createGapHub(): WireHub & { log: GapLog } {
  const log = new FakeHub()
  return {
    log,
    connect: () => Object.assign(log, { disconnect: async () => {} }),
    dispose: async () => {},
  }
}
