import type { StoredMessage } from '@kumiai/hub-protocol'

import type { GroupUnwrapResult } from './crypto.js'
import type { HubMux } from './hub-mux.js'

export type OpenOncePathParams<Opened> = {
  mux: HubMux
  topicID: string
  unwrap: (bytes: Uint8Array) => GroupUnwrapResult | Promise<GroupUnwrapResult>
  project: (message: StoredMessage, opened: GroupUnwrapResult) => Opened | undefined
  note?: (message: StoredMessage, failure: unknown) => void
  wakeup?: (message: StoredMessage) => boolean | Promise<boolean>
  ingress?: (task: () => Promise<void>) => Promise<void>
  retainOnFailure?: (message: StoredMessage, error: unknown) => boolean
}

export function createOpenOncePath<Opened>(
  params: OpenOncePathParams<Opened>,
): (onOpened: (value: Opened) => void) => () => void {
  const { mux, topicID, unwrap, project, note, wakeup, retainOnFailure } = params
  const listeners = new Set<(value: Opened) => void>()
  let unsubscribe: (() => void) | undefined
  let opening: Promise<void> = Promise.resolve()
  const ingress =
    params.ingress ??
    ((task: () => Promise<void>) => {
      const op = opening.then(task)
      opening = op.catch(() => {})
      return op
    })
  return (onOpened: (value: Opened) => void): (() => void) => {
    listeners.add(onOpened)
    unsubscribe ??= mux.onInbound({
      topicID,
      listener: (message, ack) => {
        let handled = true
        void ingress(async () => {
          if (await wakeup?.(message)) return
          let opened: GroupUnwrapResult
          try {
            opened = await unwrap(message.payload)
          } catch (error) {
            note?.(message, error)
            throw error
          }
          note?.(message, undefined)
          const value = project(message, opened)
          if (value === undefined) return
          for (const listener of [...listeners]) listener(value)
        })
          .catch((error: unknown) => {
            if (retainOnFailure?.(message, error) === true) handled = false
          })
          .finally(() => {
            if (handled) ack()
          })
      },
    })
    return () => {
      listeners.delete(onOpened)
      if (listeners.size === 0) {
        unsubscribe?.()
        unsubscribe = undefined
      }
    }
  }
}
