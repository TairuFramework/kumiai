import type { HubReceiveSubscription, LogHub, MailboxHub } from '@kumiai/hub-tunnel'

import { FakeHub } from './testing/fake-hub.js'

export { createMemoryAnchorStore } from './testing/anchor.js'
export { createMemoryAppCursorStore } from './testing/app-cursor.js'
export { DurableFakeHub } from './testing/durable-fake-hub.js'
export { FakeHub } from './testing/fake-hub.js'
export { createMemoryCommitJournal } from './testing/journal.js'

export function createMailboxScenario(params: { mailbox: MailboxHub; redeliver: () => void }) {
  const hub: MailboxHub = {
    subscribe: (input) => params.mailbox.subscribe(input),
    unsubscribe: (input) => params.mailbox.unsubscribe?.(input),
    publish: (input) => params.mailbox.publish(input),
    receive: (input) => params.mailbox.receive(input),
  }
  return { hub, redeliver: params.redeliver }
}

export function createHubConnection(params: { hub: LogHub }) {
  const subscriptions = new Set<HubReceiveSubscription>()
  const hub: LogHub = {
    subscribe: (input) => params.hub.subscribe(input),
    unsubscribe: (input) => params.hub.unsubscribe?.(input),
    publish: (input) => params.hub.publish(input),
    fetchTopic: (input) => params.hub.fetchTopic(input),
    receive: (input) => {
      const subscription = params.hub.receive(input)
      subscriptions.add(subscription)
      return subscription
    },
  }
  return {
    hub,
    disconnect: async () => {
      for (const subscription of subscriptions) subscription.return?.()
      subscriptions.clear()
    },
  }
}

export function createGapHubScenario() {
  const log = new FakeHub()
  const { hub } = createHubConnection({ hub: log })
  const controller = {
    get published() {
      return [...log.published]
    },
    trim: (topicID: string, before: string) => log.trim(topicID, before),
    head: (topicID: string) => log.head(topicID),
    hideFrom: (readerDID: string, sequenceID: string) => log.hideFrom(readerDID, sequenceID),
    revealTo: (readerDID: string, sequenceID: string) => log.revealTo(readerDID, sequenceID),
  }
  return { hub, controller }
}

export type RecoveryClockParams = {
  install: () => void
  restore: () => void
  advance: (ms: number) => Promise<void>
  interceptTimeout: (schedule: typeof globalThis.setTimeout) => () => void
  replyDelayMs?: number
}

/** Timer ownership stays with the test runner supplied by the caller. */
export function createRecoveryClock(params: RecoveryClockParams) {
  const nativeTimeout = globalThis.setTimeout
  params.install()
  const timedTimeout = globalThis.setTimeout
  const release = params.interceptTimeout(((
    ...[callback, delay, ...args]: Parameters<typeof globalThis.setTimeout>
  ) => {
    return delay != null && delay <= (params.replyDelayMs ?? 0)
      ? nativeTimeout(callback, delay, ...args)
      : timedTimeout(callback, delay, ...args)
  }) as typeof globalThis.setTimeout)
  return {
    advance: params.advance,
    dispose: () => {
      release()
      params.restore()
    },
  }
}
