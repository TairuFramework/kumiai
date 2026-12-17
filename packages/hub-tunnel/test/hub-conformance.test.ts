import type {
  ConformanceFetchTopicParams,
  ConformanceLogHub,
  ConformanceMailboxHub,
  ConformanceMailboxHubReceiveParams,
  ConformanceMailboxHubSubscribeParams,
  ConformancePublishParams,
  ConformanceReceiveSubscription,
} from '@kumiai/hub-conformance'
import { testMailboxHubConformance } from '@kumiai/hub-conformance'
import { afterEach } from 'vitest'

import { createSharedHub } from '../src/shared-hub.js'
import type {
  HubFetchTopicParams,
  HubPublishParams,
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
type ConformanceReceiveOptions = Omit<ConformanceMailboxHubReceiveParams, 'subscriberDID'>
type ReceiveOptionsKeysExact =
  KeysExact<HubReceiveOptions, ConformanceReceiveOptions> extends true ? true : never
const _receiveOptionsKeysMatch: ReceiveOptionsKeysExact = true

type ConformanceSubscribeOptions = Omit<
  ConformanceMailboxHubSubscribeParams,
  'subscriberDID' | 'topicID'
>
type SubscribeOptionsKeysExact =
  KeysExact<HubSubscribeOptions, ConformanceSubscribeOptions> extends true ? true : never
const _subscribeOptionsKeysMatch: SubscribeOptionsKeysExact = true

type PublishKeysExact =
  KeysExact<HubPublishParams, ConformancePublishParams> extends true ? true : never
const _publishKeysMatch: PublishKeysExact = true

type FetchKeysExact =
  KeysExact<HubFetchTopicParams, ConformanceFetchTopicParams> extends true ? true : never
const _fetchKeysMatch: FetchKeysExact = true

type ReceiveSubscriptionKeysExact =
  KeysExact<HubReceiveSubscription, ConformanceReceiveSubscription> extends true ? true : never
const _receiveSubscriptionKeysMatch: ReceiveSubscriptionKeysExact = true

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

testMailboxHubConformance({
  supportsInfo: true,
  label: 'hub-tunnel FakeHub',
  unsupportedChain: true,
  createHub: (options) => new FakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

const sharedDisposals: Array<() => void> = []
afterEach(() => {
  for (const dispose of sharedDisposals.splice(0)) dispose()
})

testMailboxHubConformance({
  supportsInfo: true,
  label: 'shared hub-tunnel FakeHub',
  unsupportedChain: true,
  createHub: (options) => {
    const shared = createSharedHub({ hub: new FakeHub(options) })
    sharedDisposals.push(shared.dispose)
    return shared.hub
  },
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})
