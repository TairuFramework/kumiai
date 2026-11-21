import {
  type GroupHandle,
  type Relinquished,
  readMessageAAD,
  readMessageEpoch,
  relinquishSend,
} from '@kumiai/mls'
import {
  appFrameIdempotencyKey,
  type BatchBudget,
  compareLogPositions,
  decodeAppEventPlaintext,
  frameID,
  GroupSafetyHeldError,
  isAppLogPosition,
  sortPendingAppFrames,
} from '@kumiai/rpc'

import type { ControlRead } from '../access.js'
import { type EntryCapability, type EntryReads, entryReadsAttempt } from '../entry-capability.js'
import { handlerCompletionForEntry } from '../handler-completion.js'
import { copyStoredValue, sameStoredValue } from '../memory-incarnation-stores.js'
import { bindRegistryOpenedDelivery } from '../opened-delivery.js'
import { DisplacedGroupHandleError, GroupStateConflictError } from '../persistence-errors.js'
import {
  type AppPoisonRecord,
  type GroupStores,
  type GroupTransaction,
  MAX_OPEN_BATCH_FRAMES,
  type OpenAppInput,
  type OpenAppResult,
  type PendingAppFrame,
  type PreOpenAppFrameRef,
  RECEIVE_SAVE_ATTEMPTS,
} from '../persistence-types.js'
import type { RegistryOwner } from './access.js'
import type { RegistryStreamingOpen } from './app-open-binding.js'
import type { createLiveSend } from './live-send.js'
import type { Reservation } from './reserve.js'
import { RetainedTrustUnavailableError } from './safety.js'
import { sourceCryptoScope } from './source-crypto-commands.js'
import type { SourceBinding } from './source-executor-types.js'
import type { ReadableGroupState, RegistryHandleAccess } from './types.js'

function sameKey(
  a: { groupID: string; incarnation: number },
  b: { groupID: string; incarnation: number },
): boolean {
  return a.groupID === b.groupID && a.incarnation === b.incarnation
}
function sameOccurrence(a: PreOpenAppFrameRef, b: PreOpenAppFrameRef): boolean {
  return (
    a.id === b.id && a.topicID === b.topicID && a.segment === b.segment && a.position === b.position
  )
}
class Noop extends Error {
  #results: Array<OpenAppResult>
  constructor({ results = [] }: { results?: Array<OpenAppResult> } = {}) {
    super('No app transition')
    this.#results = results
  }
  get results(): Array<OpenAppResult> {
    return this.#results
  }
}

export function createRegistryAppOpen<TTx extends GroupTransaction>(params: {
  owner: RegistryOwner
  binding: object
  capability: EntryCapability<TTx>
  run: ReturnType<typeof createLiveSend<TTx>>['run']
  isolated(reads: EntryReads, assertMutationSafety?: () => void): Promise<ControlRead>
  recordFor(
    captured: Relinquished,
    value: RegistryOwner['value'],
  ): Promise<{
    record: ReadableGroupState
    reservation: Reservation | null
    eligibility: Uint8Array
  }>
  assertAvailable(): void
  assertSourceBinding(binding: SourceBinding): void
  assertCurrent(): void
  assertSafety(): void
  assertWorkSafety(stores: GroupStores<TTx>): Promise<void>
  publish(): void
  diagnoseFailure(error: unknown): Promise<void>
}): {
  openBatch(inputs: Array<OpenAppInput>, binding: SourceBinding): Promise<Array<OpenAppResult>>
  pending: RegistryHandleAccess['pending']
  openReady: RegistryStreamingOpen
} {
  const { owner, capability } = params
  const n = owner.key.incarnation
  async function prepare(
    inputs: Array<OpenAppInput>,
    budget?: BatchBudget,
    binding = owner.sourceBinding,
  ): Promise<Array<OpenAppResult>> {
    capability.assertRoot()
    if (inputs.length === 0) return []
    if (budget === undefined && inputs.length > MAX_OPEN_BATCH_FRAMES)
      throw new RangeError('App batch exceeds 64 frames')
    const frames = copyStoredValue(
      inputs.slice(0, budget === undefined ? inputs.length : Math.min(64, budget.maxFrames)),
    )
    for (const { frame } of frames) {
      if (frame.groupID !== owner.key.groupID || frame.incarnation !== n)
        throw new DisplacedGroupHandleError('App frame belongs to another incarnation')
    }
    params.assertAvailable()
    try {
      for (let attempt = 0; ; attempt++) {
        const mutationID = crypto.randomUUID()
        let receiveConflict: GroupStateConflictError | undefined
        let unchanged: Noop | undefined
        try {
          return await params.run(
            { groupID: owner.key.groupID, mutationID },
            async (reads) => {
              params.assertSourceBinding(binding)
              const scope = sourceCryptoScope(entryReadsAttempt(reads), () => {
                params.assertSourceBinding(binding)
                params.assertCurrent()
              })
              params.assertSafety()
              const { handle, source } = await params.isolated(reads, params.assertSafety)
              scope.protect(handle)
              const value = owner.value
              const lifetime = await reads.lifetime()
              const results: Array<OpenAppResult> = []
              const seen = new Map<string, { frame: PreOpenAppFrameRef; result: OpenAppResult }>()
              const cursors = new Map<string, string | null>()
              const puts: Array<PendingAppFrame> = []
              const poisons: Array<AppPoisonRecord> = []
              const handleEpoch = Number(handle.epoch)
              async function open({
                frame,
                ciphertext,
                expectedAAD,
              }: OpenAppInput): Promise<OpenAppResult> {
                const refuse = (
                  reason: 'invalid-ciphertext' | 'wrong-aad' | 'duplicate' | 'invalid-position',
                ): OpenAppResult => ({ kind: 'refused', frame, reason, keyConsumed: false })
                if (!isAppLogPosition(frame.position)) return refuse('invalid-position')
                if (!cursors.has(frame.topicID))
                  cursors.set(frame.topicID, await reads.appCursor(n, frame.topicID))
                const cursor = cursors.get(frame.topicID)
                if (cursor != null && compareLogPositions(cursor, frame.position) >= 0)
                  return refuse('duplicate')
                if ((await reads.appFrameDone(n, frame)) !== null) return refuse('duplicate')
                const earlier = seen.get(frame.id)
                if (earlier !== undefined)
                  return sameOccurrence(earlier.frame, frame) ? earlier.result : refuse('duplicate')
                const saved = await reads.appFrame(n, frame.id)
                const previous = saved.pending?.frame ?? saved.poison?.frame
                if (previous !== undefined) {
                  if (!sameOccurrence(previous, frame)) return refuse('duplicate')
                  return saved.pending !== null
                    ? { kind: 'opened', record: saved.pending, handleEpoch }
                    : { kind: 'refused', frame, reason: 'malformed-plaintext', keyConsumed: true }
                }
                const messageEpoch = readMessageEpoch(ciphertext)
                if (messageEpoch === undefined) return refuse('invalid-ciphertext')
                const epoch = Number(messageEpoch)
                if (epoch > handleEpoch)
                  return {
                    kind: 'held',
                    frame,
                    reason: 'future-epoch',
                    frameEpoch: epoch,
                    handleEpoch,
                  }
                if (epoch < handleEpoch && !handle.state.historicalReceiverData.has(messageEpoch))
                  return {
                    kind: 'refused',
                    frame,
                    reason: 'past-epoch',
                    keyConsumed: false,
                    frameEpoch: epoch,
                    handleEpoch,
                  }
                if (
                  expectedAAD !== undefined &&
                  !sameStoredValue(readMessageAAD(ciphertext), expectedAAD)
                )
                  return refuse('wrong-aad')
                const decoded: { value: ReturnType<typeof decodeAppEventPlaintext> } = {
                  value: null,
                }
                let opened: Awaited<ReturnType<GroupHandle['decryptStaged']>>
                try {
                  // Member-authenticated sender data only refuses generations that could never open.
                  const sender = await scope.call(() => handle.readSenderData(ciphertext))
                  scope.assertLive()
                  const ownLeaf = Number(handle.state.privatePath.leafIndex)
                  const receiver =
                    epoch === handleEpoch
                      ? handle.state
                      : handle.state.historicalReceiverData.get(messageEpoch)
                  const ownGeneration =
                    receiver?.secretTree.leafNodes[ownLeaf * 2]?.application.generation ?? 0
                  if (sender?.leaf === ownLeaf && sender.generation < ownGeneration)
                    return refuse('duplicate')
                  opened = await scope.call(() =>
                    handle.decryptStaged({
                      message: ciphertext,
                      opts: { expectedAAD },
                      persist: async (_state, opened) => {
                        decoded.value = decodeAppEventPlaintext(opened.payload)
                      },
                    }),
                  )
                  scope.assertLive()
                } catch {
                  scope.assertLive()
                  return refuse('invalid-ciphertext')
                }
                if (decoded.value === null) {
                  poisons.push({ frame, reason: 'malformed-plaintext', keyConsumed: true })
                  return {
                    kind: 'refused',
                    frame,
                    reason: 'malformed-plaintext',
                    keyConsumed: true,
                  }
                }
                const openedFrame = { ...frame, procedure: decoded.value.procedure }
                const record: PendingAppFrame = {
                  frame: openedFrame,
                  payload: Uint8Array.from(opened.payload),
                  senderDID: opened.senderDID,
                  epoch,
                  idempotencyKey: appFrameIdempotencyKey(openedFrame),
                }
                puts.push(record)
                return { kind: 'opened', record, handleEpoch }
              }
              budget?.begin()
              for (const input of frames) {
                if (budget !== undefined && !budget.take()) break
                if (input.frame.id !== frameID(input.frame.topicID, input.ciphertext)) {
                  results.push({
                    kind: 'refused',
                    frame: input.frame,
                    reason: 'invalid-ciphertext',
                    keyConsumed: false,
                  })
                  continue
                }
                const result = await open(input)
                if (!seen.has(input.frame.id))
                  seen.set(input.frame.id, { frame: input.frame, result })
                results.push(result)
              }
              if (puts.length === 0 && poisons.length === 0) {
                unchanged = new Noop({ results })
                throw unchanged
              }
              const { record, reservation, eligibility } = await params.recordFor(
                await relinquishSend(handle),
                value,
              )
              return {
                expected: lifetime,
                mutationID,
                value: {
                  source,
                  record,
                  reservation,
                  eligibility,
                  puts,
                  poisons,
                  results,
                },
              }
            },
            async (stores, prepared) => {
              params.assertCurrent()
              await params.assertWorkSafety(stores)
              const target = stores.incarnation(n)
              const state = await target.state.load()
              if (state?.version !== prepared.source.stateVersion) {
                receiveConflict = new GroupStateConflictError('Receive source moved')
                throw receiveConflict
              }
              // The owner gate spans prepare and work, including off-clock pending/poison writes.
              const cursors = new Map<string, string | null>()
              for (const { frame } of [...prepared.puts, ...prepared.poisons]) {
                if (!cursors.has(frame.topicID))
                  cursors.set(frame.topicID, await target.cursor.load(frame.topicID))
                const cursor = cursors.get(frame.topicID)
                if (cursor != null && compareLogPositions(cursor, frame.position) >= 0) {
                  receiveConflict = new GroupStateConflictError('Receive cursor moved')
                  throw receiveConflict
                }
              }
              await target.state.save(prepared.record)
              await target.pending.put(prepared.puts)
              await target.pending.poison(prepared.poisons)
              return prepared.results
            },
          )
        } catch (error) {
          if (unchanged !== undefined && error === unchanged) return unchanged.results
          if (
            budget !== undefined ||
            error !== receiveConflict ||
            attempt + 1 >= RECEIVE_SAVE_ATTEMPTS
          )
            throw error
        }
      }
    } catch (error) {
      await params.diagnoseFailure(error)
      if (error instanceof RetainedTrustUnavailableError)
        // biome-ignore lint/style/useErrorCause: Mutation boundaries expose the diagnosed safety reason.
        throw new GroupSafetyHeldError('recovery-unavailable')
      throw error
    } finally {
      params.publish()
    }
  }
  const result: {
    openBatch(inputs: Array<OpenAppInput>, binding: SourceBinding): Promise<Array<OpenAppResult>>
    pending: RegistryHandleAccess['pending']
    openReady: RegistryStreamingOpen
  } = {
    openBatch: (inputs: Array<OpenAppInput>, binding: SourceBinding) =>
      prepare(inputs, undefined, binding),
    openReady: async (inputs: Array<OpenAppInput>, budget: BatchBudget) => {
      const results = await prepare(inputs, budget)
      if (inputs.length > 0 && results.length === 0)
        throw new RangeError('App open budget exhausted')
      return { consumed: results.length, results }
    },
    pending: {
      async abandon(input) {
        const owned = copyStoredValue(input)
        params.assertAvailable()
        params.assertCurrent()
        params.assertSourceBinding(owner.sourceBinding)
        if (!sameKey((owned.exemption ?? owned.notice.exemption).key, owner.key))
          throw new DisplacedGroupHandleError('Exemption source key mismatch')
        const consumed = new Error('App drain decision already consumed')
        try {
          await capability.run(
            { groupID: owner.key.groupID, mutationID: crypto.randomUUID() },
            async (reads) => {
              params.assertCurrent()
              return { expected: await reads.lifetime(), value: owned }
            },
            async (stores, value) => {
              params.assertCurrent()
              params.assertSourceBinding(owner.sourceBinding)
              if (!(await stores.incarnation(n).pending.abandon(value))) throw consumed
            },
          )
        } catch (error) {
          if (error !== consumed) throw error
        }
      },
      async exemptions(key) {
        // Read-only decisions remain accessible while their source binding is live.
        params.assertCurrent()
        params.assertSourceBinding(owner.sourceBinding)
        if (!sameKey(key, owner.key))
          throw new DisplacedGroupHandleError('Exemption source key mismatch')
        return await capability.read(owner.key.groupID, async (reads) => {
          params.assertCurrent()
          params.assertSourceBinding(owner.sourceBinding)
          return await reads.appDrainExemptions(n)
        })
      },
      async listAppDrainNotices() {
        return await capability.read(
          owner.key.groupID,
          async (reads) => await reads.appDrainNotices(),
        )
      },
      async ackAppDrainNotice(id) {
        await capability.run(
          { groupID: owner.key.groupID, mutationID: crypto.randomUUID() },
          async (reads) => ({ expected: await reads.lifetime(), value: id }),
          async (stores, value) => {
            await stores.incarnation(n).pending.ackAppDrainNotice(value)
          },
        )
      },
      async list() {
        params.assertAvailable()
        try {
          return await capability.read(owner.key.groupID, async (reads) => {
            params.assertCurrent()
            return copyStoredValue(sortPendingAppFrames(await reads.pendingFrames(n)))
          })
        } catch (error) {
          await params.diagnoseFailure(error)
          throw error
        } finally {
          params.publish()
        }
      },
      async complete(id) {
        params.assertAvailable()
        try {
          await handlerCompletionForEntry({
            capability,
            binding: params.binding,
            key: owner.key,
          }).complete([id])
        } catch (error) {
          await params.diagnoseFailure(error)
          throw error
        } finally {
          params.publish()
        }
      },
    },
  }
  bindRegistryOpenedDelivery({
    activate: true,
    binding: params.binding,
    capability,
    key: owner.key,
    pending: result.pending,
  })
  return result
}
