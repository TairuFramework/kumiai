import type { ConformanceLogHub, ConformanceMailboxHub } from '@kumiai/hub-conformance'
import { testMailboxHubConformance } from '@kumiai/hub-conformance'
import { afterEach } from 'vitest'

import { createSharedHub } from '../src/shared-hub.js'
import type {
  HubReceiveOptions,
  HubReceiveSubscription,
  HubSubscribeOptions,
  LogHub,
  MailboxHub,
} from '../src/transport.js'
import { FakeHub } from './fixtures/fake-hub.js'

type Covered<Hub> = Omit<Hub, 'events'>
const _mailboxIsAHub = (hub: MailboxHub): ConformanceMailboxHub => hub
const _logIsAHub = (hub: LogHub): ConformanceLogHub => hub
const _mailboxCoversHub = (hub: ConformanceMailboxHub): Covered<MailboxHub> => hub
const _logCoversHub = (hub: ConformanceLogHub): Covered<LogHub> => hub

type KeysExact<A, B> = [keyof A] extends [keyof B]
  ? [keyof B] extends [keyof A]
    ? true
    : false
  : false
type ConformanceReceiveOptions = Omit<
  Parameters<ConformanceMailboxHub['receive']>[0],
  'subscriberDID'
>
type ReceiveOptionsKeysExact =
  KeysExact<HubReceiveOptions, ConformanceReceiveOptions> extends true ? true : never
const _receiveOptionsKeysMatch: ReceiveOptionsKeysExact = true

type ConformanceSubscribeOptions = Omit<
  Parameters<ConformanceMailboxHub['subscribe']>[0],
  'subscriberDID' | 'topicID'
>
type SubscribeOptionsKeysExact =
  KeysExact<Omit<HubSubscribeOptions, 'proof'>, ConformanceSubscribeOptions> extends true
    ? true
    : never
const _subscribeOptionsKeysMatch: SubscribeOptionsKeysExact = true

type ConformanceReceiveSubscription = ReturnType<ConformanceMailboxHub['receive']>
type ReceiveSubscriptionKeysExact =
  KeysExact<HubReceiveSubscription, ConformanceReceiveSubscription> extends true ? true : never
const _receiveSubscriptionKeysMatch: ReceiveSubscriptionKeysExact = true

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

testMailboxHubConformance({
  label: 'hub-tunnel FakeHub',
  createHub: (options) => new FakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

const sharedDisposals: Array<() => void> = []
afterEach(() => {
  for (const dispose of sharedDisposals.splice(0)) dispose()
})

testMailboxHubConformance({
  label: 'shared hub-tunnel FakeHub',
  createHub: (options) => {
    const shared = createSharedHub({ hub: new FakeHub(options) })
    sharedDisposals.push(shared.dispose)
    return shared.hub
  },
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})
