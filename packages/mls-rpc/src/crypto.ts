import { type GroupHandle, readHubAnchorKeys, readMessageAAD, readMessageEpoch } from '@kumiai/mls'
import type { SealEntriesResult } from '@kumiai/rpc'
import {
  AppFrameStorageError,
  FrameEpochError,
  type GroupCrypto,
  isAppFrameStorageError,
  MalformedCommitCompanionError,
  type PendingAppFrame,
  type PendingAppFrames,
  sortPendingAppFrames,
} from '@kumiai/rpc'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { createRuntime, type Runtime } from '@sozai/runtime'

import type { HandleAccess } from './access.js'
import { assertExportLabel, ENTRY_SEAL_LABEL, isSigningOrTunnelLabel } from './export-labels.js'
import {
  readHubEpochKey,
  signHubDelegationForHandle,
  signHubProofForHandle,
} from './hub-signing.js'

export { ENTRY_SEAL_LABEL } from './export-labels.js'

const EXPORT_CONTEXT = new Uint8Array()

const SECRET_LENGTH = 32

const ENTRY_NONCE_BYTES = 24

const ENTRY_VERSION = 1

type OpenedAppFrame = {
  payload: Uint8Array
  senderDID: string
  aad: Uint8Array
  epoch: number
}

export type DeriveEntryKeyParams = {
  handle: GroupHandle
  label?: string
}

export async function deriveEntryKey({ handle, label }: DeriveEntryKeyParams): Promise<Uint8Array> {
  if (label != null && isSigningOrTunnelLabel(label)) assertExportLabel(label)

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
  const nonce = runtime.getRandomValues(new Uint8Array(ENTRY_NONCE_BYTES))
  const ciphertext = xchacha20poly1305(key, nonce).encrypt(entries)
  const sealed = new Uint8Array(1 + nonce.length + ciphertext.length)
  sealed[0] = ENTRY_VERSION
  sealed.set(nonce, 1)
  sealed.set(ciphertext, 1 + nonce.length)
  return sealed
}

export type SealEntriesForHandleParams = DeriveEntryKeyParams & {
  entries: Uint8Array
  runtime: Runtime
}

export async function sealEntriesForHandle({
  handle,
  entries,
  runtime,
  label,
}: SealEntriesForHandleParams): Promise<SealEntriesResult> {
  const key = await deriveEntryKey({ handle, label })
  try {
    return { sealed: sealEntries({ key, entries, runtime }), epoch: Number(handle.epoch) }
  } finally {
    key.fill(0)
  }
}

function assertSealedEntryBlob(sealed: Uint8Array): void {
  if (sealed.length <= 1 + ENTRY_NONCE_BYTES)
    throw new MalformedCommitCompanionError('openEntries: not a sealed blob')
  if (sealed[0] !== ENTRY_VERSION) {
    throw new MalformedCommitCompanionError(`openEntries: unsupported blob version ${sealed[0]}`)
  }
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
    throw new MalformedCommitCompanionError('openEntries: authentication failed', { cause: error })
  }
}

export type GroupCryptoParams = {
  access: HandleAccess
  entryLabel?: string
  runtime?: Runtime
  pending?: {
    persistOpened(stagedState: Uint8Array, record: PendingAppFrame): Promise<void>
    list(): Promise<Array<PendingAppFrame>>
    complete(id: string): Promise<void>
  }
}

export async function exportSecretForHandle({
  handle,
  label,
  length = SECRET_LENGTH,
  entryLabel = ENTRY_SEAL_LABEL,
}: {
  handle: GroupHandle
  label: string
  length?: number
  entryLabel?: string
}): Promise<{ secret: Uint8Array; epoch: number }> {
  assertExportLabel(label)
  if (label === entryLabel)
    throw new Error(`exportSecret: label '${label}' is reserved for the ledger-entry seal`)
  return {
    secret: await handle.exportSecret({ label, context: EXPORT_CONTEXT, length }),
    epoch: Number(handle.epoch),
  }
}

export function createGroupCrypto(
  params: GroupCryptoParams & { pending: NonNullable<GroupCryptoParams['pending']> },
): GroupCrypto & { pending: PendingAppFrames }
export function createGroupCrypto(params: GroupCryptoParams): GroupCrypto
export function createGroupCrypto(params: GroupCryptoParams): GroupCrypto {
  const { access, entryLabel = ENTRY_SEAL_LABEL, runtime = createRuntime(), pending } = params

  if (isSigningOrTunnelLabel(entryLabel)) assertExportLabel(entryLabel)

  return {
    hubAnchor: () => access.read((handle) => readHubAnchorKeys(handle.anchor)),
    hubEpochKey: () => access.read(readHubEpochKey),
    signHubProof: ({ audience, requesterDID, chainID, issuedAt }) =>
      access.read((handle) =>
        signHubProofForHandle({ handle, audience, requesterDID, chainID, issuedAt }),
      ),
    signHubDelegation: ({ chainID, delegateKey, requesterDID, notAfter, nonce }) =>
      access.read((handle) =>
        signHubDelegationForHandle({ handle, chainID, delegateKey, requesterDID, notAfter, nonce }),
      ),
    epoch: () => access.epoch(),
    exportSecret: ({ label, length }) => {
      assertExportLabel(label)
      if (label === entryLabel)
        throw new Error(`exportSecret: label '${label}' is reserved for the ledger-entry seal`)
      return access.read((handle) => exportSecretForHandle({ handle, label, length, entryLabel }))
    },
    wrap: ({ bytes, aad }) => access.encrypt({ plaintext: bytes, aad }),
    sealEntries: async (bytes) => {
      const { key, epoch } = await access.read(async (group) => ({
        key: await deriveEntryKey({ handle: group, label: entryLabel }),
        epoch: Number(group.epoch),
      }))
      try {
        return { sealed: sealEntries({ key, entries: bytes, runtime }), epoch }
      } finally {
        key.fill(0)
      }
    },
    openEntries: async (sealed) => {
      assertSealedEntryBlob(sealed)
      const key = await access.read((group) => deriveEntryKey({ handle: group, label: entryLabel }))
      try {
        return openEntries({ key, sealed })
      } finally {
        key.fill(0)
      }
    },
    unwrap: async ({ bytes, ...opts }) => {
      if (opts?.frame != null) {
        if (pending == null) throw new Error('unwrap: pending store required for durable open')
        const frame = opts.frame
        const persistOpened = async (state: Uint8Array, record: PendingAppFrame) => {
          try {
            await pending.persistOpened(state, record)
          } catch (error) {
            throw new AppFrameStorageError('failed to persist opened app frame', { cause: error })
          }
        }
        let openError: unknown
        const open = async (
          group: GroupHandle,
          persistStaged: typeof persistOpened,
        ): Promise<OpenedAppFrame> => {
          const epoch = Number(group.epoch)
          const frameEpoch = readMessageEpoch(bytes)
          if (frameEpoch != null && Number(frameEpoch) !== epoch) {
            throw new FrameEpochError({ frameEpoch: Number(frameEpoch), handleEpoch: epoch })
          }
          const result = await group.decryptStaged({
            message: bytes,
            opts,
            persist: async (stagedState, result) => {
              try {
                await persistStaged(stagedState, {
                  frame,
                  payload: result.payload,
                  senderDID: result.senderDID,
                })
              } catch (error) {
                if (isAppFrameStorageError(error)) throw error
                throw new AppFrameStorageError('failed to stage opened app frame', { cause: error })
              }
            },
          })
          return { ...result, epoch }
        }
        let opened: OpenedAppFrame
        try {
          opened = await access.open({
            fn: async (group, persistStaged) => {
              try {
                return await open(group, persistStaged)
              } catch (error) {
                openError = error
                throw error
              }
            },
            persistOpened,
          })
        } catch (error) {
          if (error === openError || isAppFrameStorageError(error)) throw error
          throw new AppFrameStorageError('handle access failed during durable open', {
            cause: error,
          })
        }
        return { payload: opened.payload, senderDID: opened.senderDID, epoch: opened.epoch }
      }
      const { payload, senderDID, epoch } = await access.mutate(async (group) => {
        const epoch = Number(group.epoch)
        const frameEpoch = readMessageEpoch(bytes)
        if (frameEpoch != null && Number(frameEpoch) !== epoch) {
          throw new FrameEpochError({ frameEpoch: Number(frameEpoch), handleEpoch: epoch })
        }
        const opened = await group.decrypt({ message: bytes, ...opts })
        return { ...opened, epoch }
      })
      if (senderDID == null) {
        throw new Error('unwrap: opened frame has no authenticated sender')
      }
      return { payload, senderDID, epoch }
    },
    frameEpoch: (bytes) => {
      const epoch = readMessageEpoch(bytes)
      return epoch == null ? null : Number(epoch)
    },
    frameAAD: (bytes) => readMessageAAD(bytes),
    ...(pending == null
      ? {}
      : {
          pending: {
            list: async () => sortPendingAppFrames(await pending.list()),
            complete: (id: string) => pending.complete(id),
          },
        }),
  }
}
