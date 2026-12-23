import { normalizeDID } from '@kokuin/token'
import {
  DuplicateFrameError,
  decodeEnvelope,
  decodeFrame,
  type Encryptor,
  ExpiredFrameError,
  type HubFrame,
  type MailboxHub,
  RetiredFrameError,
  TunnelErrors,
} from '@kumiai/hub-tunnel'
import { type GroupHandle, isGenerationExpired, readMessageEpoch } from '@kumiai/mls'
import { blake3 } from '@noble/hashes/blake3.js'
import { defer } from '@sozai/async'
import { toB64 } from '@sozai/codec'

export type DecryptFailure = {
  groupID: string
  epoch?: number
  error: unknown
}

export type MLSEncryptorRegistry = {
  withSenderHandle<T>(groupID: string, fn: (handle: GroupHandle) => Promise<T>): Promise<T>
  withReceiveHandle<T>(
    groupID: string,
    fn: (handle: GroupHandle) => Promise<{ result: T; accepted: number }>,
  ): Promise<T>
  groupEpoch?(groupID: string): number | null | undefined
  onEpochChanged?(
    listener: (groupID: string, epoch: number, members?: ReadonlySet<string>) => void,
  ): () => void
  reportDecryptFailure?(failure: DecryptFailure): void
}

export type MLSEncryptorParams = {
  registry: MLSEncryptorRegistry
  groupID: string
  peerDID: string
  role: 'dialer' | 'listener'
}

const OPENED_FRAME_MEMORY = 1024
const GIVEN_UP_MEMORY = 1024

type FrameMemory = {
  opened: Set<string>
  givenUpRequests: Set<string>
  givenUpSessions: Set<string>
}

const frameMemories = new WeakMap<MLSEncryptorRegistry, Map<string, FrameMemory>>()

function frameMemoryOf(registry: MLSEncryptorRegistry, groupID: string): FrameMemory {
  let groups = frameMemories.get(registry)
  if (groups == null) {
    groups = new Map()
    frameMemories.set(registry, groups)
  }
  let memory = groups.get(groupID)
  if (memory == null) {
    memory = { opened: new Set(), givenUpRequests: new Set(), givenUpSessions: new Set() }
    groups.set(groupID, memory)
  }
  return memory
}

function rememberOpened(opened: Set<string>, digest: string): void {
  opened.add(digest)
  if (opened.size > OPENED_FRAME_MEMORY) opened.delete(opened.values().next().value as string)
}

type RememberGivenUpParams = { givenUp: Set<string>; key: string }

function rememberGivenUp({ givenUp, key }: RememberGivenUpParams): void {
  givenUp.delete(key)
  givenUp.add(key)
  if (givenUp.size > GIVEN_UP_MEMORY) givenUp.delete(givenUp.values().next().value as string)
}

type RequestKeyParams = { sessionID: string; rid: string }

function requestKey({ sessionID, rid }: RequestKeyParams): string {
  return `${sessionID}\n${rid}`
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
        this.#memory().givenUpRequests.delete(requestKey({ sessionID: frame.sessionID, rid }))
        this.#outstanding.set(frame.sessionID, pending)
        this.#pendingPublish.set(toB64(encrypted), { sessionID: frame.sessionID, rid })
      } else if (frame.kind === 'session-end') {
        this.retireSession(frame.sessionID)
      } else if (frame.kind === 'message' && frame.body.payload.typ === 'abort') {
        const cancelled = frame.body.payload.rid
        if (typeof cancelled === 'string') {
          this.#retireRequest(frame.sessionID, cancelled)
          rememberGivenUp({
            givenUp: this.#memory().givenUpRequests,
            key: requestKey({ sessionID: frame.sessionID, rid: cancelled }),
          })
        }
      }
    }
    return encrypted
  }

  trackPublish(hub: MailboxHub): MailboxHub {
    return {
      ...hub,
      publish: async (params) => {
        let ciphertext: string | undefined
        try {
          ciphertext = decodeEnvelope(params.payload).ciphertext
        } catch {}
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

  retireSession(sessionID: string): void {
    this.#retireSession(sessionID)
    rememberGivenUp({ givenUp: this.#memory().givenUpSessions, key: sessionID })
  }

  #memory(): FrameMemory {
    return frameMemoryOf(this.#registry, this.#groupID)
  }

  #wasGivenUp(frame: HubFrame): boolean {
    if (this.#role !== 'dialer') return false
    const rid = replyID(frame)
    if (rid === null && frame.kind !== 'session-end') return false
    const { givenUpRequests, givenUpSessions } = this.#memory()
    return (
      givenUpSessions.has(frame.sessionID) ||
      (rid !== null && givenUpRequests.has(requestKey({ sessionID: frame.sessionID, rid })))
    )
  }

  #retireSession(sessionID: string): void {
    this.#outstanding.delete(sessionID)
    for (const [ciphertext, published] of this.#pendingPublish) {
      if (published.sessionID === sessionID) this.#pendingPublish.delete(ciphertext)
    }
  }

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
          const { opened } = this.#memory()
          for (const item of chunk) {
            const digest = toB64(blake3(item.ciphertext))
            if (opened.has(digest)) {
              results.push({ ok: false, error: new DuplicateFrameError('frame already opened') })
              continue
            }
            try {
              const epoch = readMessageEpoch(item.ciphertext)
              const { payload, senderDID } = await handle.decrypt({ message: item.ciphertext })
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
                ) {
                  if (senderDID !== undefined && this.#wasGivenUp(frame))
                    throw new RetiredFrameError(
                      'frame is for a request or session the dialer retired',
                    )
                  throw new Error('MLS stale or nameless frame is not an outstanding reply')
                }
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
              if (TunnelErrors.isDirect(error, 'FRAME_RETIRED')) {
                results.push({ ok: false, error })
                continue
              }
              results.push({
                ok: false,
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

function epochOf(ciphertext: Uint8Array): { epoch?: number } {
  try {
    const epoch = readMessageEpoch(ciphertext)
    return epoch === undefined ? {} : { epoch: Number(epoch) }
  } catch {
    return {}
  }
}
