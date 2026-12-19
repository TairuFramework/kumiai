import type { AppFrameRef, GroupPeerParams } from '@kumiai/rpc'

import type { Protocols } from '../app-lane-e2e.js'

export type Delivery = { label: string; frameID: string }

type PostedHandler = NonNullable<GroupPeerParams<Protocols>['handlers']['chat']>['chat/posted']

export function recordDeliveries(params: {
  deliveries: Array<Delivery>
  invoke?: (operation: () => Promise<void>) => Promise<void>
}): PostedHandler {
  const { deliveries, invoke = (operation) => operation() } = params
  return (context: { data: Record<string, unknown>; frame?: AppFrameRef }) =>
    invoke(async () => {
      const { data, frame } = context
      if (typeof data.label !== 'string' || frame == null)
        throw new Error('Missing durable delivery identity')
      deliveries.push({ label: data.label, frameID: frame.id })
    })
}

export function countDeliveries(params: { deliveries: Array<Delivery>; label: string }): {
  calls: number
  frames: number
} {
  const matching = params.deliveries.filter(({ label }) => label === params.label)
  return { calls: matching.length, frames: new Set(matching.map(({ frameID }) => frameID)).size }
}

export function deliveredLabels(deliveries: Array<Delivery>): Array<string> {
  return [...new Set(deliveries.map(({ label }) => label))]
}
