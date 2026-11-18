import type { GatherOptions } from '@kumiai/broadcast'
import { defer } from '@sozai/async'

import type { AnchorStore } from './anchor.js'
import type { AppPublicationPort } from './app-publication.js'
import { checkpointServiceHostMembers, copyCheckpointValue } from './checkpoint.js'
import type { CheckpointPort, CheckpointService } from './checkpoint-types.js'
import type { ControlValidation, ControlValidationPort } from './control/search.js'
import type { GroupCrypto, GroupMLS, PendingAppFrames, PendingRecovery } from './crypto.js'
import { PeerDisposedError } from './errors.js'
import type { GroupTransaction, HandlerCompletion } from './handler-completion.js'
import type { GroupPeerMLSParams, GroupPeerParams } from './peer-types.js'
import type { GroupProtocolDefinition } from './protocol.js'
import type { CapturedPendingRecovery, CapturedRecoveryPort } from './recovery-types.js'

type Callable = (...args: Array<unknown>) => unknown
export type HostBoundary = {
  wrap<TValue extends object>(value: TValue): TValue
  close(): void
  drained(teardown: Promise<unknown>): Promise<void>
}

type MemberKind = 'host' | 'data' | 'port' | 'core'
type HostDataArguments<TArgs extends Array<unknown>> = { [TKey in keyof TArgs]-?: 'data' }
export const recoveryRequestHostParameters = ['data'] as const satisfies HostDataArguments<
  Parameters<GroupMLS['createRecoveryRequest']>
>
type HostMembers<TValue extends object, TCore extends keyof TValue = never> = {
  [TKey in keyof TValue]-?: TKey extends TCore
    ? 'data'
    : NonNullable<TValue[TKey]> extends (...args: Array<never>) => unknown
      ? 'host' | 'core'
      : 'data' | 'port'
}

export const appPublicationHostMembers = {
  assertRoot: 'host',
  prepare: 'host',
  snapshot: 'host',
} as const satisfies HostMembers<AppPublicationPort>

export const checkpointHostMembers = {
  signInstalled: 'host',
  compare: 'host',
  exportCheckpoints: 'host',
  checkpointFact: 'host',
  checkpointCoverage: 'host',
} as const satisfies HostMembers<CheckpointPort>

// New recovery methods must be classified alongside the existing acceptance callback.
export const pendingRecoveryHostMembers = {
  candidateIdentity: 'data',
  epoch: 'data',
  serialize: 'host',
  markBindingUnusable: 'host',
  confirmationKey: 'host',
  judgeVerdict: 'host',
  commit: 'data',
  onAccepted: 'host',
} as const satisfies HostMembers<PendingRecovery>

export const capturedPendingRecoveryHostMembers = {
  ...pendingRecoveryHostMembers,
  source: 'data',
  target: 'data',
} as const satisfies HostMembers<CapturedPendingRecovery>

export const capturedRecoveryHostMembers = {
  inspectCapture: 'host',
  checkRosterAbsence: 'host',
  sealRosterAbsence: 'host',
  applyRecovery: 'host',
  restoreRecovery: 'host',
  reconcileCapture: 'host',
  authoriseForkRecovery: 'host',
  sealGroupInfo: 'host',
} as const satisfies HostMembers<CapturedRecoveryPort>

export const cryptoHostMembers = {
  keyRetention: 'data',
  durableClock: 'data',
  epoch: 'host',
  exportSecret: 'host',
  wrap: 'host',
  unwrap: 'host',
  unwrapBatch: 'host',
  frameAAD: 'host',
  frameEpoch: 'host',
  sealEntries: 'host',
  openEntries: 'host',
  pending: 'port',
} as const satisfies HostMembers<GroupCrypto>

export const handlerCompletionHostMembers = {
  key: 'data',
  complete: 'host',
  transact: 'host',
} as const satisfies HostMembers<HandlerCompletion<GroupTransaction>>

export const pendingFrameHostMembers = {
  abandon: 'host',
  exemptions: 'host',
  listAppDrainNotices: 'host',
  ackAppDrainNotice: 'host',
  list: 'host',
  complete: 'host',
} as const satisfies HostMembers<PendingAppFrames>

export const mlsHostMembers = {
  ownCommitDigest: 'data',
  validateRecoveryCommit: 'host',
  onSafetyChanged: 'core',
  onSafetyHold: 'core', // Synchronous memory latch, outside host drain accounting.
  verifyRecoveryRequest: 'host',
  signRecoveryConfirmation: 'host',
  verifyRecoveryConfirmation: 'host',
  confirmationKey: 'host',
  sealRecoveryVerdict: 'host',
  openRecoveryVerdict: 'host',
  sendAdmission: 'host',
  readEpoch: 'host',
  readRecoverySource: 'host',
  rosterEntries: 'host',
  readCommitHeader: 'host',
  processCommit: 'host',
  quiesceSource: 'host',
  prepareRecovery: 'host',
  createRecoveryRequest: 'host',
  sealGroupInfo: 'host',
  applyRecovery: 'host',
  restoreRecovery: 'host',
  isLedgerComplete: 'host',
  sealLedger: 'host',
  openSealedLedger: 'host',
  bootstrapLedger: 'host',
  getLedger: 'host',
  getRecoveryLedger: 'host',
  exportRecoverySecret: 'host',
  capturedRecovery: 'port',
} as const satisfies HostMembers<Omit<GroupMLS, 'releaseRecoveryRequest'>, 'ownCommitDigest'>

type Params = GroupPeerParams<Record<string, GroupProtocolDefinition>>
type ParamKind =
  | 'crypto'
  | 'mls'
  | 'port'
  | 'callback'
  | 'handlers'
  | 'recovery'
  | 'data'
  | 'transport'
  | 'runtime'
export const peerHostFields = {
  retainedIngress: 'data',
  durableVersion: 'data',
  hub: 'transport',
  sourceWire: 'data',
  onSourceRevoked: 'callback',
  runtime: 'runtime',
  crypto: 'crypto',
  mls: 'mls',
  control: 'port',
  checkpoints: 'port',
  prepareBuild: 'callback',
  validation: 'port',
  readEvidence: 'callback',
  adopt: 'callback',
  deliverWelcome: 'callback',
  recoveryTarget: 'data',
  manualRecovery: 'data',
  recoveryOnly: 'data',
  suspendControl: 'data',
  onConfirmedRecovery: 'callback',
  settleAcceptedRecovery: 'callback',
  reconcileConfirmedRecovery: 'data',
  reconcileAcceptedRecovery: 'callback',
  continuation: 'data',
  completion: 'port',
  recoveryCompletion: 'callback',
  operationTimeoutMs: 'data',
  anchorStore: 'port',
  appCursorStore: 'port',
  appOutbox: 'port',
  appPublication: 'port',
  appOutboxLimit: 'data',
  onAppOutboxCleared: 'callback',
  handlers: 'handlers',
  openedDeliveryContext: 'data',
  recovery: 'recovery',
  localDID: 'data',
  protocols: 'data',
  suppress: 'data',
  commitLogRetentionSeconds: 'data',
  appLogRetentionSeconds: 'data',
  onAppDrainAbandoned: 'callback',
  onAppWindowPruned: 'callback',
  onStrand: 'callback',
  onSafetyEvent: 'callback',
  onRecovery: 'callback',
  onNotMember: 'callback',
  onOutcome: 'callback',
  onInternalOutcome: 'callback',
  internalOperations: 'port',
  onControlPublishError: 'callback',
  onAppDeliveryStalled: 'callback',
  onAppDeliveryResumed: 'callback',
  onSubscribeFailed: 'callback',
  onReceiveEnded: 'callback',
} as const satisfies Record<keyof Params | keyof GroupPeerMLSParams, ParamKind>

export type DurableWriterKind = 'writer' | 'none'
export const peerDurableWriters = {
  retainedIngress: 'none', // Shared ingress inventory.
  durableVersion: 'none', // Clock identity only.
  hub: 'none', // Transport only.
  sourceWire: 'none', // Source authority only.
  onSourceRevoked: 'none', // Host notification.
  runtime: 'none', // Runtime primitives.
  crypto: 'writer',
  mls: 'writer',
  control: 'writer',
  checkpoints: 'writer',
  prepareBuild: 'writer',
  validation: 'none', // Read-only validation.
  readEvidence: 'none', // Read-only evidence.
  adopt: 'writer',
  deliverWelcome: 'none', // Host-owned delivery effect.
  recoveryTarget: 'none', // Routing data.
  manualRecovery: 'none', // Authority data.
  recoveryOnly: 'none', // Mode data.
  suspendControl: 'none', // Source control policy only.
  onConfirmedRecovery: 'none', // Host notification.
  settleAcceptedRecovery: 'writer',
  reconcileConfirmedRecovery: 'none', // Recovery identity data.
  reconcileAcceptedRecovery: 'writer',
  continuation: 'none', // Continuation data.
  completion: 'writer',
  recoveryCompletion: 'writer',
  operationTimeoutMs: 'none', // Timing data.
  anchorStore: 'writer',
  appCursorStore: 'writer',
  appOutbox: 'writer',
  appPublication: 'writer',
  appOutboxLimit: 'none', // Capacity data.
  onAppOutboxCleared: 'none', // Host notification.
  handlers: 'none', // Host-owned handler effects.
  openedDeliveryContext: 'none', // In-memory delivery coordination.
  recovery: 'none', // Recovery policy data.
  localDID: 'none', // Identity data.
  protocols: 'none', // Protocol definitions.
  suppress: 'none', // In-memory publication policy.
  commitLogRetentionSeconds: 'none', // Retention data.
  appLogRetentionSeconds: 'none', // Retention data.
  onAppDrainAbandoned: 'none', // Host notification.
  onAppWindowPruned: 'none', // Host notification.
  onStrand: 'none', // Host notification.
  onSafetyEvent: 'none', // Host notification.
  onRecovery: 'none', // Host notification.
  onNotMember: 'none', // Host notification.
  onOutcome: 'none', // Host notification.
  onInternalOutcome: 'none', // Host notification.
  internalOperations: 'writer',
  onControlPublishError: 'none', // Host notification.
  onAppDeliveryStalled: 'none', // Host notification.
  onAppDeliveryResumed: 'none', // Host notification.
  onSubscribeFailed: 'none', // Host notification.
  onReceiveEnded: 'none', // Host notification.
} as const satisfies Record<keyof Params | keyof GroupPeerMLSParams, DurableWriterKind>

export const anchorStoreHostMembers = {
  load: 'host',
  save: 'host',
} as const satisfies HostMembers<AnchorStore>

export const validationHostMembers = {
  source: 'data',
  readCommitHeader: 'host',
  validateFrame: 'host',
  verifyOwn: 'host',
} as const satisfies HostMembers<ControlValidation>

export const validationPortHostMembers = {
  restoreValidation: 'host',
} as const satisfies HostMembers<ControlValidationPort>

export const gatherHostMembers = {
  quorum: 'data',
  timeoutMs: 'data',
  signal: 'data',
  onReply: 'host',
} as const satisfies HostMembers<GatherOptions>

export function wrapGatherOptions(boundary: HostBoundary, options: GatherOptions): GatherOptions {
  return selectHostMembers(boundary, options, gatherHostMembers)
}

export function createHostBoundary(): HostBoundary {
  let closed = false
  let active = 0
  const idle = new Set<() => void>()
  const views = new WeakMap<object, object>()
  const receivers = new WeakMap<object, Map<Callable, Callable>>()

  const finish = (): void => {
    active--
    if (active === 0) {
      for (const resolve of idle) resolve()
      idle.clear()
    }
  }

  const invoke = (callback: Callable, receiver: unknown, args: Array<unknown>): unknown => {
    if (closed) throw new PeerDisposedError('Host boundary is closed')
    active++
    try {
      const result = Reflect.apply(callback, receiver, args)
      const then = result == null ? undefined : (result as { then?: unknown }).then
      if (typeof then === 'function') {
        const settled = new Promise<unknown>((resolve, reject) => {
          Reflect.apply(then, result, [resolve, reject])
        })
        void settled.then(finish, finish)
        return settled
      }
      finish()
      return result
    } catch (error) {
      finish()
      throw error
    }
  }

  function wrap<TValue extends object>(value: TValue): TValue {
    const cached = views.get(value)
    if (cached != null) return cached as TValue
    let view: object
    if (typeof value === 'function') {
      view = new Proxy(value, {
        apply: (target, receiver, args) => invoke(target as Callable, receiver, args),
      })
    } else {
      // A separate target avoids frozen-property proxy invariants on host ports.
      view = new Proxy(
        {},
        {
          get(_target, key) {
            let owner: object | null = value
            let descriptor: PropertyDescriptor | undefined
            while (owner != null && descriptor == null) {
              descriptor = Reflect.getOwnPropertyDescriptor(owner, key)
              owner = Reflect.getPrototypeOf(owner)
            }
            const member =
              descriptor?.get == null
                ? Reflect.get(value, key, value)
                : invoke(descriptor.get as Callable, value, [])
            if (typeof member !== 'function') return member
            let methods = receivers.get(value)
            if (methods == null) {
              methods = new Map()
              receivers.set(value, methods)
            }
            const callback = member as Callable
            const cachedMethod = methods.get(callback)
            if (cachedMethod != null) return cachedMethod
            const method: Callable =
              views.get(callback) === callback
                ? (...args) => Reflect.apply(callback, value, args)
                : (...args) => invoke(callback, value, args)
            methods.set(callback, method)
            views.set(method, method)
            return method
          },
          ownKeys: () => Reflect.ownKeys(value),
          getOwnPropertyDescriptor: (_target, key) => {
            const descriptor = Reflect.getOwnPropertyDescriptor(value, key)
            return descriptor == null
              ? undefined
              : { configurable: true, enumerable: descriptor.enumerable }
          },
          getPrototypeOf: () => Reflect.getPrototypeOf(value),
        },
      )
    }
    views.set(value, view)
    views.set(view, view)
    return view as TValue
  }

  return {
    wrap,
    close: () => {
      closed = true
    },
    drained: async (teardown) => {
      if (!closed) throw new Error('Host boundary must be closed before draining')
      await teardown.catch(() => {})
      if (active !== 0) {
        const { promise, resolve, reject } = defer<void>()
        try {
          idle.add(resolve)
        } catch (error) {
          reject(error)
        }
        await promise
      }
    },
  }
}

function selectHostMembers<TValue extends object>(
  boundary: HostBoundary,
  value: TValue,
  members: Record<keyof TValue, MemberKind>,
): TValue {
  const wrapped = boundary.wrap(value)
  const view = {}
  for (const [key, kind] of Object.entries(members)) {
    Object.defineProperty(view, key, {
      enumerable: true,
      configurable: true,
      get: () => Reflect.get(kind === 'host' ? wrapped : value, key),
    })
  }
  return view as TValue
}

export function wrapPendingRecovery(
  boundary: HostBoundary,
  value: PendingRecovery,
): PendingRecovery {
  return selectHostMembers(boundary, value, pendingRecoveryHostMembers)
}

export function wrapPeerHost<TParams extends object>(
  boundary: HostBoundary,
  params: TParams,
): TParams {
  const wrapped = boundary.wrap(params)
  const view = {} as TParams
  for (const [key, kind] of Object.entries(peerHostFields)) {
    if (kind === 'data' || kind === 'transport' || kind === 'runtime' || kind === 'callback') {
      Object.defineProperty(view, key, {
        enumerable: true,
        get: () => Reflect.get(kind === 'callback' ? wrapped : params, key),
      })
      continue
    }
    const value: unknown = Reflect.get(wrapped, key)
    if (value == null) continue
    let selected: unknown
    if (kind === 'crypto') {
      const crypto = value as GroupCrypto
      selected = selectHostMembers(boundary, crypto, cryptoHostMembers)
      Object.defineProperty(selected, 'pending', {
        enumerable: true,
        value:
          crypto.pending == null
            ? undefined
            : selectHostMembers(boundary, crypto.pending, pendingFrameHostMembers),
      })
    } else if (key === 'completion') {
      selected = selectHostMembers(
        boundary,
        value as HandlerCompletion<GroupTransaction>,
        handlerCompletionHostMembers,
      )
    } else if (key === 'validation') {
      const port = selectHostMembers(
        boundary,
        value as ControlValidationPort,
        validationPortHostMembers,
      )
      selected = {
        restoreValidation: async (
          ...args: Parameters<ControlValidationPort['restoreValidation']>
        ) => {
          const validation = await port.restoreValidation(...args)
          return validation === null
            ? null
            : selectHostMembers(boundary, validation, validationHostMembers)
        },
      }
    } else if (key === 'checkpoints') {
      const service = selectHostMembers(
        boundary,
        value as CheckpointService,
        checkpointServiceHostMembers,
      )
      selected = Object.fromEntries(
        Object.keys(checkpointServiceHostMembers).map((method) => [
          method,
          (...args: Array<unknown>) => {
            const result = Reflect.apply(
              Reflect.get(service, method),
              service,
              copyCheckpointValue(args),
            ) as Promise<unknown>
            return result.then(copyCheckpointValue)
          },
        ]),
      )
    } else if (key === 'appPublication') {
      selected = selectHostMembers(boundary, value as AppPublicationPort, appPublicationHostMembers)
    } else if (key === 'anchorStore')
      selected = selectHostMembers(boundary, value as AnchorStore, anchorStoreHostMembers)
    else if (kind === 'mls') {
      const mls = value as GroupMLS
      selected = selectHostMembers<Omit<GroupMLS, 'releaseRecoveryRequest'>>(
        boundary,
        mls,
        mlsHostMembers,
      )
      for (const name of ['onSafetyHold', 'onSafetyChanged'] as const) {
        const subscribe = mls[name]
        if (subscribe === undefined) continue
        Object.defineProperty(selected, name, {
          enumerable: true,
          value: (sink: (reason: unknown) => void) => {
            let active = true
            const unsubscribe = subscribe.call(mls, (reason) => {
              if (!active || (reason === null && name === 'onSafetyHold')) return
              if (
                reason !== null &&
                reason !== 'fork-halted' &&
                reason !== 'spent-set-corrupt' &&
                reason !== 'recovery-unavailable'
              )
                return
              try {
                sink(reason)
              } catch {
                // Core listeners cannot throw back into the host's proven state transition.
              }
            })
            return () => {
              if (!active) return
              active = false
              unsubscribe()
            }
          },
        })
      }
      if (mls.capturedRecovery !== undefined) {
        const captured = selectHostMembers(
          boundary,
          mls.capturedRecovery,
          capturedRecoveryHostMembers,
        )
        Object.defineProperty(selected, 'capturedRecovery', {
          enumerable: true,
          value: {
            ...captured,
            inspectCapture: boundary.wrap({
              async inspectCapture(reply: Parameters<CapturedRecoveryPort['inspectCapture']>[0]) {
                const facts = await captured.inspectCapture({
                  ...reply,
                  sealed: Uint8Array.from(reply.sealed),
                  requestKey: Uint8Array.from(reply.requestKey),
                })
                return facts === null
                  ? null
                  : {
                      groupID: facts.groupID,
                      epoch: facts.epoch,
                      authenticator: Uint8Array.from(facts.authenticator),
                    }
              },
            }).inspectCapture,
            async applyRecovery(...args: Parameters<CapturedRecoveryPort['applyRecovery']>) {
              const pending = await captured.applyRecovery(...args)
              return pending === null || 'renewalRequired' in pending
                ? pending
                : selectHostMembers(boundary, pending, capturedPendingRecoveryHostMembers)
            },
            async restoreRecovery(...args: Parameters<CapturedRecoveryPort['restoreRecovery']>) {
              return selectHostMembers(
                boundary,
                await captured.restoreRecovery(...args),
                capturedPendingRecoveryHostMembers,
              )
            },
          },
        })
      }
    } else if (kind === 'handlers') {
      selected = Object.fromEntries(
        Object.entries(value as Record<string, object>).map(([name, handlers]) => [
          name,
          boundary.wrap(handlers),
        ]),
      )
    } else selected = boundary.wrap(value as object)
    Reflect.set(view, key, selected)
  }
  return view
}

// Invoked inside the wrapped build; the whole serializer promise belongs to that host call.
// Its bytes must let host adoption restore the candidate including its ledger.
export const journalSerializationHostMembers = {
  serializeJournal: 'host',
} as const satisfies HostMembers<{
  serializeJournal: (derived: never) => Promise<Uint8Array> | Uint8Array
}>
