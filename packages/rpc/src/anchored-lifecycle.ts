import { normalizeDID } from '@kokuin/token'
import { HUB_ERROR_CODES, hubErrorCodeOf } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { getBackoffDelay } from '@sozai/async'
import { getReporter } from '@sozai/log'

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
import type { AnchorSlotQueue } from './anchor-slot.js'
import { HubActivationError, PeerDisposedError } from './errors.js'
import { createHostBoundary } from './host-boundary.js'
import { notifyHost } from './host-notice.js'
import type { HubGroupIdentity, RegistrationCoordinator } from './hub-activation.js'
import type { HubProofManager } from './hub-proof.js'
import type { InstalledNodeWatcher } from './node-status.js'

export type AnchoredLifecycle = {
  checkInLane(params: { trigger: AdoptionTrigger }): Promise<void>
  check(params: { trigger: AdoptionTrigger }): Promise<void>
  reconcileAdoptions(): Promise<AdoptionResult>
  assertPublishing(): void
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
  runInLane: <T>(work: () => Promise<T>) => Promise<T>
  prepare: () => Promise<void>
  activate: () => Promise<void>
  onError?: (params: { error: unknown; trigger: AdoptionTrigger }) => void
  onSecurityNotice?: OnSecurityNotice
  signal: AbortSignal
}
export function createAnchoredLifecycle(params: AnchoredLifecycleParams): AnchoredLifecycle {
  const identity = structuredClone(params.identity)
  const callbacks = createHostBoundary()
  const report = getReporter(['kumiai', 'rpc', 'lifecycle'], '@kumiai/rpc')
  const onError = callbacks.wrap(
    params.onError ??
      (({ error, trigger }) => report(`Anchored lifecycle ${trigger} failed`, error)),
  )
  const onNotice =
    params.onSecurityNotice == null ? undefined : callbacks.wrap(params.onSecurityNotice)
  const work = new Set<Promise<unknown>>()
  let generation = 0
  let disposed = false
  let connected = true
  let publishing = false
  let securityBlocked = false
  let failure: { error: unknown } | undefined
  let repairing = false
  let checking = false
  let watcher: InstalledNodeWatcher | undefined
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
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  let authorised: { chain: NonNullable<LogHub['chain']>; audience: string } | undefined
  const emitted = new Set<string>()
  const backgroundChecks = new WeakSet<Promise<void>>()
  const track = <T>(promise: Promise<T>): Promise<T> => {
    work.add(promise)
    void promise.then(
      () => work.delete(promise),
      () => work.delete(promise),
    )
    return promise
  }
  const clearTimer = () => {
    clearTimeout(timer)
    timer = undefined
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
    generation++
    clearTimer()
    close()
  }
  const security = (error: unknown) =>
    error instanceof AdoptionProtocolError ||
    error instanceof ControllerMismatchError ||
    error instanceof RollbackSuspectedError ||
    hubErrorCodeOf(error) === HUB_ERROR_CODES.epochKeyMismatch ||
    (error instanceof HubActivationError &&
      ['configuration', 'genesis', 'proof'].includes(error.phase))
  const notify = (notice: SecurityNotice) => {
    const key = JSON.stringify(notice)
    if (emitted.has(key) || disposed || !connected) return
    emitted.add(key)
    notifyHost(onNotice, notice)
  }
  const schedule = () => {
    if (timer != null || disposed || !connected || (securityBlocked && !repairing)) return
    const version = generation
    const delay =
      attempt < 4
        ? getBackoffDelay({ initialMs: 2000, maxMs: 16000 }, attempt + 1)
        : getBackoffDelay({ initialMs: 60000, maxMs: 3600000 }, attempt - 3)
    timer = setTimeout(() => {
      timer = undefined
      if (version !== generation || disposed || !connected) return
      attempt = Math.min(attempt + 1, 10)
      background('timer')
    }, delay)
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
      throw new HubActivationError({ phase: 'proof', cause: 'Lifecycle connection changed' })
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
    try {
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
      let rendezvous = false
      let reconciled: AdoptionResult | undefined
      while (true) {
        try {
          await params.proofs.proveInstalled()
          fresh()
          break
        } catch (error) {
          fresh()
          if (hubErrorCodeOf(error) === HUB_ERROR_CODES.nodeUnknown && !rendezvous) {
            await params.proofs.rendezvousProof()
            fresh()
            rendezvous = true
          } else if (hubErrorCodeOf(error) === HUB_ERROR_CODES.staleEpoch && rounds < 3) rounds++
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
      currentWatcher.replace({ ...position, root: position.nodeID === rootNodeID })
      const status = await currentWatcher.check()
      fresh()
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
        close()
        return
      }
      if (result.state !== 'ready' || status.state !== 'live') {
        schedule()
        return
      }
      if (securityBlocked && !lifecycle && !repairing) return
      await params.prepare()
      fresh()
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
      securityBlocked = false
      failure = undefined
      repairing = false
      attempt = 0
      clearTimer()
      emitted.clear()
      authorised = { chain, audience }
      publishing = true
    } catch (error) {
      if (version !== generation || disposed || !connected) throw error
      close()
      failure = { error }
      if (security(error)) {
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
      } else schedule()
      throw error
    }
  }
  const inLane = async (request: { trigger: AdoptionTrigger }, activate: boolean) => {
    if (checking) return
    checking = true
    try {
      await pass(request, activate)
    } finally {
      checking = false
    }
  }
  function check(request: { trigger: AdoptionTrigger }): Promise<void> {
    if (pending?.generation === generation) {
      if (
        (pending.trigger === 'timer' || pending.trigger === 'hostRequest') &&
        request.trigger !== 'timer' &&
        request.trigger !== 'hostRequest'
      ) {
        connected = true
        const previous = pending
        const retry = () => {
          if (disposed || previous.generation !== generation || !connected)
            throw new HubActivationError({ phase: 'proof', cause: 'Lifecycle connection changed' })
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
          throw new HubActivationError({ phase: 'proof', cause: 'Lifecycle connection changed' })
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
  const background = (trigger: AdoptionTrigger) => {
    const version = generation
    const promise = check({ trigger })
    if (backgroundChecks.has(promise)) return
    backgroundChecks.add(promise)
    void promise.catch((error) => {
      if (!disposed && connected && version === generation) notifyHost(onError, { error, trigger })
    })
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
  const unsubscribe = params.hub.events?.on('status', (event) => {
    if (disposed) return
    if (event.type === 'disconnected' || event.type === 'reconnecting') disconnect()
    else if (event.type === 'connected') {
      connected = true
      background('reconnect')
    }
  })
  params.signal.addEventListener('abort', dispose, { once: true })
  if (params.signal.aborted) dispose()
  return {
    checkInLane: (request) => track(inLane(request, false)),
    check,
    reconcileAdoptions() {
      if (disposed) return Promise.reject(new PeerDisposedError('Anchored lifecycle is disposed'))
      if (hostRequest?.generation === generation) return hostRequest.promise
      if (failure != null) return Promise.reject(failure.error)
      if (coordinator == null || !connected)
        return Promise.resolve({ state: 'blocked', pending: 0 })
      const value = coordinator
      const request = track(value.reconcile({ trigger: 'hostRequest' }))
      const version = generation
      hostRequest = { generation: version, promise: request }
      void request.then(
        (result) => {
          if (hostRequest?.promise === request) hostRequest = undefined
          if (version !== generation || disposed || coordinator !== value) return
          if (result.state !== 'ready') {
            publishing = false
            params.proofs.disarm()
            retireWatcher()
          }
        },
        (error) => {
          if (hostRequest?.promise === request) hostRequest = undefined
          if (version !== generation || disposed || coordinator !== value) return
          publishing = false
          params.proofs.disarm()
          retireWatcher()
          if (security(error)) {
            securityBlocked = true
            repairing = false
            clearTimer()
          }
        },
      )
      return request
    },
    assertPublishing() {
      if (disposed || params.signal.aborted)
        throw new PeerDisposedError('Anchored lifecycle is disposed')
      if (
        !publishing ||
        !connected ||
        authorised == null ||
        params.hub.chain !== authorised.chain ||
        normalizeDID(authorised.chain.audience) !== authorised.audience ||
        coordinator?.state() !== 'ready'
      )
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
