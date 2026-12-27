import type { GatherOptions } from '@kumiai/broadcast'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubProofFactory, HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'

import type { AdoptionObligations, ControllerSigner } from './adoption-types.js'
import type { AnchorStore } from './anchor.js'
import type { PendingCommit } from './commit.js'
import type { GroupCrypto, GroupMLS, PendingAppFrames, PendingRecovery } from './crypto.js'
import { CommitBuildHooksError, PeerDisposedError } from './errors.js'
import type { GroupPeerMLSParams, GroupPeerParams } from './peer-types.js'
import type { GroupProtocolDefinition } from './protocol.js'
import type { RecoveryJournal } from './recovery-journal.js'
import type { RegistrationStore } from './registration.js'

type Callable = (...args: Array<unknown>) => unknown
export type HostBoundary = {
  wrap<TValue extends object>(value: TValue): TValue
  cleanup(callback: () => void | Promise<void>): Promise<void>
  close(): void
  drained(teardown: Promise<unknown>): Promise<void>
}

type MemberKind = 'host' | 'data' | 'port'
type HostMembers<TValue extends object> = {
  [TKey in keyof TValue]-?: NonNullable<TValue[TKey]> extends (...args: Array<never>) => unknown
    ? 'host'
    : 'data' | 'port'
}

export const pendingRecoveryHostMembers = {
  delegated: 'data',
  signRotation: 'host',
  onDiscarded: 'host',
  epoch: 'data',
  markBindingUnusable: 'host',
  confirmationKey: 'host',
  judgeVerdict: 'host',
  commit: 'data',
  onAccepted: 'host',
} as const satisfies HostMembers<PendingRecovery>

export const pendingCommitHostMembers = {
  replay: 'data',
  controllerChains: 'data',
  commit: 'data',
  bodies: 'data',
  tokens: 'data',
  kind: 'data',
  journal: 'data',
  hubWitness: 'data',
  signRotation: 'host',
  onDiscarded: 'host',
  onAccepted: 'host',
} as const satisfies HostMembers<PendingCommit>

export const cryptoHostMembers = {
  hubAnchor: 'host',
  hubEpochKey: 'host',
  signHubProof: 'host',
  signHubDelegation: 'host',
  epoch: 'host',
  exportSecret: 'host',
  wrap: 'host',
  unwrap: 'host',
  frameAAD: 'host',
  frameEpoch: 'host',
  sealEntries: 'host',
  openEntries: 'host',
  pending: 'port',
} as const satisfies HostMembers<GroupCrypto>

export const pendingFrameHostMembers = {
  list: 'host',
  complete: 'host',
} as const satisfies HostMembers<PendingAppFrames>

export const mlsHostMembers = {
  recoveryInstallState: 'host',
  hubAnchor: 'host',
  hubController: 'host',
  verifyRecoveryRequest: 'host',
  confirmationKey: 'host',
  sealRecoveryVerdict: 'host',
  openRecoveryVerdict: 'host',
  sendAdmission: 'host',
  readEpoch: 'host',
  prepareCommitBuild: 'host',
  commitBuildFramed: 'host',
  rosterEntries: 'host',
  readCommitHeader: 'host',
  processCommit: 'host',
  prepareRecovery: 'host',
  trustedResponders: 'host',
  createRecoveryRequest: 'host',
  discardRecoveryRequest: 'host',
  sealGroupInfo: 'host',
  applyRecovery: 'host',
  isLedgerComplete: 'host',
  sealLedger: 'host',
  openSealedLedger: 'host',
  bootstrapLedger: 'host',
  getLedger: 'host',
  exportRecoverySecret: 'host',
} as const satisfies HostMembers<GroupMLS>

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
  hub: 'transport',
  logSource: 'data',
  hubStoreID: 'data',
  registrationStore: 'port',
  adoptionObligations: 'port',
  controllerSigner: 'port',
  onSecurityNotice: 'callback',
  onError: 'callback',
  onActivated: 'callback',
  runtime: 'runtime',
  crypto: 'crypto',
  mls: 'mls',
  journal: 'port',
  recoveryJournal: 'port',
  anchorStore: 'port',
  appCursorStore: 'port',
  appOutbox: 'port',
  appOutboxLimit: 'data',
  onAppOutboxCleared: 'callback',
  adoptJournalled: 'callback',
  isLogClosed: 'callback',
  handlers: 'handlers',
  recovery: 'recovery',
  localDID: 'data',
  protocols: 'data',
  suppress: 'data',
  commitLogRetentionSeconds: 'data',
  appLogRetentionSeconds: 'data',
  commitDeadlineMs: 'data',
  onAppWindowPruned: 'callback',
  onStrand: 'callback',
  onRecovery: 'callback',
  onAppDeliveryStalled: 'callback',
  onAppDeliveryResumed: 'callback',
  onSubscribeFailed: 'callback',
  onReceiveEnded: 'callback',
} as const satisfies Record<keyof Params | keyof GroupPeerMLSParams, ParamKind>

export const anchorStoreHostMembers = {
  load: 'host',
  save: 'host',
} as const satisfies HostMembers<AnchorStore>

export const registrationStoreHostMembers = {
  get: 'host',
  put: 'host',
  clear: 'host',
} as const satisfies HostMembers<RegistrationStore>

export const adoptionObligationsHostMembers = {
  put: 'host',
  list: 'host',
  clear: 'host',
} as const satisfies HostMembers<AdoptionObligations>

export const controllerSignerHostMembers = {
  controllerKey: 'host',
  signController: 'host',
} as const satisfies HostMembers<ControllerSigner>

export const recoveryJournalHostMembers = {
  get: 'host',
  put: 'host',
  markPublished: 'host',
  markAbandoned: 'host',
  abandoned: 'host',
  forgetAbandonedBefore: 'host',
  clear: 'host',
  getIntent: 'host',
  putIntent: 'host',
  clearIntent: 'host',
} as const satisfies HostMembers<RecoveryJournal>

export const gatherHostMembers = {
  quorum: 'data',
  timeoutMs: 'data',
  signal: 'data',
  onReply: 'host',
} as const satisfies HostMembers<GatherOptions>

export function wrapGatherOptions(boundary: HostBoundary, options: GatherOptions): GatherOptions {
  return selectHostMembers({ boundary, value: options, members: gatherHostMembers })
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

  type InvokeParams = {
    callback: Callable
    receiver: unknown
    args: Array<unknown>
    cleanup?: boolean
  }

  const invoke = ({ callback, receiver, args, cleanup }: InvokeParams): unknown => {
    if (closed && !cleanup) throw new PeerDisposedError('Host boundary is closed')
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
        apply: (target, receiver, args) => invoke({ callback: target as Callable, receiver, args }),
      })
    } else {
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
                : invoke({ callback: descriptor.get as Callable, receiver: value, args: [] })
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
                : (...args) => invoke({ callback, receiver: value, args })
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
    cleanup: async (callback) => {
      await invoke({ callback, receiver: undefined, args: [], cleanup: true })
    },
    close: () => {
      closed = true
    },
    drained: async (teardown) => {
      if (!closed) throw new Error('Host boundary must be closed before draining')
      await teardown.catch(() => {})
      while (active !== 0)
        await new Promise<void>((resolve) => {
          idle.add(resolve)
        })
    },
  }
}

type SelectHostMembersParams<TValue extends object> = {
  boundary: HostBoundary
  value: TValue
  members: Record<keyof TValue, MemberKind>
}

function selectHostMembers<TValue extends object>({
  boundary,
  value,
  members,
}: SelectHostMembersParams<TValue>): TValue {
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

export function wrapPendingCommit(boundary: HostBoundary, value: PendingCommit): PendingCommit {
  return selectHostMembers({ boundary, value, members: pendingCommitHostMembers })
}

export function wrapPendingRecovery(
  boundary: HostBoundary,
  value: PendingRecovery,
): PendingRecovery {
  return selectHostMembers({ boundary, value, members: pendingRecoveryHostMembers })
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
      selected = selectHostMembers({ boundary, value: crypto, members: cryptoHostMembers })
      Object.defineProperty(selected, 'pending', {
        enumerable: true,
        value:
          crypto.pending == null
            ? undefined
            : selectHostMembers({
                boundary,
                value: crypto.pending,
                members: pendingFrameHostMembers,
              }),
      })
    } else if (key === 'anchorStore')
      selected = selectHostMembers({
        boundary,
        value: value as AnchorStore,
        members: anchorStoreHostMembers,
      })
    else if (key === 'registrationStore')
      selected = selectHostMembers({
        boundary,
        value: value as RegistrationStore,
        members: registrationStoreHostMembers,
      })
    else if (key === 'adoptionObligations')
      selected = selectHostMembers({
        boundary,
        value: value as AdoptionObligations,
        members: adoptionObligationsHostMembers,
      })
    else if (key === 'controllerSigner')
      selected = selectHostMembers({
        boundary,
        value: value as ControllerSigner,
        members: controllerSignerHostMembers,
      })
    else if (key === 'recoveryJournal')
      selected = selectHostMembers({
        boundary,
        value: value as RecoveryJournal,
        members: recoveryJournalHostMembers,
      })
    else if (kind === 'mls') {
      const mls = value as GroupMLS
      if (
        (typeof mls.prepareCommitBuild === 'function') !==
        (typeof mls.commitBuildFramed === 'function')
      ) {
        throw new CommitBuildHooksError()
      }
      selected = selectHostMembers({ boundary, value: mls, members: mlsHostMembers })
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

export const commitBuildHostMembers = { build: 'host' } as const satisfies HostMembers<{
  build: () => Promise<PendingCommit | null>
}>

export function wrapCommitBuild(
  boundary: HostBoundary,
  build: () => Promise<PendingCommit | null>,
): () => Promise<PendingCommit | null> {
  return selectHostMembers({ boundary, value: { build }, members: commitBuildHostMembers }).build
}

export const journalSerializationHostMembers = {
  serializeJournal: 'host',
} as const satisfies HostMembers<{
  serializeJournal: (derived: never) => Promise<Uint8Array> | Uint8Array
}>

export function wrapAnchoredHub(boundary: HostBoundary, hub: LogHub): LogHub {
  const wrapped = boundary.wrap(hub)
  const proofOptions = ({ proof }: { proof?: HubProofFactory }) => ({
    proof: proof == null ? undefined : boundary.wrap(proof),
  })
  const info = wrapped.info
  const unsubscribe = hub.unsubscribe?.bind(hub)
  const receive = (params: Parameters<LogHub['receive']>[0]): HubReceiveSubscription => {
    const subscription = wrapped.receive(params)
    const selected = boundary.wrap(subscription)
    return {
      ack: selected.ack == null ? undefined : (sequenceID) => selected.ack?.(sequenceID),
      return:
        subscription.return == null
          ? undefined
          : () => {
              void boundary.cleanup(() => subscription.return?.()).catch(() => {})
            },
      [Symbol.asyncIterator]() {
        const iterator = selected[Symbol.asyncIterator]()
        const tracked = boundary.wrap(iterator)
        const close = iterator.return?.bind(iterator)
        return {
          next: () => tracked.next(),
          return:
            close == null
              ? undefined
              : async () => {
                  let result: IteratorResult<StoredMessage> = { done: true, value: undefined }
                  await boundary.cleanup(async () => {
                    result = await close()
                  })
                  return result
                },
        }
      },
    }
  }
  return {
    get chain() {
      return hub.chain == null ? undefined : boundary.wrap(hub.chain)
    },
    get connectionGate() {
      const gate = hub.connectionGate
      if (gate == null) return undefined
      return {
        expectedStoreID: gate.expectedStoreID,
        ready: () => boundary.wrap(gate).ready(),
        drained: () => gate.drained(),
      }
    },
    events: hub.events,
    info: info == null ? undefined : () => info(),
    publish: (params) => wrapped.publish({ ...params, ...proofOptions(params) }),
    subscribe: (params) => wrapped.subscribe({ ...params, ...proofOptions(params) }),
    unsubscribe:
      unsubscribe == null ? undefined : (params) => boundary.cleanup(() => unsubscribe(params)),
    fetchTopic: (params) => wrapped.fetchTopic({ ...params, ...proofOptions(params) }),
    receive,
  }
}
