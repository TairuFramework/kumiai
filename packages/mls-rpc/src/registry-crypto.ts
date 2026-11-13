import { readMessageAAD, readMessageEpoch } from '@kumiai/mls'
import {
  AppFrameStorageError,
  appFrameIdempotencyKey,
  bindAppBatch,
  decodeAppAAD,
  durableClockOf,
  FrameEpochError,
  type GroupCrypto,
  GroupSafetyHeldError,
  InvalidAppEntryError,
} from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'

import {
  assertCryptoSafety,
  assertDurableCryptoSafety,
  ENTRY_SEAL_LABEL,
  type RegistryGroupCryptoParams,
  registerRegistryControlEntryLabel,
} from './crypto.js'
import {
  MAX_OPEN_BATCH_FRAMES,
  type OpenAppInput,
  type OpenAppResult,
  type PendingAppFrames,
} from './persistence-types.js'
import { registryStreamingOpen } from './registry/app-open-binding.js'
import { registryControlBatch } from './registry/control-batch.js'
import { managedEntryCrypto } from './registry/source-crypto-commands.js'

/** Registry crypto uses byte-level seal/receive and owns durable pending frames. */
export function createRegistryGroupCrypto(params: RegistryGroupCryptoParams): GroupCrypto & {
  pending: PendingAppFrames
  unwrapBatch(frames: Array<OpenAppInput>): Promise<Array<OpenAppResult>>
} {
  const { access } = params
  const control = registryControlBatch(access)
  if (control !== undefined)
    registerRegistryControlEntryLabel(control.entryLabelKey, params.entryLabel)
  const managed = managedEntryCrypto(
    access.runtime,
    params.entryLabel ?? ENTRY_SEAL_LABEL,
    params.runtime ?? createRuntime(),
  )
  if (managed === undefined) throw new TypeError('Registry crypto requires managed commands')
  async function unwrapBatch(frames: Array<OpenAppInput>): Promise<Array<OpenAppResult>> {
    assertDurableCryptoSafety(access)
    if (frames.length > MAX_OPEN_BATCH_FRAMES) throw new RangeError('App batch exceeds 64 frames')
    try {
      const results = await access.openBatch(frames)
      for (const result of results) {
        if (result.kind !== 'opened') continue
        const record = result.record
        if (
          record.frame.groupID !== access.key.groupID ||
          record.frame.incarnation !== access.key.incarnation ||
          typeof record.frame.procedure !== 'string' ||
          record.frame.procedure.length === 0 ||
          typeof record.senderDID !== 'string' ||
          record.senderDID.length === 0 ||
          !Number.isSafeInteger(record.epoch) ||
          record.epoch < 0 ||
          record.idempotencyKey !== appFrameIdempotencyKey(record.frame)
        )
          throw new AppFrameStorageError('unwrap: incomplete or wrong-origin saved app frame')
      }
      return results
    } catch (error) {
      if (error instanceof GroupSafetyHeldError) throw error
      throw new AppFrameStorageError('handle access failed during durable open', { cause: error })
    }
  }

  const result: GroupCrypto & { pending: PendingAppFrames; unwrapBatch: typeof unwrapBatch } = {
    durableClock: Reflect.get(access, durableClockOf),
    keyRetention: access.keyRetention,
    epoch: access.epoch,
    frameEpoch: (bytes) => {
      const epoch = readMessageEpoch(bytes)
      return epoch === null || epoch === undefined ? null : Number(epoch)
    },
    frameAAD: readMessageAAD,
    exportSecret: ({ label, length }) => {
      managed.assertAvailable()
      try {
        assertCryptoSafety(access)
      } catch (error) {
        if (error instanceof GroupSafetyHeldError) return Promise.reject(error)
        throw error
      }
      return managed.exportSecret({ label, length })
    },
    sealEntries: async (bytes) => {
      managed.assertAvailable()
      assertCryptoSafety(access)
      return await managed.sealEntries(bytes)
    },
    openEntries: async (bytes) => {
      managed.assertAvailable()
      assertCryptoSafety(access)
      return await managed.openEntries(bytes)
    },
    /**
     * Cold, deferred and exhausted ephemeral sends throw ApplicationLeaseUnavailableError at once.
     * Log intent waits once, bounded, for maintenance. Inadmissible admission throws
     * SendNotAdmissibleError (safety holds refuse separately).
     */
    wrap: async ({ bytes, ...opts }) => {
      assertCryptoSafety(access)
      const aad = opts?.aad ?? new Uint8Array()
      return (await access.seal(bytes, { aad, intent: decodeAppAAD(aad)?.intent ?? 'ephemeral' }))
        .ciphertext
    },
    pending: access.pending,
    unwrapBatch,
    /** Frame-less receive checks intent, AAD, then epoch. Wrong AAD wins over future epoch. */
    unwrap: async ({ bytes, ...opts }) => {
      if (opts?.frame == null) {
        assertCryptoSafety(access)
        const [result] = await access.receive([
          {
            ciphertext: bytes,
            expectedAAD: opts?.expectedAAD ?? readMessageAAD(bytes) ?? new Uint8Array(),
          },
        ])
        if (result == null) throw new Error('unwrap: invalid app frame')
        if (result.kind === 'opened') {
          const { payload, senderDID, handleEpoch, frameEpoch } = result
          if (senderDID == null) {
            throw new Error('unwrap: opened frame has no authenticated sender')
          }
          return { payload, senderDID, epoch: handleEpoch, frameEpoch }
        }
        if (result.reason === 'past-epoch' || result.reason === 'future-epoch') {
          throw new FrameEpochError({
            frameEpoch: result.frameEpoch,
            handleEpoch: result.handleEpoch,
          })
        }
        if (result.reason === 'invalid') {
          throw result.error ?? new Error('unwrap: invalid app frame')
        }
        throw new Error(`unwrap: app frame refused (${result.reason})`)
      }
      const results = await unwrapBatch([
        {
          frame: opts.frame,
          ciphertext: bytes,
          expectedAAD: opts.expectedAAD,
        },
      ])
      const [result] = results
      if (results.length !== 1 || result == null) {
        throw new AppFrameStorageError('unwrap: openBatch must return exactly one result')
      }
      if (result.kind === 'opened') {
        const { payload, senderDID, epoch: frameEpoch } = result.record
        return { payload, senderDID, epoch: result.handleEpoch, frameEpoch }
      }
      if (result.reason === 'past-epoch' || result.reason === 'future-epoch') {
        throw new FrameEpochError({
          frameEpoch: result.frameEpoch,
          handleEpoch: result.handleEpoch,
        })
      }
      if (result.reason === 'malformed-plaintext') {
        throw new InvalidAppEntryError('unwrap: malformed app event plaintext')
      }
      throw new Error(`unwrap: app frame refused (${result.reason})`)
    },
  }
  const binding = registryStreamingOpen(access)
  if (binding !== undefined) bindAppBatch(result, binding)
  return result
}
