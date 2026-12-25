import type { TransportType } from '@enkaku/transport'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { fromB64, toB64 } from '@sozai/codec'

import { guardCallback } from './callbacks.js'
import type { Encryptor } from './encryptor.js'
import { decodeEnvelope, encodeEnvelope, type TunnelEnvelope } from './envelope.js'
import { TunnelErrors } from './error-registry.js'
import {
  DecryptError,
  EncryptError,
  EnvelopeDecodeError,
  type ExpiredFrameError,
} from './errors.js'
import type { ObservabilityEventListener } from './events.js'
import { precedesSequenceID } from './sequence.js'
import {
  createHubTunnelTransport,
  type HubReceiveSubscription,
  type HubTunnelTransportParams,
  type MailboxHub,
  type MailboxPublishParams,
} from './transport.js'

export type EncryptedHubTunnelTransportParams = HubTunnelTransportParams & {
  encryptor: Encryptor
  groupID: string
  drainTimeoutMs?: number
}

type WrapHubParams = {
  hub: MailboxHub
  encryptor: Encryptor
  groupID: string
  onEvent?: ObservabilityEventListener
  onEncryptError: (error: EncryptError) => void
  onExpired: (error: ExpiredFrameError) => void
  drainTimeoutMs: number
  drains: Set<Promise<void>>
}

function wrapHub({
  hub,
  encryptor,
  groupID,
  onEvent,
  onEncryptError,
  onExpired,
  drainTimeoutMs,
  drains,
}: WrapHubParams): MailboxHub {
  let anchor: string | undefined
  const remember = (sequenceID: string): void => {
    if (anchor == null || precedesSequenceID(sequenceID, anchor)) anchor = sequenceID
  }
  const wrapped: MailboxHub = {
    async publish(params: MailboxPublishParams): Promise<{ sequenceID: string }> {
      let ciphertextBytes: Uint8Array
      try {
        ciphertextBytes = await encryptor.encrypt(params.payload)
      } catch (cause) {
        const err = new EncryptError('encrypt failed', { cause })
        onEncryptError(err)
        throw err
      }
      const envelope: TunnelEnvelope = {
        v: 1,
        groupID,
        ciphertext: toB64(ciphertextBytes),
      }
      const result = await hub.publish({
        senderDID: params.senderDID,
        topicID: params.topicID,
        payload: encodeEnvelope(envelope),
      })
      remember(result.sequenceID)
      return result
    },
    subscribe({ subscriberDID, topicID, ...options }): Promise<void> | void {
      return hub.subscribe({ subscriberDID, topicID, ...options })
    },
    unsubscribe(params): Promise<void> | void {
      return hub.unsubscribe?.(params)
    },
    receive({ subscriberDID, ...options }): HubReceiveSubscription {
      const inner = hub.receive({ subscriberDID, ...options })
      const innerIterator = inner[Symbol.asyncIterator]()
      const ackedOnDecrypt = new Set<string>()
      const inFlightDecrypts = new Set<Promise<void>>()
      let closing = false
      let closePromise: Promise<IteratorResult<StoredMessage>> | undefined

      const ackHandled = (sequenceID: string, decrypted = false): void => {
        if (ackedOnDecrypt.delete(sequenceID)) return
        if (inner.ack == null) return
        if (decrypted) ackedOnDecrypt.add(sequenceID)
        try {
          void Promise.resolve(inner.ack(sequenceID)).catch((error: unknown) => {
            onEvent?.({ type: 'ack-failed', sequenceID, error })
          })
        } catch (error) {
          onEvent?.({ type: 'ack-failed', sequenceID, error })
        }
      }

      const iterator: AsyncIterator<StoredMessage> = {
        async next(): Promise<IteratorResult<StoredMessage>> {
          while (true) {
            if (closing) return { value: undefined, done: true }
            const result = await innerIterator.next()
            if (closing) return { value: undefined, done: true }
            if (result.done) {
              return { value: undefined as unknown as StoredMessage, done: true }
            }
            const message = result.value
            let envelope: TunnelEnvelope
            try {
              envelope = decodeEnvelope(message.payload)
            } catch (error) {
              if (error instanceof EnvelopeDecodeError) {
                onEvent?.({ type: 'envelope-decode-failed', error })
                onEvent?.({ type: 'frame-dropped', reason: 'envelope-decode' })
                ackHandled(message.sequenceID)
                continue
              }
              throw error
            }
            if (envelope.groupID !== groupID) {
              onEvent?.({ type: 'frame-dropped', reason: 'group-mismatch' })
              ackHandled(message.sequenceID)
              continue
            }
            let markSettled = () => {}
            const settled = new Promise<void>((resolve) => {
              markSettled = resolve
            })
            inFlightDecrypts.add(settled)
            const decryptWork = (async () => {
              const plaintext = await encryptor.decrypt(fromB64(envelope.ciphertext))
              ackHandled(message.sequenceID, true)
              return plaintext
            })()
            void decryptWork.then(markSettled, markSettled)
            let plaintext: Uint8Array
            try {
              plaintext = await decryptWork
            } catch (cause) {
              if (TunnelErrors.isDirect(cause, 'FRAME_DUPLICATE')) {
                onEvent?.({ type: 'frame-dropped', reason: 'dedup' })
                ackHandled(message.sequenceID)
                continue
              }
              if (TunnelErrors.isDirect(cause, 'FRAME_RETIRED')) {
                onEvent?.({ type: 'frame-dropped', reason: 'retired-session' })
                ackHandled(message.sequenceID)
                continue
              }
              if (isExpiredFrame(cause)) {
                onEvent?.({ type: 'frame-expired', error: cause })
                onEvent?.({ type: 'frame-dropped', reason: 'expired' })
                ackHandled(message.sequenceID)
                if (anchor != null && precedesSequenceID(anchor, message.sequenceID)) {
                  onExpired(cause)
                }
                continue
              }
              const err = new DecryptError('decrypt failed', { cause })
              onEvent?.({ type: 'decrypt-failed', error: err })
              onEvent?.({ type: 'frame-dropped', reason: 'decrypt' })
              ackHandled(message.sequenceID)
              continue
            } finally {
              inFlightDecrypts.delete(settled)
            }
            if (closing) {
              ackedOnDecrypt.delete(message.sequenceID)
              return { value: undefined, done: true }
            }
            remember(message.sequenceID)
            const decrypted: StoredMessage = {
              sequenceID: message.sequenceID,
              senderDID: message.senderDID,
              topicID: message.topicID,
              payload: plaintext,
              ...(message.logPosition != null ? { logPosition: message.logPosition } : {}),
            }
            return { value: decrypted, done: false }
          }
        },
        return(): Promise<IteratorResult<StoredMessage>> {
          if (closePromise != null) return closePromise
          closing = true
          closePromise = (async () => {
            if (inFlightDecrypts.size > 0) {
              let timer: ReturnType<typeof setTimeout> | undefined
              const expiry = new Promise<'expired'>((resolve) => {
                timer = setTimeout(() => resolve('expired'), drainTimeoutMs)
              })
              const outcome = await Promise.race([
                Promise.allSettled([...inFlightDecrypts]).then(() => 'drained' as const),
                expiry,
              ])
              if (timer != null) clearTimeout(timer)
              if (outcome === 'expired') {
                onEvent?.({ type: 'decrypt-drain-timeout', timeoutMs: drainTimeoutMs })
              }
            }
            ackedOnDecrypt.clear()
            try {
              const result: unknown =
                innerIterator.return != null ? innerIterator.return() : inner.return?.()
              if (result != null) void Promise.resolve(result).catch(() => {})
            } catch {}
            return { value: undefined, done: true }
          })()
          const drain = closePromise.then(() => {})
          drains.add(drain)
          void drain.then(
            () => drains.delete(drain),
            () => drains.delete(drain),
          )
          return closePromise
        },
      }

      return {
        [Symbol.asyncIterator]() {
          return iterator
        },
        return() {
          inner.return?.()
        },
        ...(inner.ack != null ? { ack: ackHandled } : {}),
      }
    },
    publishSignal: hub.publishSignal,
    ...(hub.events != null ? { events: hub.events } : {}),
  }
  return wrapped
}

export function createEncryptedHubTunnelTransport<R, W>(
  params: EncryptedHubTunnelTransportParams,
): TransportType<R, W> {
  const { hub, encryptor, groupID, signal: externalSignal, drainTimeoutMs = 5000, ...rest } = params
  const onEvent = guardCallback({ name: 'onEvent', callback: params.onEvent })
  const drains = new Set<Promise<void>>()

  const internalController = new AbortController()
  if (externalSignal != null) {
    if (externalSignal.aborted) {
      internalController.abort(externalSignal.reason)
    } else {
      externalSignal.addEventListener(
        'abort',
        () => {
          internalController.abort(externalSignal.reason)
        },
        { once: true },
      )
    }
  }

  const wrappedHub = wrapHub({
    hub,
    encryptor,
    groupID,
    onEvent,
    drainTimeoutMs,
    drains,
    onEncryptError: (err) => {
      internalController.abort(err)
    },
    onExpired: (err) => {
      internalController.abort(err)
    },
  })

  const transport = createHubTunnelTransport<R, W>({
    ...rest,
    hub: wrappedHub,
    signal: internalController.signal,
    onEvent,
  })
  transport.events.on('disposed', async () => {
    await Promise.allSettled([...drains])
  })
  return transport
}

function isExpiredFrame(error: unknown): error is ExpiredFrameError {
  return TunnelErrors.isDirect(error, 'FRAME_EXPIRED')
}
