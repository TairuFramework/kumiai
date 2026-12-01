import { normalizeDID } from '@kokuin/token'
import {
  DuplicateFrameError,
  decodeEnvelope,
  decodeFrame,
  type Encryptor,
  ExpiredFrameError,
  type HubFrame,
  type MailboxHub,
} from '@kumiai/hub-tunnel'
import { type GroupHandle, isGenerationExpired, readMessageEpoch } from '@kumiai/mls'
import { blake3 } from '@noble/hashes/blake3.js'
import { defer } from '@sozai/async'
import { toB64 } from '@sozai/codec'

/** A received frame of a group that this device could not open. */
export type DecryptFailure = {
  groupID: string
  /** The epoch the frame was sealed at, when its header was readable. */
  epoch?: number
  error: unknown
}

/**
 * The group access an `MLSEncryptor` needs. Both `with*Handle` calls hold the group's mutex
 * for the whole callback, shared by every encryptor of the group.
 */
export type MLSEncryptorRegistry = {
  /** Run an application encryption. The registry reserves the sender generation it spends. */
  withSenderHandle<T>(groupID: string, fn: (handle: GroupHandle) => Promise<T>): Promise<T>
  /** Run a batch of decryptions. `accepted` counts the frames that advanced the ratchet. */
  withReceiveHandle<T>(
    groupID: string,
    fn: (handle: GroupHandle) => Promise<{ result: T; accepted: number }>,
  ): Promise<T>
  groupEpoch?(groupID: string): number | null | undefined
  /** `members` holds normalized DIDs, or is absent when the roster could not be read. */
  onEpochChanged?(
    listener: (groupID: string, epoch: number, members?: ReadonlySet<string>) => void,
  ): () => void
  /** Must not throw: a throw here rejects every frame of the batch, not just the failed one. */
  reportDecryptFailure?(failure: DecryptFailure): void
}

export type MLSEncryptorParams = {
  registry: MLSEncryptorRegistry
  groupID: string
  peerDID: string
  role: 'dialer' | 'listener'
}

// How many opened ciphertexts a group remembers. A hub redelivers a frame whose ack was lost at
// the next connect, so this only has to span the frames of one unflushed ack batch.
const OPENED_FRAME_MEMORY = 1024

/**
 * The ciphertexts each group of a registry has opened, as digests, oldest first. Shared by every
 * encryptor of the group: a redelivered frame reaches whichever reader drains the topic now, and the
 * ratchet that opened it once cannot open it again.
 */
const openedFrames = new WeakMap<MLSEncryptorRegistry, Map<string, Set<string>>>()

function openedFramesOf(registry: MLSEncryptorRegistry, groupID: string): Set<string> {
  let groups = openedFrames.get(registry)
  if (groups == null) {
    groups = new Map()
    openedFrames.set(registry, groups)
  }
  let opened = groups.get(groupID)
  if (opened == null) {
    opened = new Set()
    groups.set(groupID, opened)
  }
  return opened
}

function rememberOpened(opened: Set<string>, digest: string): void {
  opened.add(digest)
  if (opened.size > OPENED_FRAME_MEMORY) opened.delete(opened.values().next().value as string)
}

function requestID(frame: HubFrame): string | null {
  if (frame.kind !== 'message') return null
  const { typ, rid } = frame.body.payload
  return (typ === 'request' || typ === 'stream' || typ === 'channel') && typeof rid === 'string'
    ? rid
    : null
}

function replyID(frame: HubFrame): string | null {
  if (frame.kind !== 'message') return null
  const { typ, rid } = frame.body.payload
  return (typ === 'result' || typ === 'receive' || typ === 'error') && typeof rid === 'string'
    ? rid
    : null
}

/**
 * Adapts an {@link MLSEncryptorRegistry} to the `@kumiai/hub-tunnel` `Encryptor`. The
 * registry's per-group mutex serializes encrypt and decrypt across every encryptor bound to
 * the same `(registry, groupID)`. Concurrent decrypt calls share one receive batch.
 */
export class MLSEncryptor implements Encryptor {
  #registry: MLSEncryptorRegistry
  #groupID: string
  #peerDID: string
  #role: 'dialer' | 'listener'
  #outstanding = new Map<string, Set<string>>()
  #pendingPublish = new Map<string, { sessionID: string; rid: string }>()
  #closeForRemoval: (() => void) | undefined
  #pending: Array<{
    ciphertext: Uint8Array
    resolve: (bytes: Uint8Array) => void
    reject: (reason: unknown) => void
  }> = []
  #inFlight: Map<string, Promise<Uint8Array>> = new Map()
  #flushScheduled = false

  constructor(params: MLSEncryptorParams) {
    this.#registry = params.registry
    this.#groupID = params.groupID
    this.#peerDID = normalizeDID(params.peerDID)
    this.#role = params.role
  }

  async encrypt(plaintext: Uint8Array): Promise<Uint8Array> {
    const frame = decodeFrame(plaintext)
    const encrypted = await this.#registry.withSenderHandle(this.#groupID, (handle) =>
      handle.encrypt({ plaintext }),
    )
    if (this.#role === 'dialer') {
      const rid = requestID(frame)
      if (rid !== null) {
        const pending = this.#outstanding.get(frame.sessionID) ?? new Set<string>()
        pending.add(rid)
        this.#outstanding.set(frame.sessionID, pending)
        this.#pendingPublish.set(toB64(encrypted), { sessionID: frame.sessionID, rid })
      } else if (frame.kind === 'session-end') {
        this.#retireSession(frame.sessionID)
      } else if (frame.kind === 'message' && frame.body.payload.typ === 'abort') {
        const cancelled = frame.body.payload.rid
        if (typeof cancelled === 'string') this.#retireRequest(frame.sessionID, cancelled)
      }
    }
    return encrypted
  }

  /**
   * Wrap `hub` so a failed publish retires the request its frame carried. Spreads `hub`: pass a
   * plain object, since a class instance loses its prototype methods and getters.
   */
  trackPublish(hub: MailboxHub): MailboxHub {
    return {
      ...hub,
      publish: async (params) => {
        let ciphertext: string | undefined
        try {
          ciphertext = decodeEnvelope(params.payload).ciphertext
        } catch {
          // Forward a malformed payload to the hub unchanged.
        }
        try {
          return await hub.publish(params)
        } catch (error) {
          const pending =
            ciphertext === undefined ? undefined : this.#pendingPublish.get(ciphertext)
          if (pending !== undefined) this.#retireRequest(pending.sessionID, pending.rid)
          throw error
        } finally {
          if (ciphertext !== undefined) this.#pendingPublish.delete(ciphertext)
        }
      },
    }
  }

  clear(): void {
    this.#outstanding.clear()
    this.#pendingPublish.clear()
  }

  #retireRequest(sessionID: string, rid: string): void {
    const pending = this.#outstanding.get(sessionID)
    pending?.delete(rid)
    if (pending?.size === 0) this.#outstanding.delete(sessionID)
    for (const [ciphertext, published] of this.#pendingPublish) {
      if (published.sessionID === sessionID && published.rid === rid)
        this.#pendingPublish.delete(ciphertext)
    }
  }

  /**
   * Forgets one session's outstanding requests, for an encryptor several sessions share: `clear()`
   * would also forget the requests of the sessions still open.
   */
  retireSession(sessionID: string): void {
    this.#retireSession(sessionID)
  }

  #retireSession(sessionID: string): void {
    this.#outstanding.delete(sessionID)
    for (const [ciphertext, published] of this.#pendingPublish) {
      if (published.sessionID === sessionID) this.#pendingPublish.delete(ciphertext)
    }
  }

  /**
   * Call `dispose` once the peer may have left the group: an epoch change that is not the next
   * epoch or does not name the peer, or a frame opened at a tree without it. Returns the unwatch.
   */
  watchPeerRemoval(dispose: () => Promise<void>): () => void {
    let active = true
    let removed = false
    let observedEpoch = this.#registry.groupEpoch?.(this.#groupID)
    const close = () => {
      if (!active || removed) return
      removed = true
      this.clear()
      void dispose().catch(() => {})
    }
    this.#closeForRemoval = close
    const unsubscribe = this.#registry.onEpochChanged?.((groupID, epoch, members) => {
      if (groupID !== this.#groupID) return
      try {
        if (
          observedEpoch == null ||
          epoch !== observedEpoch + 1 ||
          members?.has(this.#peerDID) !== true
        )
          close()
      } catch {
        close()
      }
      observedEpoch = epoch
    })
    return () => {
      active = false
      unsubscribe?.()
      if (this.#closeForRemoval === close) this.#closeForRemoval = undefined
    }
  }

  decrypt(ciphertext: Uint8Array): Promise<Uint8Array> {
    const key = toB64(ciphertext)
    const cached = this.#inFlight.get(key)
    if (cached != null) return cached
    const { promise, resolve, reject } = defer<Uint8Array>()
    this.#pending.push({ ciphertext, resolve, reject })
    if (!this.#flushScheduled) {
      this.#flushScheduled = true
      queueMicrotask(() => this.#flush())
    }
    this.#inFlight.set(key, promise)
    void promise
      .finally(() => {
        this.#inFlight.delete(key)
      })
      .catch(() => {})
    return promise
  }

  #flush(): void {
    this.#flushScheduled = false
    const batch = this.#pending.splice(0)
    void (async () => {
      for (let offset = 0; offset < batch.length; offset += 64) {
        const chunk = batch.slice(offset, offset + 64)
        const outcomes = await this.#registry.withReceiveHandle(this.#groupID, async (handle) => {
          const results: Array<{ ok: true; bytes: Uint8Array } | { ok: false; error: unknown }> = []
          const opened = openedFramesOf(this.#registry, this.#groupID)
          for (const item of chunk) {
            const digest = toB64(blake3(item.ciphertext))
            if (opened.has(digest)) {
              results.push({ ok: false, error: new DuplicateFrameError('frame already opened') })
              continue
            }
            try {
              const epoch = readMessageEpoch(item.ciphertext)
              const { payload, senderDID } = await handle.decrypt({ message: item.ciphertext })
              // Spent now, whatever the checks below decide: a redelivery cannot open again.
              rememberOpened(opened, digest)
              if (senderDID !== undefined && normalizeDID(senderDID) !== this.#peerDID)
                throw new Error('MLS sender does not match hub publisher')
              if (handle.findMemberLeafIndex(this.#peerDID) === undefined) {
                this.clear()
                this.#closeForRemoval?.()
                throw new Error('MLS peer is no longer a group member')
              }
              const current = epoch !== undefined && epoch === handle.epoch
              const frame = decodeFrame(payload)
              if (senderDID === undefined || !current) {
                if (
                  this.#role === 'dialer' &&
                  frame.kind === 'session-end' &&
                  this.#outstanding.has(frame.sessionID)
                ) {
                  this.#retireSession(frame.sessionID)
                }
                const rid = replyID(frame)
                if (
                  this.#role !== 'dialer' ||
                  rid === null ||
                  !this.#outstanding.get(frame.sessionID)?.has(rid)
                )
                  throw new Error('MLS stale or nameless frame is not an outstanding reply')
              }
              if (this.#role === 'dialer' && frame.kind === 'session-end')
                this.#retireSession(frame.sessionID)
              const rid = replyID(frame)
              if (
                this.#role === 'dialer' &&
                rid !== null &&
                frame.kind === 'message' &&
                (frame.body.payload.typ === 'result' || frame.body.payload.typ === 'error')
              ) {
                this.#retireRequest(frame.sessionID, rid)
              }
              results.push({ ok: true, bytes: payload })
            } catch (error) {
              results.push({
                ok: false,
                // Lost, not corrupt: the reader fails what depended on it rather than waiting.
                error: isGenerationExpired(error)
                  ? new ExpiredFrameError('frame key is no longer retained', { cause: error })
                  : error,
              })
              this.#registry.reportDecryptFailure?.({
                groupID: this.#groupID,
                ...epochOf(item.ciphertext),
                error,
              })
            }
          }
          return { result: results, accepted: results.filter((outcome) => outcome.ok).length }
        })
        outcomes.forEach((outcome, index) => {
          const item = chunk[index] as (typeof batch)[number]
          if (outcome.ok) item.resolve(outcome.bytes)
          else item.reject(outcome.error)
        })
      }
    })().catch((error: unknown) => {
      for (const item of batch) item.reject(error)
    })
  }
}

// The sealed epoch for a decrypt-failure report, when the header is readable.
function epochOf(ciphertext: Uint8Array): { epoch?: number } {
  try {
    const epoch = readMessageEpoch(ciphertext)
    return epoch === undefined ? {} : { epoch: Number(epoch) }
  } catch {
    return {}
  }
}
