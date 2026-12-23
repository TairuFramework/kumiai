import type { LogHub } from '@kumiai/hub-tunnel'

import { HubUnavailableError } from './errors.js'

export type OfflineLogHubParams = { hubURL: string; hubStoreID?: string }

export function createOfflineLogHub({ hubURL, hubStoreID }: OfflineLogHubParams): LogHub {
  const refuse = async (): Promise<never> => {
    throw new HubUnavailableError(hubURL)
  }
  return {
    info: refuse,
    publish: refuse,
    fetchTopic: refuse,
    subscribe: refuse,
    ...(hubStoreID == null
      ? {}
      : {
          connectionGate: { expectedStoreID: hubStoreID, ready: refuse, drained: async () => {} },
        }),
    receive: () => {
      const closed = Promise.withResolvers<IteratorResult<never>>()
      const close = () => closed.resolve({ done: true, value: undefined })
      return {
        return: close,
        [Symbol.asyncIterator]: () => ({
          next: () => closed.promise,
          return: async () => {
            close()
            return { done: true, value: undefined }
          },
        }),
      }
    },
  }
}
