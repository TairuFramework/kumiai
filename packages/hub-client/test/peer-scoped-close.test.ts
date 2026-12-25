import { randomIdentity } from '@kokuin/token'
import type { HubReceiveSubscription, MailboxHub } from '@kumiai/hub-tunnel'
import { expect, test, vi } from 'vitest'

import { createPeerScopedHubView } from '../src/peer-scoped-hub-view.js'

const peerDID = randomIdentity().id

const hubWith = (receive: MailboxHub['receive']): MailboxHub => ({
  subscribe: () => {},
  publish: async () => ({ sequenceID: '1' }),
  receive,
})

test('closes the inner subscription once', async () => {
  const subscriptionReturn = vi.fn()
  const iteratorReturn = vi.fn(async () => ({ done: true as const, value: undefined }))
  const hub = hubWith(
    (): HubReceiveSubscription => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => {}),
        return: iteratorReturn,
      }),
      return: subscriptionReturn,
    }),
  )
  const received = createPeerScopedHubView({ hub, peerDID }).receive({ subscriberDID: peerDID })
  await received[Symbol.asyncIterator]().return?.()
  received.return?.()
  expect(subscriptionReturn).toHaveBeenCalledOnce()
  expect(iteratorReturn).not.toHaveBeenCalled()
})

test.each(['iterator', 'subscription'] as const)(
  'a rejected inner return is handled when the %s closes',
  async (closer) => {
    const unhandled: Array<unknown> = []
    const listener = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)
    try {
      let closes = 0
      const inner = () => {
        closes++
        return Promise.reject(new Error('close failed'))
      }
      const hub = hubWith(
        (): HubReceiveSubscription => ({
          [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: inner }),
        }),
      )
      const received = createPeerScopedHubView({ hub, peerDID }).receive({
        subscriberDID: peerDID,
      })
      if (closer === 'iterator') await received[Symbol.asyncIterator]().return?.()
      else received.return?.()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(closes).toBe(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', listener)
    }
  },
)
