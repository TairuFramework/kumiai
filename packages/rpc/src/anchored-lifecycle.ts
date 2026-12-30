import { normalizeDID } from '@kokuin/token'
import { type ChainNodeStatus, getHubErrorReason } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { getBackoffDelay, raceSignal } from '@sozai/async'
import { getReporter } from '@sozai/log'
import type { Scheduler } from '@sozai/runtime'

import {
  AdoptionProtocolError,
  ControllerMismatchError,
  RollbackSuspectedError,
} from './adoption-errors.js'
import type {
  AdoptionCoordinator,
  AdoptionResult,
  AdoptionTrigger,
  OnSecurityNotice,
  SecurityNotice,
} from './adoption-types.js'
import { requestedNodes, validateInfo } from './adoption-validation.js'
import type { AnchorSlotQueue } from './anchor-slot.js'
import { HubActivationError, PeerDisposedError } from './errors.js'
import { createHostBoundary } from './host-boundary.js'
import { notifyHost } from './host-notice.js'
import type { HubGroupIdentity, RegistrationCoordinator } from './hub-activation.js'
import type { HubProofManager } from './hub-proof.js'
import type { InstalledNodeWatcher } from './node-status.js'

export type LifecycleErrorSink = (params: {
  error: unknown
  trigger: AdoptionTrigger
}) => void | Promise<void>
const report = getReporter(['kumiai', 'rpc', 'lifecycle'], '@kumiai/rpc')

export function createLifecycleErrorSink(onError?: LifecycleErrorSink): LifecycleErrorSink {
  const reported = new WeakSet<object>()
  return (failure) => {
    const { error, trigger } = failure
    if (error != null && typeof error === 'object') {
      if (reported.has(error)) return
      reported.add(error)
    }
    if (onError != null) return onError(failure)
    report(`Anchored lifecycle ${trigger} failed`, error)
  }
}
export type AnchoredLifecycle = {
  checkInLane(params: { trigger: AdoptionTrigger }): Promise<void>
  check(params: { trigger: AdoptionTrigger }): Promise<void>
  checkInBackground(params: { trigger: AdoptionTrigger }): Promise<void>
  reportFailure(error: unknown): boolean
  proofRefused(error: unknown): void
  catchUp(status: ChainNodeStatus): void
  reconcileAdoptions(): Promise<AdoptionResult>
  isPublishing(): boolean
  assertPublishing(): void
  waitForPublishing(): Promise<void> | undefined
  whileConnected(work: Promise<void> | undefined): Promise<void>
  disconnect(): void
  dispose(): void
  drained(): Promise<void>
}
export type AnchoredLifecycleParams = {
  identity: HubGroupIdentity
  hub: LogHub
  registration: RegistrationCoordinator
  proofs: HubProofManager
  slots: AnchorSlotQueue
  coordinator: () => AdoptionCoordinator
  watcher: () => InstalledNodeWatcher
  runInLane: <TResult>(work: () => Promise<TResult>) => Promise<TResult>
  settleStart: () => Promise<void>
  replayJournal: () => Promise<void>
  prepare: () => Promise<void>
  activate: () => Promise<void>
  onActivated?: () => void
  onProved?: (params: { epoch: number }) => void
  onRetryOwned?: (owned: boolean) => void
  onError?: LifecycleErrorSink
  onSecurityNotice?: OnSecurityNotice
  scheduler: Scheduler
  signal: AbortSignal
}
export function createAnchoredLifecycle(params: AnchoredLifecycleParams): AnchoredLifecycle {
  const identity = structuredClone(params.identity)
  const callbacks = createHostBoundary()
  const onError = callbacks.wrap(createLifecycleErrorSink(params.onError))
  const onProved = params.onProved == null ? undefined : callbacks.wrap(params.onProved)
  const onNotice =
    params.onSecurityNotice == null ? undefined : callbacks.wrap(params.onSecurityNotice)
  const work = new Set<Promise<unknown>>()
  let publicationWait = new AbortController()
  let generation = 0
  let disposed = false
  let connected = true
  let publishing = false
  let securityBlocked = false
  let failure: { error: unknown; trigger: AdoptionTrigger; generation: number } | undefined
  let refusal: { error: unknown } | undefined
  let repairing = false
  let passInFlight: { generation: number; promise: Promise<void> } | undefined
  let checking = false
  let classified = false
  let classificationRevision = 0
  let watcher: InstalledNodeWatcher | undefined
  let watchedNode: string | undefined
  let catchingUp: number | undefined
  let coordinator: AdoptionCoordinator | undefined
  let retirement = Promise.resolve()
  let pending:
    | {
        generation: number
        trigger: AdoptionTrigger
        promise: Promise<void>
        followUp?: Promise<void>
      }
    | undefined
  let hostRequest: { generation: number; promise: Promise<AdoptionResult> } | undefined
  let attempt = 0
  const activationRetry = params.scheduler.alarm(
    () => {
      if (disposed || !connected) return
      attempt = Math.min(attempt + 1, 10)
      void background('timer')
    },
    { name: 'anchored-activation-retry', keepAlive: true },
  )
  let authorised:
    | { chain: NonNullable<LogHub['chain']>; audience: string; nodeID: string; epoch: number }
    | undefined
  const emitted = new Set<string>()
  const track = <TResult>(promise: Promise<TResult>): Promise<TResult> => {
    work.add(promise)
    void promise.then(
      () => work.delete(promise),
      () => work.delete(promise),
    )
    return promise
  }
  const clearTimer = () => {
    activationRetry.clear()
    params.onRetryOwned?.(!connected)
  }
  const retireWatcher = () => {
    const previous = watcher
    watcher = undefined
    previous?.dispose()
    retirement = Promise.allSettled([retirement, previous?.drained()]).then(() => {})
  }
  const retire = () => {
    retireWatcher()
    const previous = coordinator
    coordinator = undefined
    previous?.dispose()
    retirement = Promise.allSettled([retirement, previous?.drained()]).then(() => {})
  }
  const close = () => {
    publishing = false
    authorised = undefined
    params.proofs.disarm()
    retire()
  }
  const invalidate = () => {
    publicationWait.abort()
    publicationWait = new AbortController()
    generation++
    clearTimer()
    close()
  }
  const security = (error: unknown) =>
    error instanceof AdoptionProtocolError ||
    error instanceof ControllerMismatchError ||
    error instanceof RollbackSuspectedError ||
    getHubErrorReason(error) === 'EPOCH_KEY_MISMATCH' ||
    (error instanceof HubActivationError &&
      !error.isTemporary &&
      ['configuration', 'genesis', 'proof'].includes(error.phase))
  const notify = (notice: SecurityNotice) => {
    const key = JSON.stringify(notice)
    if (emitted.has(key) || disposed || !connected) return
    emitted.add(key)
    notifyHost(onNotice, notice)
  }
  const schedule = () => {
    if (activationRetry.isSet || disposed || !connected || (securityBlocked && !repairing)) return
    const delay =
      attempt < 4
        ? getBackoffDelay({ initialMs: 2000, maxMs: 16000 }, attempt + 1)
        : getBackoffDelay({ initialMs: 60000, maxMs: 3600000 }, attempt - 3)
    activationRetry.set(delay)
    params.onRetryOwned?.(true)
  }
  const block = (error: unknown, audience: string) => {
    securityBlocked = true
    repairing = false
    clearTimer()
    if (error instanceof RollbackSuspectedError)
      notify({
        groupID: identity.commitTopicID,
        chainID: identity.chainID,
        audience,
        kind: 'rollbackSuspected',
        nodeID: error.nodeID,
        epoch: error.epoch,
      })
  }
  const assertProofKept = () => {
    if (refusal != null) throw refusal.error
  }
  const assertCurrent = ({
    version,
    chain,
    audience,
  }: {
    version: number
    chain: LogHub['chain']
    audience: string
  }) => {
    if (disposed || params.signal.aborted)
      throw new PeerDisposedError('Anchored lifecycle is disposed')
    if (chain == null || !audience)
      throw new HubActivationError({
        phase: 'configuration',
        cause: 'Missing authenticated chain capability',
      })
    if (
      !connected ||
      version !== generation ||
      params.hub.chain !== chain ||
      normalizeDID(chain.audience) !== audience
    )
      throw new HubActivationError({
        phase: 'proof',
        cause: 'Lifecycle connection changed',
        interrupted: true,
      })
  }
  const pass = async ({ trigger }: { trigger: AdoptionTrigger }, activate: boolean) => {
    if (disposed || params.signal.aborted)
      throw new PeerDisposedError('Anchored lifecycle is disposed')
    const version = generation
    const chain = params.hub.chain
    const audience = chain == null ? '' : normalizeDID(chain.audience)
    const fresh = () => assertCurrent({ version, chain, audience })
    const lifecycle = trigger !== 'timer' && trigger !== 'hostRequest'
    if (securityBlocked && !lifecycle && !repairing) return
    if (lifecycle) repairing = true
    publishing = false
    authorised = undefined
    params.proofs.disarm()
    retireWatcher()
    classified = false
    try {
      await params.settleStart()
      await retirement
      fresh()
      const prior = await params.slots.load()
      fresh()
      await params.hub.connectionGate?.ready()
      fresh()
      if (chain == null || !audience)
        throw new HubActivationError({
          phase: 'configuration',
          cause: 'Missing authenticated chain capability',
        })
      const savedHere =
        prior?.proved?.chainID === identity.chainID && prior.proved.audience === audience
      if (savedHere) {
        await params.proofs.checkSaved()
        fresh()
      }
      const { rootNodeID } = await params.registration.verify()
      fresh()
      if (!savedHere) {
        await params.proofs.checkSaved()
        fresh()
      }
      let rounds = 0
      let reconciled: AdoptionResult | undefined
      while (true) {
        try {
          await params.proofs.proveInstalled()
          fresh()
          refusal = undefined
          break
        } catch (error) {
          fresh()
          if (getHubErrorReason(error) === 'NODE_UNKNOWN') {
            await params.proofs.rendezvousProof()
            fresh()
            await params.replayJournal()
            fresh()
            throw error
          }
          if (getHubErrorReason(error) === 'STALE_EPOCH' && rounds < 3) rounds++
          else throw error
          coordinator ??= params.coordinator()
          reconciled = await coordinator.checkInLane({ trigger })
          fresh()
        }
      }
      coordinator ??= params.coordinator()
      const result = reconciled ?? (await coordinator.checkInLane({ trigger }))
      fresh()
      const position = await params.proofs.position()
      fresh()
      const saved = (await params.slots.load())?.proved
      fresh()
      if (
        saved == null ||
        saved.nodeID !== position.nodeID ||
        saved.epoch !== position.epoch ||
        position.chainID !== identity.chainID ||
        position.audience !== audience ||
        saved.chainID !== identity.chainID ||
        saved.audience !== audience
      )
        throw new HubActivationError({ phase: 'proof', cause: 'Installed proof is not durable' })
      const currentWatcher = params.watcher()
      watcher = currentWatcher
      watchedNode = position.nodeID
      currentWatcher.replace({ ...position, root: position.nodeID === rootNodeID })
      const status = await currentWatcher.check()
      fresh()
      classified = true
      const revision = classificationRevision
      if (status.nodeID !== position.nodeID)
        throw new AdoptionProtocolError({ message: 'Installed classification differs from proof' })
      if (status.state === null) throw new RollbackSuspectedError(position)
      if (status.state === 'dead') {
        clearTimer()
        securityBlocked = true
        repairing = false
        notify({
          groupID: identity.commitTopicID,
          chainID: identity.chainID,
          audience,
          kind: 'superseded',
          nodeID: position.nodeID,
        })
        close()
        return
      }
      if (result.state === 'stranded' || result.state === 'disposed') {
        clearTimer()
        repairing = false
        publishing = false
        authorised = undefined
        params.proofs.disarm()
        retireWatcher()
        return
      }
      if (result.state !== 'ready' || status.state !== 'live') {
        schedule()
        return
      }
      if (securityBlocked && !lifecycle && !repairing) return
      await params.prepare()
      fresh()
      if (revision !== classificationRevision) return
      if (activate) {
        await params.activate()
        fresh()
      }
      const finalPosition = await params.proofs.position()
      fresh()
      if (
        finalPosition.nodeID !== position.nodeID ||
        finalPosition.epoch !== position.epoch ||
        finalPosition.chainID !== position.chainID ||
        finalPosition.audience !== position.audience
      )
        throw new HubActivationError({
          phase: 'proof',
          cause: 'Installed position changed during activation',
        })
      if (coordinator.state() !== 'ready')
        throw new HubActivationError({
          phase: 'proof',
          cause: 'Adoption changed during activation',
        })
      if (revision !== classificationRevision) return
      assertProofKept()
      securityBlocked = false
      failure = undefined
      repairing = false
      attempt = 0
      clearTimer()
      emitted.clear()
      authorised = { chain, audience, nodeID: position.nodeID, epoch: position.epoch }
      publishing = true
      if (activate) params.onActivated?.()
      if (publishing) notifyHost(onProved, { epoch: position.epoch })
    } catch (error) {
      if (version !== generation || disposed || !connected) throw error
      close()
      failure = { error, trigger, generation: version }
      if (security(error)) block(error, audience)
      else schedule()
      throw error
    }
  }
  const inLane = async (request: { trigger: AdoptionTrigger }, activate: boolean) => {
    if (checking) return
    checking = true
    const current = { generation, promise: pass(request, activate) }
    passInFlight = current
    try {
      await current.promise
    } finally {
      if (passInFlight === current) passInFlight = undefined
      checking = false
      classified = false
    }
  }
  function check(request: { trigger: AdoptionTrigger }): Promise<void> {
    if (pending?.generation === generation) {
      if (
        (request.trigger === 'adoptedRotation' && classified) ||
        ((pending.trigger === 'timer' || pending.trigger === 'hostRequest') &&
          request.trigger !== 'timer' &&
          request.trigger !== 'hostRequest')
      ) {
        connected = true
        classificationRevision++
        publishing = false
        authorised = undefined
        const previous = pending
        const retry = () => {
          if (disposed || previous.generation !== generation || !connected)
            throw new HubActivationError({
              phase: 'proof',
              cause: 'Lifecycle connection changed',
              interrupted: true,
            })
          return check(request)
        }
        previous.followUp ??= track(previous.promise.then(retry, retry))
        return previous.followUp
      }
      return pending.promise
    }
    if (disposed || params.signal.aborted)
      return Promise.reject(new PeerDisposedError('Anchored lifecycle is disposed'))
    if (request.trigger !== 'timer' && request.trigger !== 'hostRequest') connected = true
    publishing = false
    authorised = undefined
    const version = generation
    const promise = track(
      params.runInLane(() => {
        if (version !== generation || !connected)
          throw new HubActivationError({
            phase: 'proof',
            cause: 'Lifecycle connection changed',
            interrupted: true,
          })
        return inLane(request, true)
      }),
    )
    pending = { generation: version, trigger: request.trigger, promise }
    void promise.then(
      () => {
        if (pending?.promise === promise) pending = undefined
      },
      () => {
        if (pending?.promise === promise) pending = undefined
      },
    )
    return promise
  }
  const background = async (trigger: AdoptionTrigger): Promise<void> => {
    const version = generation
    try {
      await check({ trigger })
    } catch (error) {
      if (!disposed && connected && version === generation) notifyHost(onError, { error, trigger })
    }
  }
  const disconnect = () => {
    connected = false
    repairing = false
    attempt = 0
    invalidate()
  }
  const dispose = () => {
    if (disposed) return
    disposed = true
    disconnect()
    unsubscribe?.()
    params.signal.removeEventListener('abort', dispose)
    callbacks.close()
  }
  if (params.hub.events == null)
    report(
      'the hub adapter has no `events`, so this peer cannot see the hub disconnect or reconnect. ' +
        'If the host wraps the adapter, forward its `events`.',
    )
  const unsubscribe = params.hub.events?.on('status', (event) => {
    if (disposed) return
    if (event.type === 'disconnected' || event.type === 'reconnecting') disconnect()
    else if (event.type === 'connected') {
      connected = true
      void background('reconnect')
    }
  })
  const isPublishing = (): boolean =>
    !disposed &&
    !params.signal.aborted &&
    publishing &&
    connected &&
    authorised != null &&
    params.hub.chain === authorised.chain &&
    normalizeDID(authorised.chain.audience) === authorised.audience &&
    coordinator?.state() === 'ready'
  params.signal.addEventListener('abort', dispose, { once: true })
  if (params.signal.aborted) dispose()
  return {
    checkInLane: (request) => track(inLane(request, false)),
    check,
    checkInBackground: ({ trigger }) => background(trigger),
    reportFailure(error) {
      if (failure == null || failure.error !== error || failure.generation !== generation)
        return false
      notifyHost(onError, { error, trigger: failure.trigger })
      return true
    },
    proofRefused(error) {
      if (disposed || params.signal.aborted || !connected || securityBlocked) return
      refusal = { error }
      if (!publishing) return
      const audience = authorised?.audience ?? ''
      close()
      failure = { error, trigger: 'timer', generation }
      notifyHost(onError, { error, trigger: 'timer' })
      if (security(error) && !(error instanceof HubActivationError)) block(error, audience)
      else schedule()
    },
    catchUp(status) {
      if (
        status.state !== 'superseded' ||
        status.nodeID !== watchedNode ||
        disposed ||
        params.signal.aborted ||
        !connected ||
        securityBlocked ||
        checking ||
        pending?.generation === generation ||
        catchingUp === generation
      )
        return
      const version = generation
      const chain = params.hub.chain
      const audience = chain == null ? '' : normalizeDID(chain.audience)
      const fresh = () => assertCurrent({ version, chain, audience })
      catchingUp = version
      publishing = false
      authorised = undefined
      const operation = track(
        params.runInLane(async () => {
          fresh()
          if (coordinator == null || chain == null || watchedNode !== status.nodeID) return
          await params.proofs.proveInstalled()
          fresh()
          refusal = undefined
          const result = await coordinator.checkInLane({ trigger: 'timer' })
          fresh()
          const position = await params.proofs.position()
          fresh()
          if (position.nodeID === status.nodeID || result.state !== 'ready') return
          const saved = (await params.slots.load())?.proved
          fresh()
          if (
            saved?.nodeID !== position.nodeID ||
            saved.epoch !== position.epoch ||
            saved.chainID !== identity.chainID ||
            saved.audience !== audience
          )
            throw new HubActivationError({
              phase: 'proof',
              cause: 'Installed proof is not durable',
            })
          const info = await chain.info({ chainID: identity.chainID, nodes: [position.nodeID] })
          fresh()
          validateInfo(info, identity.anchor.genesisKey)
          if (requestedNodes(info, [position.nodeID]).get(position.nodeID)?.state !== 'live') return
          await params.prepare()
          fresh()
          await params.activate()
          fresh()
          const finalPosition = await params.proofs.position()
          fresh()
          if (
            finalPosition.nodeID !== position.nodeID ||
            finalPosition.epoch !== position.epoch ||
            coordinator.state() !== 'ready'
          )
            throw new HubActivationError({
              phase: 'proof',
              cause: 'Installed position changed during activation',
            })
          assertProofKept()
          watchedNode = position.nodeID
          watcher?.replace({ ...position, root: false })
          failure = undefined
          attempt = 0
          clearTimer()
          authorised = { chain, audience, nodeID: position.nodeID, epoch: position.epoch }
          publishing = true
          params.onActivated?.()
          if (publishing) notifyHost(onProved, { epoch: position.epoch })
        }),
      )
      void operation.then(
        () => {
          if (catchingUp === version) catchingUp = undefined
        },
        (error) => {
          if (catchingUp === version) catchingUp = undefined
          if (disposed || !connected || version !== generation) return
          if (error instanceof RollbackSuspectedError) {
            close()
            failure = { error, trigger: 'timer', generation }
            block(error, audience)
          }
          notifyHost(onError, { error, trigger: 'timer' })
        },
      )
    },
    reconcileAdoptions() {
      if (disposed) return Promise.reject(new PeerDisposedError('Anchored lifecycle is disposed'))
      if (hostRequest?.generation === generation) return hostRequest.promise
      if (failure != null) return Promise.reject(failure.error)
      if (coordinator == null || !connected)
        return Promise.resolve({ state: 'blocked', pending: 0 })
      const value = coordinator
      const version = generation
      const current = () => version === generation && !disposed && coordinator === value
      const authorityCurrent = async () => {
        const prior = authorised
        if (!publishing || prior == null || !connected) return false
        const position = await params.proofs.position()
        return (
          current() &&
          authorised === prior &&
          params.hub.chain === prior.chain &&
          normalizeDID(prior.chain.audience) === prior.audience &&
          position.chainID === identity.chainID &&
          position.audience === prior.audience &&
          position.nodeID === prior.nodeID &&
          position.epoch === prior.epoch &&
          (value.state() === 'ready' || value.state() === 'reconciling')
        )
      }
      const closeHostGate = () => {
        publishing = false
        authorised = undefined
        params.proofs.disarm()
        retireWatcher()
      }
      const request = track(
        value.reconcile({ trigger: 'hostRequest' }).then(
          async (result) => {
            if (!current()) return result
            if (result.state !== 'ready') closeHostGate()
            else if (publishing) {
              const valid = await authorityCurrent().catch(() => false)
              if (current() && !valid) {
                closeHostGate()
                schedule()
              }
            }
            return result
          },
          async (error) => {
            if (!current()) throw error
            if (security(error)) {
              closeHostGate()
              securityBlocked = true
              repairing = false
              clearTimer()
            } else {
              const valid = await authorityCurrent().catch(() => false)
              if (current() && !valid) {
                closeHostGate()
                schedule()
              }
            }
            throw error
          },
        ),
      )
      hostRequest = { generation: version, promise: request }
      const settled = () => {
        if (hostRequest?.promise === request) hostRequest = undefined
      }
      void request.then(settled, settled)
      return request
    },
    waitForPublishing() {
      if (disposed || params.signal.aborted || !connected || securityBlocked) return
      if (publishing && coordinator?.state() === 'ready') return
      const queued = pending?.generation === generation ? pending : undefined
      const current = queued ?? passInFlight
      if (current != null && current.generation !== generation) return
      const inFlight =
        queued?.followUp ??
        current?.promise ??
        (publishing && coordinator?.state() === 'reconciling'
          ? track(params.runInLane(async () => {}))
          : undefined)
      if (inFlight == null) return
      return raceSignal(inFlight, publicationWait.signal).catch(() => {})
    },
    async whileConnected(work) {
      const version = generation
      const { signal } = publicationWait
      const assertConnected = () => {
        if (disposed || params.signal.aborted)
          throw new PeerDisposedError('Anchored lifecycle is disposed')
        if (!connected || version !== generation)
          throw new HubActivationError({
            phase: 'proof',
            cause: 'Lifecycle connection changed',
            interrupted: true,
          })
      }
      assertConnected()
      if (work == null) return
      try {
        await raceSignal(work, signal)
      } finally {
        assertConnected()
      }
    },
    isPublishing,
    assertPublishing() {
      if (disposed || params.signal.aborted)
        throw new PeerDisposedError('Anchored lifecycle is disposed')
      if (!isPublishing())
        throw new HubActivationError({ phase: 'proof', cause: 'Anchored publication is blocked' })
    },
    disconnect,
    dispose,
    async drained() {
      if (!disposed) throw new Error('Dispose anchored lifecycle before draining')
      while (work.size !== 0) await Promise.allSettled([...work])
      await retirement
      await Promise.allSettled([
        params.registration.drained(),
        params.proofs.drained(),
        params.slots.drained(),
        params.hub.connectionGate?.drained(),
      ])
      await callbacks.drained(Promise.resolve())
    },
  }
}
