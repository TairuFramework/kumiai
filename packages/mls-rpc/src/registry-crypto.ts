import { decryptFramed, readHubAnchorKeys, readMessageAAD, readMessageEpoch } from '@kumiai/mls'
import {
  AppFrameStorageError,
  FrameEpochError,
  type GroupCrypto,
  type GroupUnwrapResult,
  type PendingAppFrames,
} from '@kumiai/rpc'
import { toB64 } from '@sozai/codec'
import type { Runtime } from '@sozai/runtime'

import {
  createGroupCrypto,
  deriveEntryKey,
  openEntries as openLedgerEntries,
  sealEntries as sealLedgerEntries,
} from './crypto.js'
import { assertExportLabel } from './export-labels.js'
import { createRegistryHandleAccess } from './group-handle-access.js'
import type { GroupHandleRegistry } from './group-handle-registry.js'
import {
  readHubEpochKey,
  signHubDelegationForHandle,
  signHubProofForHandle,
} from './hub-signing.js'

const TOPIC_SECRET_CONTEXT = new Uint8Array(0)
const DEFAULT_SECRET_LENGTH = 32
const RECEIVE_DECRYPT_CHUNK = 64

export class DisplacedGroupHandleError extends Error {
  constructor(groupID: string) {
    super(`The MLS handle for group ${groupID} was replaced by a re-admission; rebuild the peer`)
    this.name = 'DisplacedGroupHandleError'
  }
}

export type RegistryPendingAppFrames<TScope> = PendingAppFrames & { scope: TScope }
export type RegistryGroupCryptoParams<TScope> = {
  registry: GroupHandleRegistry<TScope>
  groupID: string
  initialEpoch: number
  runtime: Runtime
  beforeWrap?: () => Promise<void>
  pending?: RegistryPendingAppFrames<TScope>
}

export function createRegistryGroupCrypto<TScope>(
  params: RegistryGroupCryptoParams<TScope> & { pending: RegistryPendingAppFrames<TScope> },
): GroupCrypto & { pending: PendingAppFrames }
export function createRegistryGroupCrypto<TScope>(
  params: RegistryGroupCryptoParams<TScope>,
): GroupCrypto
export function createRegistryGroupCrypto<TScope>(
  params: RegistryGroupCryptoParams<TScope>,
): GroupCrypto {
  const { registry, groupID, initialEpoch, runtime, pending } = params
  const durable =
    pending == null
      ? null
      : createGroupCrypto({
          access: createRegistryHandleAccess({
            registry,
            groupID,
            scope: pending.scope,
            initialEpoch,
          }),
          runtime,
          pending: {
            persistOpened: async () => {
              throw new Error('durable open persistence requires HandleAccess.open')
            },
            list: async () => {
              try {
                return await pending.list()
              } catch (error) {
                throw new AppFrameStorageError('failed to list pending app frames', {
                  cause: error,
                })
              }
            },
            complete: async (id) => {
              try {
                await pending.complete(id)
              } catch (error) {
                throw new AppFrameStorageError('failed to complete pending app frame', {
                  cause: error,
                })
              }
            },
          },
        })

  const exportSecret: GroupCrypto['exportSecret'] = ({ label, length }) => {
    assertExportLabel(label)
    return registry.readHandle({
      groupID,
      fn: async (handle) => {
        const secret = await handle.exportSecret({
          label,
          context: TOPIC_SECRET_CONTEXT,
          length: length ?? DEFAULT_SECRET_LENGTH,
        })
        return { secret, epoch: Number(handle.epoch) }
      },
    })
  }

  const epoch = (): number => registry.groupEpoch(groupID) ?? initialEpoch

  const lineage = registry.handleLineage(groupID)
  const wrap: GroupCrypto['wrap'] = async ({ bytes, aad }) => {
    await params.beforeWrap?.()
    if (registry.handleLineage(groupID) !== lineage) {
      return Promise.reject(new DisplacedGroupHandleError(groupID))
    }
    return registry.encrypt({ groupID, plaintext: bytes, aad })
  }

  const unwrapCache = new Map<string, Promise<GroupUnwrapResult>>()
  type PendingUnwrap = {
    bytes: Uint8Array
    expectedAAD: Uint8Array | undefined
    resolve: (value: GroupUnwrapResult) => void
    reject: (reason: unknown) => void
  }
  const pendingUnwraps: Array<PendingUnwrap> = []
  let flushScheduled = false

  const flushUnwraps = (): void => {
    flushScheduled = false
    const batch = pendingUnwraps.splice(0)
    void (async () => {
      for (let offset = 0; offset < batch.length; offset += RECEIVE_DECRYPT_CHUNK) {
        const chunk = batch.slice(offset, offset + RECEIVE_DECRYPT_CHUNK)
        const outcomes = await registry.withReceiveHandle(groupID, async (handle) => {
          const results: Array<
            { ok: true; value: GroupUnwrapResult } | { ok: false; error: unknown }
          > = []
          for (const item of chunk) {
            try {
              const sealedEpoch = frameEpoch(item.bytes)
              const handleEpoch = Number(handle.epoch)
              if (sealedEpoch != null && sealedEpoch !== handleEpoch) {
                throw new FrameEpochError({ frameEpoch: sealedEpoch, handleEpoch })
              }
              const opened = await decryptFramed(handle, {
                message: item.bytes,
                expectedAAD: item.expectedAAD,
              })
              const value = { ...opened, epoch: handleEpoch }
              results.push({ ok: true, value })
            } catch (error) {
              results.push({ ok: false, error })
            }
          }
          return {
            finish: () => {
              results.forEach((outcome, index) => {
                if (outcome.ok) return
                const sealedEpoch = frameEpoch((chunk[index] as PendingUnwrap).bytes)
                registry.reportDecryptFailure?.({
                  groupID,
                  ...(sealedEpoch == null ? {} : { epoch: sealedEpoch }),
                  error: outcome.error,
                })
              })
              return { result: results, accepted: results.filter((outcome) => outcome.ok).length }
            },
          }
        })
        outcomes.forEach((outcome, index) => {
          const item = chunk[index] as PendingUnwrap
          if (outcome.ok) item.resolve(outcome.value)
          else item.reject(outcome.error)
        })
      }
    })().catch((error: unknown) => {
      for (const item of batch) item.reject(error)
    })
  }

  const unwrap: GroupCrypto['unwrap'] = ({ bytes, ...opts }) => {
    if (opts?.frame != null) {
      if (durable == null) throw new Error('unwrap: pending store required for durable open')
      return durable.unwrap({ bytes, ...opts })
    }
    const expectedAAD = opts?.expectedAAD
    const key = `${toB64(bytes)}:${expectedAAD == null ? '' : toB64(expectedAAD)}`
    const cached = unwrapCache.get(key)
    if (cached != null) {
      return cached
    }
    const promise = new Promise<GroupUnwrapResult>((resolve, reject) => {
      pendingUnwraps.push({ bytes, expectedAAD, resolve, reject })
      if (!flushScheduled) {
        flushScheduled = true
        queueMicrotask(flushUnwraps)
      }
    })
    unwrapCache.set(key, promise)
    void promise
      .finally(() => {
        unwrapCache.delete(key)
      })
      .catch(() => {})
    return promise
  }

  const frameEpoch = (bytes: Uint8Array): number | null => {
    const epochValue = readMessageEpoch(bytes)
    return epochValue == null ? null : Number(epochValue)
  }

  const sealEntries: GroupCrypto['sealEntries'] = async (bytes) => {
    const { key, epoch } = await registry.readHandle({
      groupID,
      fn: async (handle) => ({
        key: await deriveEntryKey({ handle }),
        epoch: Number(handle.epoch),
      }),
    })
    try {
      return { sealed: sealLedgerEntries({ key, entries: bytes, runtime }), epoch }
    } finally {
      key.fill(0)
    }
  }

  const openEntries = async (sealed: Uint8Array): Promise<Uint8Array> => {
    const key = await registry.readHandle({ groupID, fn: (handle) => deriveEntryKey({ handle }) })
    try {
      return openLedgerEntries({ key, sealed })
    } finally {
      key.fill(0)
    }
  }

  return {
    epoch,
    hubAnchor: () =>
      registry.readHandle({ groupID, fn: (handle) => readHubAnchorKeys(handle.anchor) }),
    hubEpochKey: () => registry.readHandle({ groupID, fn: readHubEpochKey }),
    signHubProof: ({ audience, requesterDID, chainID, issuedAt }) =>
      registry.readHandle({
        groupID,
        fn: (handle) =>
          signHubProofForHandle({ handle, audience, requesterDID, chainID, issuedAt }),
      }),
    signHubDelegation: ({ chainID, delegateKey, requesterDID, notAfter, nonce }) =>
      registry.readHandle({
        groupID,
        fn: (handle) =>
          signHubDelegationForHandle({
            handle,
            chainID,
            delegateKey,
            requesterDID,
            notAfter,
            nonce,
          }),
      }),
    exportSecret,
    wrap,
    unwrap,
    frameAAD: readMessageAAD,
    frameEpoch,
    sealEntries,
    openEntries,
    ...(durable?.pending == null ? {} : { pending: durable.pending }),
  }
}
