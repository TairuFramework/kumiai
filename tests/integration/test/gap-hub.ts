import type { LogHub } from '@kumiai/hub-tunnel'
import { createGapHubScenario, createHubConnection } from '@kumiai/rpc/testing'

import type { WireHub } from './log-hub-over-wire.js'

/** Real MLS peers over the gap-capable retained-log fixture. */
export function createGapHub(): WireHub & {
  hub: LogHub
  log: ReturnType<typeof createGapHubScenario>['controller']
} {
  const { hub, controller: log } = createGapHubScenario()
  const connections: Array<ReturnType<typeof createHubConnection>> = []
  return {
    log,
    hub,
    connect: () => {
      const connection = createHubConnection({ hub })
      connections.push(connection)
      return { ...connection.hub, disconnect: connection.disconnect }
    },
    dispose: async () => {
      await Promise.all(connections.map((connection) => connection.disconnect()))
    },
  }
}
