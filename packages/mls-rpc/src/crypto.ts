import { type GroupHandle, readMessageAAD, readMessageEpoch } from '@kumiai/mls'
import {
  AppFrameStorageError,
  appFrameIdempotencyKey,
  decodeAppEventPlaintext,
  durableClockOf,
  FrameEpochError,
  type GroupCrypto,
  GroupSafetyHeldError,
  InvalidAppEntryError,
  isAppFrameStorageError,
  LedgerEntryRefusedError,
  PeerRemovedError,
  type PendingAppFrame,
  type PendingAppFrames,
  sortPendingAppFrames,
  UnsupportedLedgerEntriesVersionError,
} from '@kumiai/rpc'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { createRuntime, type Runtime } from '@sozai/runtime'

import type { UnmanagedHandleAccess } from './access.js'
import { propagateDurableClock } from './durable-clock.js'
import type {
  OpenAppInput,
  OpenAppResult,
  PendingAppFrames as RegistryPendingFrames,
} from './persistence-types.js'
import { bindAdmissionAccess } from './registry/admission-configuration.js'
import type { RegistryHandleAccess } from './registry/types.js'
import { createRegistryGroupCrypto } from './registry-crypto.js'
import { assertNotTerminal } from './terminal-admission.js'

/**
 * Label the ledger-entry seal key is exported under. Distinct from any label a caller passes to
 * `exportSecret`: that names a topic secret handed to anything that derives one, while this key
 * opens the group's control-ledger bodies — sharing one exported secret between the two would
 * make every holder of the topic label a reader of the ledger. `exportSecret` refuses this label
 * from a caller (see below).
 */
export const ENTRY_SEAL_LABEL = 'kumiai/ledger-entries/v1'

/** The exporter context. Fixed: the label already separates each consumer. */
const EXPORT_CONTEXT = new Uint8Array()

/**
 * Exporter output length: 32 bytes, since XChaCha20-Poly1305 takes a 256-bit key — not the
 * ciphersuite's KDF length. RFC 9420 §8.5's exporter is HKDF-Expand with a caller-chosen output
 * length bound into the info field, so 32 bytes come back under any suite; deriving this from
 * the suite instead would return 48 on SHA-384 and break every seal.
 */
const SECRET_LENGTH = 32

/** XChaCha20-Poly1305's nonce, carried in the clear ahead of the ciphertext. */
const ENTRY_NONCE_BYTES = 24

/**
 * Sealed blob format version, first byte, in the clear: [ VERSION(1) | NONCE(24) | CIPHERTEXT ]
 *
 * Unauthenticated by necessity — read to decide how to open, so it can't be under the seal; a
 * hub that rewrites it only changes which error is reported. Buys diagnosis, not compatibility:
 * no v1 peer can read a v2 blob regardless, but the failure reads as "unsupported version"
 * rather than an AEAD refusal indistinguishable from a wrong epoch or a tampered frame.
 */
const ENTRY_VERSION = 1

export const registryControlEntryLabels = new WeakMap<object, string>()

export function registerRegistryControlEntryLabel(key: object, label = ENTRY_SEAL_LABEL): void {
  const registered = registryControlEntryLabels.get(key)
  if (registered !== undefined && registered !== label)
    throw new TypeError('Registry entry label conflicts with its registered label')
  registryControlEntryLabels.set(key, label)
}

export function assertOpenableEpoch(group: GroupHandle, bytes: Uint8Array): void {
  const frameEpoch = readMessageEpoch(bytes)
  const epoch = Number(group.epoch)
  if (
    frameEpoch != null &&
    Number(frameEpoch) !== epoch &&
    !group.state.historicalReceiverData.has(frameEpoch)
  )
    throw new FrameEpochError({ frameEpoch: Number(frameEpoch), handleEpoch: epoch })
}

export type DeriveEntryKeyParams = { handle: GroupHandle; label?: string }

export function deriveEntryKey({ handle, label }: DeriveEntryKeyParams): Promise<Uint8Array> {
  return handle.exportSecret({
    label: label ?? ENTRY_SEAL_LABEL,
    context: new Uint8Array(),
    length: SECRET_LENGTH,
  })
}

export type SealEntriesParams = {
  key: Uint8Array
  entries: Uint8Array
  runtime?: Runtime
}

export function sealEntries({
  key,
  entries,
  runtime = createRuntime(),
}: SealEntriesParams): Uint8Array {
  // Random per seal: two members can frame a commit at the same epoch.
  const nonce = runtime.getRandomValues(new Uint8Array(ENTRY_NONCE_BYTES))
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(entries)
  const sealed = new Uint8Array(1 + nonce.length + ciphertext.length)
  sealed[0] = ENTRY_VERSION
  sealed.set(nonce, 1)
  sealed.set(ciphertext, 1 + nonce.length)
  return sealed
}

export function assertSealedEntryBlob(sealed: Uint8Array): void {
  if (sealed.length !== 0 && sealed[0] !== ENTRY_VERSION) {
    throw new UnsupportedLedgerEntriesVersionError(
      `openEntries: unsupported blob version ${sealed[0]}`,
    )
  }
  if (sealed.length <= 1 + ENTRY_NONCE_BYTES)
    throw new LedgerEntryRefusedError('openEntries: not a sealed blob', { reason: 'malformed' })
}

export type OpenEntriesParams = {
  key: Uint8Array
  sealed: Uint8Array
}

export function openEntries({ key, sealed }: OpenEntriesParams): Uint8Array {
  assertSealedEntryBlob(sealed)
  try {
    return xchacha20poly1305(key, sealed.subarray(1, 1 + ENTRY_NONCE_BYTES)).decrypt(
      sealed.subarray(1 + ENTRY_NONCE_BYTES),
    )
  } catch (error) {
    if (error instanceof Error && error.message === 'invalid tag')
      throw new LedgerEntryRefusedError('Ledger entry authentication refused', { cause: error })
    throw error
  }
}

export type GroupCryptoParams = {
  access: UnmanagedHandleAccess
  /**
   * Override the ledger-entry seal's exporter label. Members must agree on it, or they can't
   * apply each other's commits.
   */
  entryLabel?: string
  /** Runtime providing platform primitives. Defaults to `createRuntime()`. */
  runtime?: Runtime
  /** Atomic host store for post-open handle state and the pending record. */
  pending?: PendingAppFrames & {
    persistOpened(stagedState: Uint8Array, record: PendingAppFrame): Promise<void>
    list(): Promise<Array<PendingAppFrame>>
    complete(id: string): Promise<void>
  }
}

export type RegistryGroupCryptoParams = Omit<GroupCryptoParams, 'access' | 'pending'> & {
  access: RegistryHandleAccess
}

/**
 * {@link GroupCrypto} over MLS. Each wrap consumes a fresh application ratchet key.
 * Registry access uses its private leased sender. Simple access mutates its sending handle.
 *
 * Registry `wrap` derives intent from AAD (empty/unrecognised means ephemeral).
 * Ephemeral sends immediately throw `ApplicationLeaseUnavailableError` for cold, deferred
 * (including pending own proposals) or exhausted leases. Log sends take one bounded wait.
 * Inadmissible admissions throw `SendNotAdmissibleError`. Safety holds refuse separately.
 *
 * Frame-less registry `unwrap` checks intent, then AAD, then epoch before touching the ratchet.
 * An AAD mismatch therefore wins over a future-epoch refusal. Durable unwrap uses openBatch.
 *
 * Exported secrets derive from the MLS epoch exporter. Frame readers return null for
 * undecodable messages. Ciphertext bytes differ even when plaintext is identical.
 */
export function createGroupCrypto(params: RegistryGroupCryptoParams): GroupCrypto & {
  pending: RegistryPendingFrames
  unwrapBatch(frames: Array<OpenAppInput>): Promise<Array<OpenAppResult>>
}
export function createGroupCrypto(
  params: GroupCryptoParams & { pending: NonNullable<GroupCryptoParams['pending']> },
): GroupCrypto & { pending: PendingAppFrames }
export function createGroupCrypto(params: GroupCryptoParams): GroupCrypto
export function createGroupCrypto(
  params: GroupCryptoParams | RegistryGroupCryptoParams,
): GroupCrypto {
  propagateDurableClock({}, [params.access, 'pending' in params ? params.pending : undefined])
  const crypto =
    'openBatch' in params.access && typeof params.access.openBatch === 'function'
      ? propagateDurableClock(createRegistryGroupCrypto(params as RegistryGroupCryptoParams), [
          params.access,
        ])
      : propagateDurableClock(createLegacyGroupCrypto(params as GroupCryptoParams), [
          params.access,
          (params as GroupCryptoParams).pending,
        ])
  if (crypto.pending !== undefined) propagateDurableClock(crypto.pending, [crypto])
  return crypto
}

function createLegacyGroupCrypto(params: GroupCryptoParams): GroupCrypto {
  const { access, pending } = params
  if (pending !== undefined)
    bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
  const base = createGroupCryptoBase(params)
  return {
    ...base,
    unwrap: async ({ bytes, ...opts }) => {
      if (opts?.frame != null) {
        assertDurableCryptoSafety(access)
        if (pending == null) throw new Error('unwrap: pending store required for durable open')
        const frame = opts.frame
        // Wrapped here, not inside `fn`: a transactional adapter makes the write after `fn`.
        const persistOpened = async (state: Uint8Array, record: PendingAppFrame) => {
          try {
            await pending.persistOpened(state, record)
          } catch (error) {
            throw new AppFrameStorageError('failed to persist opened app frame', { cause: error })
          }
        }
        let openFailure: { error: unknown } | undefined
        const open = async (group: GroupHandle, persistStaged: typeof persistOpened) => {
          assertDurableCryptoSafety(access)
          const ciphertext = Uint8Array.from(bytes)
          const epoch = Number(group.epoch)
          const frameEpoch = readMessageEpoch(ciphertext)
          if (
            frameEpoch != null &&
            Number(frameEpoch) !== epoch &&
            !group.state.historicalReceiverData.has(frameEpoch)
          ) {
            throw new FrameEpochError({ frameEpoch: Number(frameEpoch), handleEpoch: epoch })
          }
          const result = await group.decryptStaged({
            message: ciphertext,
            opts,
            persist: async (stagedState, result) => {
              // The handle adopts the staged state only after this returns: a fault here leaves
              // the key unspent, so the frame must be retried, not dropped.
              try {
                const plaintext = decodeAppEventPlaintext(result.payload)
                if (plaintext === null)
                  throw new InvalidAppEntryError('unwrap: malformed app event plaintext')
                const openedFrame = { ...frame, procedure: plaintext.procedure }
                if (frameEpoch == null) throw new Error('unwrap: opened frame has no epoch')
                await persistStaged(stagedState, {
                  frame: openedFrame,
                  payload: result.payload,
                  senderDID: result.senderDID,
                  epoch: Number(frameEpoch),
                  idempotencyKey: appFrameIdempotencyKey(openedFrame),
                })
              } catch (error) {
                if (error instanceof InvalidAppEntryError || isAppFrameStorageError(error))
                  throw error
                throw new AppFrameStorageError('failed to stage opened app frame', { cause: error })
              }
            },
          })
          return { ...result, epoch, frameEpoch: Number(frameEpoch) }
        }
        let opened: Awaited<ReturnType<typeof open>>
        try {
          opened = await access.open({
            fn: async (group, persistStaged) => {
              try {
                return await open(group, persistStaged)
              } catch (error) {
                openFailure = { error }
                throw error
              }
            },
            persistOpened,
          })
        } catch (error) {
          // The open's own refusal says whether the frame is dead. Anything the adapter raised
          // around it (a restore, a read) left the key unspent, so the lane must retry.
          if (
            (openFailure !== undefined && error === openFailure.error) ||
            isAppFrameStorageError(error) ||
            error instanceof GroupSafetyHeldError ||
            error instanceof PeerRemovedError
          )
            throw error
          throw new AppFrameStorageError('handle access failed during durable open', {
            cause: error,
          })
        }
        return {
          payload: opened.payload,
          senderDID: opened.senderDID,
          epoch: opened.epoch,
          frameEpoch: opened.frameEpoch,
        }
      }
      return base.unwrap({ bytes, ...opts })
    },
    ...(pending == null
      ? {}
      : {
          pending: {
            abandon: (input) => pending.abandon(input),
            exemptions: (key) => pending.exemptions(key),
            listAppDrainNotices: () => pending.listAppDrainNotices(),
            ackAppDrainNotice: (id) => pending.ackAppDrainNotice(id),
            list: async () => sortPendingAppFrames(await pending.list()),
            complete: (id: string) => pending.complete(id),
          },
        }),
  }
}

export function assertCryptoSafety(access: Pick<UnmanagedHandleAccess, 'admission'>): void {
  const admission = access.admission()
  if (
    !admission.admissible &&
    (admission.reason === 'fork-halted' || admission.reason === 'recovery-unavailable')
  )
    throw new GroupSafetyHeldError(admission.reason)
}

export function assertDurableCryptoSafety(access: Pick<UnmanagedHandleAccess, 'admission'>): void {
  // Admission can fail on a reversible retirement fence before any receive key is spent.
  try {
    assertNotTerminal(access)
    assertCryptoSafety(access)
  } catch (error) {
    if (
      error instanceof GroupSafetyHeldError ||
      error instanceof PeerRemovedError ||
      isAppFrameStorageError(error)
    )
      throw error
    throw new AppFrameStorageError('handle admission failed during durable open', { cause: error })
  }
}

export function createGroupCryptoBase(
  params: Omit<GroupCryptoParams, 'access' | 'pending'> & {
    access: Pick<UnmanagedHandleAccess, 'keyRetention' | 'epoch' | 'admission' | 'read' | 'mutate'>
  },
): GroupCrypto {
  const { access, entryLabel = ENTRY_SEAL_LABEL, runtime = createRuntime() } = params
  const assertSafety = () => {
    assertNotTerminal(access)
    assertCryptoSafety(access)
  }
  return {
    durableClock: Reflect.get(access, durableClockOf),
    keyRetention: access.keyRetention,
    epoch: () => access.epoch(),

    // Passed straight through to the handle's exporter, except `entryLabel`: reusing it would
    // not be an independent export — it's the exact exporter call `sealEntries`/`openEntries`
    // make below (same context, same `SECRET_LENGTH`), so it would hand back the ledger-entry
    // seal key under another name. Refused here, loudly, rather than left to the doc alone.
    exportSecret: ({ label, length = SECRET_LENGTH }) => {
      try {
        assertSafety()
      } catch (error) {
        if (error instanceof GroupSafetyHeldError) return Promise.reject(error)
        throw error
      }
      if (label === entryLabel) {
        throw new Error(`exportSecret: label '${label}' is reserved for the ledger-entry seal`)
      }
      return access.read(async (group) => {
        assertSafety()
        return {
          secret: await group.exportSecret({ label, context: EXPORT_CONTEXT, length }),
          epoch: Number(group.epoch),
        }
      })
    },

    wrap: async ({ bytes, ...opts }) => {
      assertSafety()
      return await access.mutate((group) => {
        assertSafety()
        return group.encrypt({ plaintext: bytes, ...opts })
      })
    },

    sealEntries: async (bytes) => {
      assertSafety()
      const { key, epoch } = await access.read(async (group) => {
        assertSafety()
        return {
          key: await deriveEntryKey({ handle: group, label: entryLabel }),
          epoch: Number(group.epoch),
        }
      })
      try {
        assertSafety()
        return { sealed: sealEntries({ key, entries: bytes, runtime }), epoch }
      } finally {
        key.fill(0)
      }
    },

    openEntries: async (sealed) => {
      assertSafety()
      assertSealedEntryBlob(sealed)
      const key = await access.read((group) => {
        assertSafety()
        return deriveEntryKey({ handle: group, label: entryLabel })
      })
      try {
        assertSafety()
        return openEntries({ key, sealed })
      } finally {
        key.fill(0)
      }
    },

    unwrap: async ({ bytes, ...opts }) => {
      assertSafety()
      const { payload, senderDID, epoch, frameEpoch } = await access.mutate(async (group) => {
        assertSafety()
        const epoch = Number(group.epoch)
        const ciphertext = Uint8Array.from(bytes)
        assertOpenableEpoch(group, ciphertext)
        const opened = await group.decrypt({ message: ciphertext, ...opts })
        if (opened.senderDID == null)
          throw new Error('unwrap: opened frame has no authenticated sender')
        const frameEpoch = readMessageEpoch(ciphertext)
        if (frameEpoch == null) throw new Error('unwrap: opened frame has no epoch')
        return { ...opened, senderDID: opened.senderDID, epoch, frameEpoch: Number(frameEpoch) }
      })
      return { payload, senderDID, epoch, frameEpoch }
    },

    frameEpoch: (bytes) => {
      // Total by contract: readMessageEpoch never throws and answers without a key.
      const epoch = readMessageEpoch(bytes)
      return epoch == null ? null : Number(epoch)
    },
    frameAAD: (bytes) => readMessageAAD(bytes),
  }
}
