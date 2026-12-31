import { Client } from '@enkaku/client'
import type { ClientTransportOf } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import type { HubProtocol, StoredMessage } from '@kumiai/hub-protocol'
import { isVerifiableHubProcedure } from '@kumiai/hub-protocol'
import type {
  HubBaseSubscribeParams,
  HubBaseUnsubscribeParams,
  HubChainCapability,
  HubConnectionGate,
  HubFetchTopicParams,
  HubFetchTopicResult,
  HubPublishParams,
  HubReceiveSubscription,
} from '@kumiai/hub-tunnel'
import { assertRetryBackoff, defer, raceSignal, sleep } from '@sozai/async'
import { fromB64, toB64 } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import { getScheduler, type Runtime } from '@sozai/runtime'

import { computeBackoff } from './ack-backoff.js'
import { AckLedger } from './ack-ledger.js'
import { createChain } from './chain.js'
import { checkHubCall, checkReceiveMessage } from './checks.js'
import { HubClient } from './client.js'
import { HubClientErrors } from './error-registry.js'
import { HubIdentityChangedError, HubProtocolError, HubStoreChangedError } from './errors.js'
import {
  hubAnswered,
  isAccessDenied,
  isHTTPFailure,
  isPermanentSubscribeFailure,
  isReplyAuthenticationFailure,
  isReplyIdentityMismatch,
  isRequestTimeout,
} from './hub-errors.js'
import type {
  AssertCurrentParams,
  AuthenticatedHubParams,
  CreateAuthenticatedHubLikeParams,
  CreateHubLikeParams,
  DeviceHubReceiveParams,
  HubAccessDenial,
  HubCandidate,
  HubConnectionRequestParams,
  HubLikeEvent,
  HubLikeEvents,
  HubReceiveMessage,
  ReceiveChannel,
  ReconnectingDeviceHub,
} from './hub-like-types.js'
import { pacedRequest } from './paced-request.js'
import { ReceiveFanout } from './receive-fanout.js'
import { createRequestPacer, HUB_REQUEST_PACE, type RequestPacer } from './request-pacer.js'
import { isSubscriptionProofFailure, TopicSubscriptions } from './topic-subscriptions.js'

export { isAccessDenied } from './hub-errors.js'
export type {
  AuthenticatedHubParams,
  CreateAuthenticatedHubLikeParams,
  CreateHubLikeParams,
  DeviceHub,
  DeviceHubReceiveOptions,
  DeviceHubReceiveParams,
  HubAccessDenial,
  HubCandidate,
  HubLikeEvent,
  HubLikeEvents,
  ReconnectingDeviceHub,
} from './hub-like-types.js'

const DEFAULT_ACK_FLUSH_MS = 500
const DEFAULT_ACK_FLUSH_MAX = 10
const DEFAULT_BACKOFF_BASE_MS = 1000
const DEFAULT_BACKOFF_MAX_MS = 30000
const DEFAULT_BACKOFF_JITTER = 0.25
const INTERRUPTED_SUBSCRIBE_WAIT_MS = DEFAULT_BACKOFF_BASE_MS

const DISPOSED_SENTINEL = Symbol('disposed')

class RequestProofFailure extends Error {}

async function requestProof(proof?: () => Promise<string>): Promise<string | undefined> {
  try {
    return await proof?.()
  } catch (error) {
    throw new RequestProofFailure('Request proof factory failed', { cause: error })
  }
}

function isUnsettledSubscribe(error: unknown): boolean {
  return isRequestTimeout(error) || error instanceof HubProtocolError
}

function rethrowRequestProofFailure(error: unknown): never {
  throw error instanceof RequestProofFailure ? error.cause : error
}

function decodeTransition(
  transition: NonNullable<HubReceiveMessage['transition']>,
): NonNullable<StoredMessage['transition']> {
  return {
    rotation: fromB64(transition.rotation),
    handover: transition.handover != null ? fromB64(transition.handover) : null,
    delegation: transition.delegation != null ? fromB64(transition.delegation) : null,
  }
}

type ConnectTransportParams = {
  authenticatedHub: AuthenticatedHubParams
  serverID: string
  transport: ClientTransportOf<HubProtocol>
}

type SelectCandidateParams = {
  authenticatedHub: AuthenticatedHubParams
  serverID: string
  signal: AbortSignal
}

type RepairTopicParams = {
  client: Client<HubProtocol>
  topicID: string
  connection: number
}

type ReceiveLoopParams = {
  client: Client<HubProtocol>
  channel: ReceiveChannel
  connection: number
}

type ChannelEndParams = {
  channel: ReceiveChannel
  caughtError: unknown
  connection: number
}

type StreamCheck = {
  connection: number
  owners: Set<AbortSignal>
  stop: () => void
}

class HubLikeAdapter {
  #streamCheck?: StreamCheck
  #createClient: (signal: AbortSignal) => Client<HubProtocol> | Promise<Client<HubProtocol>>
  #audience: string | null = null
  #lastAudience: string | null = null
  #identityChangeApproved = false
  #chain?: HubChainCapability
  #localDID: string
  #dialledDID: string | undefined
  #onAccessDenied?: (denial: HubAccessDenial) => Promise<boolean>
  #logger?: Logger
  #backoffBaseMs: number
  #backoffMaxMs: number
  #backoffJitter: number
  #connection = 0
  #denial: { connection: number; error: unknown; task: Promise<boolean>; pending: boolean } | null =
    null
  #client: Client<HubProtocol> | null = null
  #channel: ReceiveChannel | null = null
  #channelFailure: unknown = null
  #receiveTask: Promise<void> | null = null
  #controller = new AbortController()
  #topics: TopicSubscriptions
  #failedTopics = new Map<string, unknown>()
  #unsettledRetries = new Map<string, { connection: number; task: Promise<void> }>()
  #repairingTopics = new Map<string, number>()
  #pendingSubscribes = new Set<Promise<void>>()
  #reconnectAttempt = 0
  #reconnectGate: Promise<void> | null = null
  #recoveryClient: Client<HubProtocol> | null = null
  #opening = false
  #reconnectPending = false
  #wakeReconnect: (() => void) | null = null
  #attemptWaiters: Array<(connected: boolean) => void> = []
  #opened = false
  #connected = false
  #proven = false
  #openPromise: Promise<void> | null = null
  #terminalError: unknown = null
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined
  #disposed = false
  #fanout = new ReceiveFanout()
  #acks: AckLedger
  #pacer: RequestPacer
  #runtime: Runtime
  #connectionGate?: HubConnectionGate
  #checkedConnection = 0
  #storeCheck: { connection: number; task: Promise<void> } | null = null
  #work = new Set<Promise<unknown>>()
  #openingController: AbortController | null = null
  #replacement: Promise<boolean> | null = null
  #refusedAddress: string | undefined
  #mixedIdentityRound = false
  #declinedAddress: string | undefined
  #candidateTimeoutMs = 3000
  #closing = new Set<Promise<void>>()
  #restartOpening = false
  #boundNextOpening = false
  #reportedConnection = 0
  #endedConnection = 0

  constructor(params: CreateHubLikeParams | CreateAuthenticatedHubLikeParams) {
    this.#runtime = params.runtime
    this.#createClient =
      params.authenticatedHub != null
        ? async (signal) => {
            const authenticatedHub = params.authenticatedHub
            signal.throwIfAborted()
            const serverID =
              authenticatedHub.resolveHubDID == null
                ? authenticatedHub.getHubDID()
                : await raceSignal(authenticatedHub.resolveHubDID(signal), signal)
            signal.throwIfAborted()
            if (serverID == null) throw new Error('Hub DID is unavailable before connection')
            const audience = normalizeDID(serverID)
            if (
              this.#lastAudience != null &&
              this.#lastAudience !== audience &&
              !this.#identityChangeApproved
            ) {
              const error = new HubIdentityChangedError({
                expected: this.#lastAudience,
                actual: audience,
              })
              this.#terminalError = error
              this.#opened = false
              this.#controller.abort(error)
              this.#fanout.close()
              this.#settleAttempt(false)
              void this.#emit({ type: 'disconnected', error })
              throw error
            }
            this.#audience = audience
            this.#dialledDID = serverID
            if (authenticatedHub.candidates != null) {
              return this.#selectCandidate({ authenticatedHub, serverID, signal })
            }
            const creating = Promise.resolve(authenticatedHub.createTransport(signal))
            void creating.then(
              (transport) => {
                if (signal.aborted) this.#closeTransport(transport)
              },
              () => {},
            )
            const transport = await raceSignal(creating, signal)
            if (signal.aborted) {
              this.#closeTransport(transport)
              signal.throwIfAborted()
            }
            return this.#connectTransport({ authenticatedHub, serverID, transport })
          }
        : params.createClient
    this.#localDID = params.localDID
    this.#onAccessDenied = params.onAccessDenied
    this.#logger = params.logger
    this.#backoffBaseMs = params.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.#backoffMaxMs = params.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
    this.#backoffJitter = params.backoffJitter ?? DEFAULT_BACKOFF_JITTER
    assertRetryBackoff({
      initialMs: this.#backoffBaseMs,
      maxMs: this.#backoffMaxMs,
      jitter: { ratio: this.#backoffJitter },
    })
    this.#pacer =
      params.pacer ??
      createRequestPacer({ ...HUB_REQUEST_PACE, monotonicNow: params.runtime.monotonicNow })
    if (params.authenticatedHub != null) {
      const authenticatedHub = params.authenticatedHub
      this.#chain = createChain({
        ready: () => this.#ready(),
        track: (task) => this.#track(task),
        runOnConnection: (params) => this.#requestOnConnection(params),
        getConnection: () => this.#connection,
        assertCurrent: (client, connection) => {
          this.#assertCurrent({ client, connection })
        },
        getAudience: () => {
          if (this.#audience != null) return this.#audience
          const did = authenticatedHub.getHubDID()
          return did == null ? '' : normalizeDID(did)
        },
        pacer: this.#pacer,
        signal: this.#controller.signal,
      })
    }
    this.#acks = new AckLedger({
      flushMs: params.ackFlushMs ?? DEFAULT_ACK_FLUSH_MS,
      flushMax: params.ackFlushMax ?? DEFAULT_ACK_FLUSH_MAX,
      signal: this.#controller.signal,
      logger: params.logger,
    })
    this.#topics = new TopicSubscriptions({
      pacer: this.#pacer,
      signal: this.#controller.signal,
      getClient: () => this.#client,
      getConnection: () => this.#connection,
      isDisposed: () => this.#disposed,
      runOnConnection: (params) => this.#runOnConnection(params),
      logger: params.logger,
    })
    this.publish = this.#tracked(this.publish)
    this.fetchTopic = this.#tracked(this.fetchTopic)
    this.subscribe = this.#tracked(this.subscribe)
    this.unsubscribe = this.#tracked(this.unsubscribe)
    this.info = this.#tracked(this.info)
    if (params.hubStoreID != null) this.pinStoreID(params.hubStoreID)
  }

  async #selectCandidate({
    authenticatedHub,
    serverID,
    signal,
  }: SelectCandidateParams): Promise<Client<HubProtocol>> {
    const lookupController = new AbortController()
    const lookupSignal = AbortSignal.any([signal, lookupController.signal])
    const lookupTimer = setTimeout(
      () =>
        lookupController.abort(
          HubClientErrors.create('HUB_OPEN_TIMEOUT', {
            message: 'Hub candidate discovery timed out',
          }),
        ),
      5000,
    )
    let candidates: Array<HubCandidate>
    try {
      candidates = await raceSignal(
        Promise.resolve(authenticatedHub.candidates?.(lookupSignal)).then((value) => value ?? []),
        lookupSignal,
      )
    } finally {
      clearTimeout(lookupTimer)
    }
    let mismatch: { error: unknown; address: string } | undefined
    let denial: { error: unknown; address: string } | undefined
    let storeChange: HubStoreChangedError | undefined
    let mismatches = 0
    let timedOut = false
    const errors: Array<unknown> = []
    this.#refusedAddress = undefined
    this.#mixedIdentityRound = false
    for (const candidate of candidates) {
      signal.throwIfAborted()
      const controller = new AbortController()
      const candidateSignal = AbortSignal.any([signal, controller.signal])
      const timeout = HubClientErrors.create('HUB_OPEN_TIMEOUT', {
        message: 'Hub candidate timed out',
      })
      const timer = setTimeout(() => controller.abort(timeout), this.#candidateTimeoutMs)
      let client: Client<HubProtocol> | undefined
      const opening = Promise.resolve().then(async () => {
        const transport = await candidate.createTransport(candidateSignal)
        if (candidateSignal.aborted) {
          this.#closeTransport(transport)
          candidateSignal.throwIfAborted()
        }
        client = this.#connectTransport({ authenticatedHub, serverID, transport })
        const info = await new HubClient({ client }).info()
        candidateSignal.throwIfAborted()
        const gate = this.#connectionGate
        if (gate != null && info.storeID !== gate.expectedStoreID) {
          throw new HubStoreChangedError({
            expectedStoreID: gate.expectedStoreID,
            observedStoreID: info.storeID,
          })
        }
        return client
      })
      try {
        const selected = await raceSignal(opening, candidateSignal)
        signal.throwIfAborted()
        if (this.#connectionGate != null) this.#checkedConnection = this.#connection
        this.#proven = true
        this.#candidateTimeoutMs = 3000
        this.#declinedAddress = undefined
        authenticatedHub.onCandidate?.(candidate.address)
        return selected
      } catch (error) {
        errors.push(error)
        if (candidateSignal.reason === timeout) timedOut = true
        if (error instanceof HubStoreChangedError) storeChange ??= error
        else if (isReplyIdentityMismatch(error)) {
          mismatch ??= { error, address: candidate.address }
          mismatches++
        } else if (client?.verifiedServerID != null && isAccessDenied(error)) {
          denial ??= { error, address: candidate.address }
        }
        controller.abort(error)
        if (client != null) this.#closeClient(client)
        signal.throwIfAborted()
      } finally {
        clearTimeout(timer)
      }
    }
    if (timedOut) this.#candidateTimeoutMs = Math.min(this.#candidateTimeoutMs * 2, 12000)
    if (storeChange != null) {
      this.#terminalError = storeChange
      this.#opened = false
      this.#acks.detach()
      this.#controller.abort(storeChange)
      this.#fanout.close()
      this.#settleAttempt(false)
      void this.#emit({ type: 'disconnected', error: storeChange })
      throw storeChange
    }
    if (denial != null) {
      this.#refusedAddress = denial.address
      throw denial.error
    }
    const mixed = mismatches !== candidates.length
    if (mismatch != null && !(mixed && this.#declinedAddress === mismatch.address)) {
      this.#refusedAddress = mismatch.address
      this.#mixedIdentityRound = mixed
      throw mismatch.error
    }
    throw HubClientErrors.create('HUB_UNREACHABLE', {
      message: 'No hub candidate accepted',
      cause: new AggregateError(errors),
    })
  }

  #connectTransport({
    authenticatedHub,
    serverID,
    transport,
  }: ConnectTransportParams): Client<HubProtocol> {
    try {
      return new Client<HubProtocol>({
        identity: authenticatedHub.identity,
        crypto: authenticatedHub.crypto,
        serverID,
        transport,
        verifyReply: isVerifiableHubProcedure,
        requestTimeoutMs: authenticatedHub.requestTimeoutMs,
      })
    } catch (error) {
      this.#closeTransport(transport)
      throw error
    }
  }

  #closeTransport(transport: ClientTransportOf<HubProtocol>): void {
    this.#trackClose(Promise.resolve().then(() => transport.dispose()))
  }

  #closeClient(client: Client<HubProtocol> | null): void {
    if (client != null) this.#trackClose(client.dispose())
  }

  #trackClose(task: Promise<void>): void {
    const closing = task.catch((error) => {
      this.#logger?.debug('hub-like client dispose failed', { error })
    })
    this.#closing.add(closing)
    void closing.then(() => this.#closing.delete(closing))
  }

  #track<TResult>(task: Promise<TResult>): Promise<TResult> {
    this.#work.add(task)
    void task.finally(() => this.#work.delete(task)).catch(() => {})
    return task
  }

  #tracked<Args extends Array<unknown>, Result>(
    operation: (...args: Args) => Promise<Result>,
  ): (...args: Args) => Promise<Result> {
    return (...args) => this.#track(operation(...args))
  }

  #assertCurrent({ client, connection, sent = false }: AssertCurrentParams): void {
    if (
      this.#disposed ||
      this.#terminalError != null ||
      this.#client !== client ||
      this.#connection !== connection
    ) {
      throw HubClientErrors.create(sent ? 'HUB_REQUEST_INTERRUPTED' : 'HUB_CONNECTION_REPLACED', {
        message: 'hub-like connection replaced during request',
      })
    }
  }

  get connectionGate(): HubConnectionGate | undefined {
    return this.#connectionGate
  }

  pinStoreID = (storeID: string): void => {
    this.#assertActive()
    if (this.#connectionGate != null) {
      if (this.#connectionGate.expectedStoreID !== storeID) {
        throw new Error('Hub adapter store ID differs')
      }
      return
    }
    this.#connectionGate = Object.freeze({
      expectedStoreID: storeID,
      ready: async () => {
        await this.#ready()
      },
      drained: async () => {
        while (this.#work.size > 0) await Promise.allSettled([...this.#work])
        await this.#topics.drained()
      },
    })
    if (this.#client != null) {
      void this.#checkStore(this.#client, this.#connection).catch(() => {})
    }
  }

  #runOnConnection<Result>(params: HubConnectionRequestParams<Result>): Promise<Result> {
    const { client, connection, request } = params
    if (this.#connectionGate != null && this.#checkedConnection !== connection) {
      return this.#checkStore(client, connection).then(() => this.#runOnConnection(params))
    }
    this.#assertCurrent({ client, connection })
    return Promise.resolve(request())
  }

  async #requestOnConnection<Result>(params: HubConnectionRequestParams<Result>): Promise<Result> {
    const { client, connection, request } = params
    let sent = false
    try {
      return await this.#runOnConnection({
        client,
        connection,
        request: () => {
          sent = true
          return request()
        },
      })
    } finally {
      this.#assertCurrent({ client, connection, sent })
    }
  }

  #checkStore(client: Client<HubProtocol>, connection: number): Promise<void> {
    this.#assertCurrent({ client, connection })
    if (this.#connectionGate == null || this.#checkedConnection === connection)
      return Promise.resolve()
    if (this.#storeCheck?.connection === connection) return this.#storeCheck.task
    const task = this.#track(this.#verifyStore(client, connection))
    this.#storeCheck = { connection, task }
    void task
      .finally(() => {
        if (this.#storeCheck?.task === task) this.#storeCheck = null
      })
      .catch(() => {})
    return task
  }

  async #verifyStore(client: Client<HubProtocol>, connection: number): Promise<void> {
    const gate = this.#connectionGate
    if (gate != null) {
      try {
        const { storeID } = await new HubClient({ client }).info()
        this.#assertActive()
        if (connection !== this.#connection)
          throw HubClientErrors.create('HUB_CONNECTION_REPLACED', {
            message: 'hub-like connection replaced during check',
          })
        if (storeID !== gate.expectedStoreID) {
          const error = new HubStoreChangedError({
            expectedStoreID: gate.expectedStoreID,
            observedStoreID: storeID,
          })
          this.#terminalError = error
          this.#opened = false
          this.#acks.detach()
          this.#controller.abort(error)
          this.#fanout.close()
          this.#settleAttempt(false)
          void this.#emit({ type: 'disconnected', error })
          throw error
        }
        this.#checkedConnection = connection
      } catch (error) {
        await client.dispose().catch(() => {})
        throw error
      }
    }
  }

  #events = new EventEmitter<{ status: HubLikeEvent }>()

  get chain(): HubChainCapability | undefined {
    return this.#chain
  }

  get connected(): boolean {
    return this.#opened && this.#connected && !this.#disposed && this.#terminalError == null
  }

  get events(): HubLikeEvents {
    return this.#events
  }

  async #emit(event: HubLikeEvent): Promise<void> {
    if (event.type === 'connected') this.#connected = true
    else if (event.type === 'disconnected' || event.type === 'reconnecting') this.#connected = false
    try {
      await this.#events.emit('status', event)
    } catch (error) {
      this.#logger?.warn('hub-like lifecycle subscriber threw', {
        type: event.type,
        error,
      })
    }
  }

  #reportConnected(): void {
    this.#reportedConnection = this.#connection
    void this.#emit({ type: 'connected' })
    if (this.#endedConnection === this.#connection) void this.#emit({ type: 'disconnected' })
  }

  #assertActive(): void {
    if (this.#terminalError != null) throw this.#terminalError
    if (this.#disposed) throw new Error('hub-like adapter disposed')
  }

  #settleDenial(error: unknown, connection: number): Promise<boolean> {
    if (!isAccessDenied(error)) return Promise.resolve(false)
    if (connection !== this.#connection || this.#terminalError != null || this.#disposed) {
      return Promise.resolve(true)
    }
    if (this.#denial?.connection === connection) return this.#denial.task
    this.#settleAttempt(false)
    const task = this.#decideDenial(error).finally(() => {
      if (this.#denial?.connection === connection) this.#denial.pending = false
    })
    this.#denial = { connection, error, task, pending: true }
    return task
  }

  async #decideDenial(error: unknown): Promise<boolean> {
    this.#connected = false
    const refusedDID = this.#dialledDID
    const hold = this.#reconnectGate == null ? defer<void>() : null
    if (hold != null) this.#reconnectGate = hold.promise
    this.#recoveryClient = null
    this.#acks.detach()
    const channel = this.#channel
    const client = this.#client
    this.#recordVerifiedClient(client)
    this.#client = null
    this.#channel = null
    let recover = false
    const aborted = defer<boolean>()
    const onAbort = (): void => aborted.resolve(false)
    this.#controller.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const decision = Promise.resolve()
        .then(() =>
          this.#onAccessDenied?.({
            ...(refusedDID == null ? {} : { refusedDID }),
            ...(this.#refusedAddress == null ? {} : { address: this.#refusedAddress }),
          }),
        )
        .then(
          (result) => result === true,
          (handlerError: unknown) => {
            this.#logger?.warn('hub-like access-denied handler failed', { error: handlerError })
            return false
          },
        )
      recover = await Promise.race([decision, aborted.promise])
    } finally {
      this.#controller.signal.removeEventListener('abort', onAbort)
    }
    if (!this.#disposed) {
      if (recover) {
        this.#identityChangeApproved = true
        void this.#emit({ type: 'disconnected' })
      } else if (this.#mixedIdentityRound) {
        this.#declinedAddress = this.#refusedAddress
        void this.#emit({ type: 'disconnected' })
      } else {
        this.#terminalError = error
        this.#opened = false
        this.#reconnectPending = false
        clearTimeout(this.#reconnectTimer)
        this.#reconnectTimer = undefined
        this.#controller.abort(error)
        this.#wakeReconnect?.()
        this.#settleAttempt(false)
        this.#fanout.close()
        void this.#emit({ type: 'disconnected', error })
      }
    }
    try {
      channel?.close()
    } catch {}
    this.#closeClient(client)
    if (hold != null && this.#reconnectGate === hold.promise) {
      this.#reconnectGate = null
      hold.resolve()
      if (recover && !this.#disposed) this.#scheduleReconnect()
    }
    return (!recover && !this.#mixedIdentityRound) || this.#disposed
  }

  #ensureOpen(): Promise<void> {
    this.#assertActive()
    if (this.#reconnectGate != null) return this.#reconnectGate
    if (this.#opened) {
      return Promise.resolve()
    }
    if (this.#openPromise != null) {
      return this.#openPromise
    }
    const opening = this.#openInner()
    const connection = this.#connection
    const promise = opening
      .then(async () => {
        this.#assertActive()
        if (connection !== this.#connection)
          throw HubClientErrors.create('HUB_CONNECTION_REPLACED', {
            message: 'hub-like connection replaced during open',
          })
        if (this.#denial?.connection === connection) throw this.#denial.error
        this.#opened = true
        this.#restartOpening = false
        this.#reportConnected()
        this.#settleAttempt(true)
        this.#topics.flushRemovals()
        this.#replayPendingReconnect()
      })
      .catch(async (error) => {
        this.#openPromise = null
        if (!(await this.#settleDenial(error, connection)) && connection === this.#connection) {
          this.#scheduleReconnect()
        }
        throw error
      })
    this.#openPromise = promise
    return promise
  }

  async #openInner(): Promise<void> {
    this.#streamCheck?.stop()
    this.#connection++
    this.#opening = true
    const controller = new AbortController()
    this.#openingController = controller
    this.#reconnectPending = false
    const timer = this.#boundNextOpening
      ? setTimeout(
          () =>
            controller.abort(
              HubClientErrors.create('HUB_OPEN_TIMEOUT', { message: 'Hub opening timed out' }),
            ),
          30000,
        )
      : undefined
    this.#boundNextOpening = false
    const signal = AbortSignal.any([this.#controller.signal, controller.signal])
    const connection = this.#connection
    try {
      await this.#track(raceSignal(this.#openConnection(signal), signal))
      if (this.#denial?.connection === this.#connection) {
        await this.#denial.task
        throw this.#denial.error
      }
      this.#assertActive()
    } catch (error) {
      if (signal.aborted && connection === this.#connection) {
        this.#closeClient(this.#client)
        this.#client = null
        this.#channel = null
      }
      throw error
    } finally {
      clearTimeout(timer)
      this.#opening = false
      if (this.#openingController === controller) this.#openingController = null
    }
  }

  #recordVerifiedClient(client: Client<HubProtocol> | null): void {
    if (this.#chain != null && client?.verifiedServerID != null) {
      this.#lastAudience = normalizeDID(client.verifiedServerID)
      this.#identityChangeApproved = false
    }
  }

  async #openConnection(signal: AbortSignal): Promise<void> {
    const connection = this.#connection
    const previous = this.#client
    this.#recordVerifiedClient(previous)
    this.#client = null
    this.#recoveryClient = null
    this.#proven = false
    this.#channel = null
    this.#closeClient(previous)

    if (this.#pendingSubscribes.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.all(this.#pendingSubscribes),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, INTERRUPTED_SUBSCRIBE_WAIT_MS)
        }),
      ])
      clearTimeout(timer)
    }

    this.#assertActive()
    signal.throwIfAborted()
    const creating = Promise.resolve(this.#createClient(signal))
    void creating.then(
      (client) => {
        if (signal.aborted) this.#closeClient(client)
      },
      () => {},
    )
    const client = await raceSignal(creating, signal)
    if (signal.aborted) {
      this.#closeClient(client)
      signal.throwIfAborted()
    }
    if (this.#disposed || this.#terminalError != null) {
      await client.dispose().catch(() => {})
      this.#assertActive()
    }
    if (connection !== this.#connection) {
      await client.dispose()
      throw HubClientErrors.create('HUB_CONNECTION_REPLACED', {
        message: 'hub-like connection replaced during open',
      })
    }
    this.#assertActive()
    this.#client = client
    while (this.#connectionGate != null && this.#checkedConnection !== connection) {
      await this.#checkStore(client, connection)
    }
    this.#assertCurrent({ client, connection })
    const channel: ReceiveChannel = client.createChannel('hub/v1/receive', {
      param: {},
      signal: this.#controller.signal,
    })
    this.#channel = channel
    this.#channelFailure = null
    void channel.catch((error) => {
      if (this.#channel === channel) this.#channelFailure = error
    })
    this.#acks.connect(async (ids) => {
      while (this.#connectionGate != null && this.#checkedConnection !== connection) {
        await this.#checkStore(client, connection)
      }
      if (this.#client !== client || this.#terminalError != null || this.#connection !== connection)
        throw HubClientErrors.create('HUB_CONNECTION_REPLACED', {
          message: 'hub-like connection replaced during acknowledgement',
        })
      await this.#track(channel.send({ ack: ids }))
    })
    this.#receiveTask = this.#runReceiveLoop({ client, channel, connection }).catch((error) => {
      this.#logger?.debug('hub-like receive task tail error', { error })
    })

    const topics = this.#topics.topics()
    const attempted = new Set<string>()
    const results = await Promise.allSettled(
      topics.map((topicID) =>
        this.#topics.resubscribe(topicID, (attemptedID) => {
          attempted.add(attemptedID)
        }),
      ),
    )
    this.#assertCurrent({ client, connection })
    this.#recoveryClient =
      this.#reconnectGate != null && this.#channel === channel && !this.#disposed ? client : null
    const declared = this.#topics.topics().filter((topicID) => !attempted.has(topicID))
    topics.push(...declared)
    results.push(
      ...(await Promise.allSettled(declared.map((topicID) => this.#topics.resubscribe(topicID)))),
    )
    this.#assertActive()
    if (this.#client !== client) {
      if (this.#denial?.connection === connection) throw this.#denial.error
      throw HubClientErrors.create('HUB_CONNECTION_REPLACED', {
        message: 'hub-like connection replaced during open',
      })
    }
    for (const [i, result] of results.entries()) {
      const topicID = topics[i]
      if (
        topicID != null &&
        result.status === 'rejected' &&
        isSubscriptionProofFailure(result.reason)
      ) {
        this.#subscriptionFailed(topicID, result.reason)
        this.#assertCurrent({ client, connection })
      }
    }
    const denied = results.find((result) => {
      return (
        result.status === 'rejected' &&
        !isSubscriptionProofFailure(result.reason) &&
        isAccessDenied(result.reason)
      )
    })
    if (denied?.status === 'rejected') throw denied.reason
    if (topics.length === 0) return
    if (
      !results.some(hubAnswered) &&
      !results.every(
        (result) => result.status === 'rejected' && isSubscriptionProofFailure(result.reason),
      )
    ) {
      const first = results.find(
        (result) => result.status === 'rejected' && !isSubscriptionProofFailure(result.reason),
      )
      this.#logger?.debug('hub-like open reached no hub', { topics: topics.length })
      const reason = first?.status === 'rejected' ? first.reason : undefined
      throw reason instanceof Error
        ? reason
        : new Error('hub did not answer any subscribe', { cause: reason })
    }
    if (results.some((result) => result.status === 'fulfilled')) {
      this.#proven = true
    }
    const failed: Array<string> = []
    for (const [i, result] of results.entries()) {
      const topicID = topics[i]
      if (topicID == null) continue
      if (result.status !== 'rejected') {
        this.#failedTopics.delete(topicID)
        continue
      }
      if (isSubscriptionProofFailure(result.reason)) continue
      this.#subscriptionFailed(topicID, result.reason)
      this.#assertCurrent({ client, connection })
      const error = result.reason
      this.#logger?.warn('hub-like re-subscribe failed', {
        topicID,
        error: error ?? 'aborted (no reason)',
      })
      if (isPermanentSubscribeFailure(error)) {
        this.#topics.forget(topicID)
        this.#failedTopics.delete(topicID)
      } else {
        failed.push(topicID)
      }
    }
    for (const topicID of failed) void this.#repairTopic({ client, topicID, connection })
  }

  #subscriptionFailed(topicID: string, reason: unknown): void {
    const error = isSubscriptionProofFailure(reason) ? reason.error : reason
    this.#failedTopics.set(topicID, error)
    void this.#emit({ type: 'subscriptionFailed', topicID, error })
  }

  #isUnsettled(topicID: string): boolean {
    return isUnsettledSubscribe(this.#failedTopics.get(topicID))
  }

  #retryTopic(topicID: string): Promise<void> {
    if (!this.#isUnsettled(topicID)) return this.#topics.resubscribe(topicID)
    const connection = this.#connection
    const current = this.#unsettledRetries.get(topicID)
    if (current?.connection === connection) return current.task
    const task = this.#topics
      .resubscribe(topicID)
      .then(() => {
        this.#failedTopics.delete(topicID)
      })
      .finally(() => {
        if (this.#unsettledRetries.get(topicID)?.task === task)
          this.#unsettledRetries.delete(topicID)
      })
    this.#unsettledRetries.set(topicID, { connection, task })
    return task
  }

  #backoff(attempt: number): number {
    return computeBackoff({
      attempt,
      base: this.#backoffBaseMs,
      max: this.#backoffMaxMs,
      jitter: this.#backoffJitter,
      getRandomValues: this.#runtime.getRandomValues,
    })
  }

  async #repairTopic({ client, topicID, connection }: RepairTopicParams): Promise<void> {
    if (this.#repairingTopics.get(topicID) === connection) return
    this.#repairingTopics.set(topicID, connection)
    try {
      for (let attempt = 0; this.#client === client && !this.#disposed; attempt++) {
        const isUnsettled = this.#isUnsettled(topicID)
        try {
          await sleep(this.#backoff(attempt), this.#controller.signal)
        } catch {
          return
        }
        if (this.#client !== client || this.#disposed) return
        if (isUnsettled) {
          if (!this.#failedTopics.has(topicID)) return
          if (this.#topics.isSubscribing(topicID)) continue
        }
        try {
          await this.#retryTopic(topicID)
          if (this.#client !== client || this.#disposed) return
          this.#failedTopics.delete(topicID)
          this.#logger?.debug('hub-like re-subscribe recovered', { topicID })
          return
        } catch (error) {
          if (this.#client !== client || this.#connection !== connection || this.#disposed) return
          this.#subscriptionFailed(topicID, error)
          if (isSubscriptionProofFailure(error)) return
          if (await this.#settleDenial(error, connection)) return
          if (isPermanentSubscribeFailure(error)) {
            this.#topics.forget(topicID)
            this.#failedTopics.delete(topicID)
          }
          if (!this.#topics.has(topicID)) return
        }
      }
    } finally {
      if (this.#repairingTopics.get(topicID) === connection) this.#repairingTopics.delete(topicID)
    }
  }

  async #retryFailedTopic(topicID: string): Promise<void> {
    const connection = this.#connection
    try {
      await this.#retryTopic(topicID)
      if (connection === this.#connection) this.#failedTopics.delete(topicID)
    } catch (error) {
      if (connection === this.#connection) {
        this.#subscriptionFailed(topicID, error)
        if (isUnsettledSubscribe(error) && this.#client != null)
          void this.#repairTopic({ client: this.#client, topicID, connection })
        if (isPermanentSubscribeFailure(error)) {
          this.#topics.forget(topicID)
          this.#failedTopics.delete(topicID)
        }
      }
      throw error
    }
  }

  async #runReceiveLoop({ client, channel, connection }: ReceiveLoopParams): Promise<void> {
    const reader = channel.readable.getReader()
    let caughtError: unknown = null
    try {
      while (!this.#controller.signal.aborted) {
        const readPromise = reader.read()
        const disposedPromise = client.disposed.then(() => DISPOSED_SENTINEL)
        const raceResult = await Promise.race([readPromise, disposedPromise])
        if (typeof raceResult === 'symbol') {
          break
        }
        if (raceResult.done) {
          break
        }
        if (this.#client !== client || this.#connection !== connection) break
        const value = checkReceiveMessage(raceResult.value)
        this.#pushMessage({
          sequenceID: value.sequenceID,
          senderDID: value.senderDID,
          topicID: value.topicID,
          payload: fromB64(value.payload),
          ...(value.node != null ? { nodeID: value.node } : {}),
          ...(value.transition != null ? { transition: decodeTransition(value.transition) } : {}),
          ...(value.logPosition != null ? { logPosition: value.logPosition } : {}),
        })
        this.#proven = true
        this.#reconnectAttempt = 0
      }
    } catch (error) {
      caughtError = error
      this.#logger?.warn('hub-like receive loop error', { error })
    } finally {
      try {
        reader.releaseLock()
      } catch {}
    }
    const superseded = this.#channel !== channel
    if (!this.#controller.signal.aborted && !this.#disposed && !superseded) {
      this.#connected = false
      this.#recoveryClient = null
      const hold = this.#reconnectGate == null ? defer<void>() : null
      if (hold != null) this.#reconnectGate = hold.promise
      try {
        await this.#handleChannelEnd({ channel, caughtError, connection })
      } finally {
        if (hold != null && this.#reconnectGate === hold.promise) this.#reconnectGate = null
        hold?.resolve()
        if (connection === this.#connection) this.#scheduleReconnect()
      }
    }
  }

  async #handleChannelEnd({ channel, caughtError, connection }: ChannelEndParams): Promise<void> {
    if (caughtError == null && this.#channelFailure == null) {
      await channel.catch(() => {})
    }
    const refusal = caughtError ?? this.#channelFailure
    if (await this.#settleDenial(refusal, connection)) return
    if (isAccessDenied(refusal)) return
    if (connection !== this.#connection) return
    const reason =
      refusal instanceof Error && refusal.message ? refusal.message : 'receive loop ended'
    this.#logger?.debug('hub-like receive loop ended, scheduling reconnect', { reason })
    this.#endedConnection = connection
    if (this.#reportedConnection === connection) void this.#emit({ type: 'disconnected' })
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#controller.signal.aborted) {
      return
    }
    if (this.#reconnectGate != null || this.#opening) {
      this.#reconnectPending = true
      return
    }
    this.#receiveTask = this.#reconnectLoop().catch((error) => {
      this.#logger?.debug('hub-like reconnect task tail error', { error })
    })
  }

  #settleAttempt(connected: boolean): void {
    const waiters = this.#attemptWaiters.splice(0)
    for (const waiter of waiters) {
      waiter(connected)
    }
  }

  async #reconnectLoop(): Promise<void> {
    this.#connected = false
    const gate = defer<void>()
    this.#reconnectGate = gate.promise
    try {
      while (!this.#controller.signal.aborted && !this.#disposed) {
        const delay = this.#restartOpening ? 0 : this.#backoff(this.#reconnectAttempt++)
        this.#restartOpening = false
        const wake = defer<void>()
        this.#wakeReconnect = wake.resolve
        try {
          await Promise.race([sleep(delay, this.#controller.signal), wake.promise])
        } catch {
          this.#settleAttempt(false)
          return
        } finally {
          this.#wakeReconnect = null
        }
        if (this.#denial?.pending && (await this.#denial.task)) return
        if (this.#disposed) {
          return
        }
        void this.#emit({ type: 'reconnecting' })
        const connection = this.#connection + 1
        try {
          this.#acks.detach()
          this.#channel = null
          await this.#openInner()
          this.#assertActive()
          if (this.#denial?.connection === connection) throw this.#denial.error
          this.#opened = true
          if (this.#proven) {
            this.#reconnectAttempt = 0
          }
          this.#reportConnected()
          return
        } catch (error) {
          if (this.#restartOpening) continue
          if (await this.#settleDenial(error, connection)) return
          if (isAccessDenied(error)) continue
          this.#recoveryClient = null
          const context = { attempt: this.#reconnectAttempt, error }
          if (this.#reconnectAttempt === 1) {
            this.#logger?.warn('hub-like reconnect attempt failed', context)
          } else {
            this.#logger?.debug('hub-like reconnect attempt failed', context)
          }
          this.#settleAttempt(false)
        }
      }
    } finally {
      if (this.#denial?.pending) await this.#denial.task
      this.#recoveryClient = null
      this.#reconnectGate = null
      gate.resolve()
      if (this.#opened) this.#topics.flushRemovals()
      this.#settleAttempt(this.#opened && this.#client != null)
      this.#replayPendingReconnect()
    }
  }

  #replayPendingReconnect(): void {
    if (!this.#reconnectPending || this.#disposed || this.#controller.signal.aborted) {
      return
    }
    clearTimeout(this.#reconnectTimer)
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined
      this.#scheduleReconnect()
    }, 0)
  }

  info = async (): Promise<{ storeID: string }> => {
    const client = await this.#ready()
    const connection = this.#connection
    this.#assertCurrent({ client, connection })
    const result = await this.#requestOnConnection({
      client,
      connection,
      request: () => new HubClient({ client }).info(),
    })
    return result
  }

  async #ready(): Promise<Client<HubProtocol>> {
    this.#assertActive()
    if (this.#reconnectGate != null && !this.#opened) {
      throw new Error('hub not connected: a reconnect is in progress')
    }
    while (this.#reconnectGate != null) {
      await this.#reconnectGate
    }
    this.#assertActive()
    await this.#ensureOpen()
    while (this.#reconnectGate != null) {
      await this.#reconnectGate
    }
    this.#assertActive()
    const client = this.#client
    if (client == null) {
      throw new Error('hub-like adapter not connected')
    }
    const connection = this.#connection
    while (this.#connectionGate != null && this.#checkedConnection !== connection) {
      await this.#checkStore(client, connection)
    }
    this.#assertCurrent({ client, connection })
    return client
  }

  checkStream = (signal: AbortSignal): (() => void) | undefined => {
    const client = this.#client
    const activity = client?.streamActivity
    if (!this.connected || signal.aborted || client == null || activity == null) return

    const connection = this.#connection
    const start = this.#runtime.now()
    const { receivedAt, heartbeatIntervalMs } = activity
    const age = Math.max(0, start - receivedAt)
    const delay = Math.max(3000, heartbeatIntervalMs + 5000 - age)
    const deadline = start + delay
    const reconnect = () => {
      if (this.connected && this.#connection === connection && this.#client === client) {
        void this.reconnect().catch(() => {})
      }
    }

    const previous = this.#streamCheck
    const owners = previous?.connection === connection ? previous.owners : new Set<AbortSignal>()
    previous?.stop()
    owners.add(signal)
    const stop = () => {
      task.cancel()
      for (const owner of owners) owner.removeEventListener('abort', removeOwner)
      this.#streamCheck = undefined
    }
    const removeOwner = () => {
      for (const owner of owners) if (owner.aborted) owners.delete(owner)
      if (owners.size === 0) stop()
    }
    const check = () => {
      if (this.#streamCheck?.stop !== stop) return
      const resumedLate = this.#runtime.now() > deadline + 1000
      if (resumedLate) {
        const owner = owners.values().next().value
        if (owner == null || this.checkStream(owner) == null) stop()
        return
      }
      stop()
      if (client.streamActivity?.receivedAt === receivedAt) reconnect()
    }
    const task = getScheduler(this.#runtime).after(delay, check, { keepAlive: false })
    for (const owner of owners) owner.addEventListener('abort', removeOwner, { once: true })
    this.#streamCheck = { connection, owners, stop }
    return reconnect
  }

  reconnect = (): Promise<boolean> => {
    try {
      this.#assertActive()
    } catch (error) {
      return Promise.reject(error)
    }
    if (this.#replacement != null) return this.#replacement
    const task = this.#replaceConnection()
    this.#replacement = task
    void task
      .finally(() => {
        if (this.#replacement === task) this.#replacement = null
      })
      .catch(() => {})
    return task
  }

  async #replaceConnection(): Promise<boolean> {
    this.#reconnectAttempt = 0
    this.#candidateTimeoutMs = 3000
    this.#declinedAddress = undefined
    this.#boundNextOpening = true
    if (this.#reconnectGate != null) {
      if (this.#wakeReconnect == null && !this.#denial?.pending) {
        this.#restartOpening = true
        this.#openingController?.abort(
          HubClientErrors.create('HUB_CONNECTION_REPLACED', { message: 'Hub connection replaced' }),
        )
      }
      const result = await this.retryNow()
      if (this.#denial?.pending) await this.#denial.task
      this.#assertActive()
      return result
    }
    const gate = defer<void>()
    this.#reconnectGate = gate.promise
    this.#connected = false
    this.#opened = false
    this.#streamCheck?.stop()
    this.#connection++
    this.#acks.detach()
    const channel = this.#channel
    const client = this.#client
    this.#recordVerifiedClient(client)
    this.#client = null
    this.#channel = null
    this.#openingController?.abort(
      HubClientErrors.create('HUB_CONNECTION_REPLACED', { message: 'Hub connection replaced' }),
    )
    let connected = false
    const { signal } = this.#controller
    try {
      try {
        channel?.close()
      } catch {}
      this.#closeClient(client)
      await raceSignal(Promise.resolve(this.#openPromise?.catch(() => {})), signal)
      this.#openPromise = null
      this.#assertActive()
      void this.#emit({ type: 'reconnecting' })
      await raceSignal(this.#openInner(), signal)
      this.#assertActive()
      this.#opened = true
      connected = true
      this.#reportConnected()
      return true
    } catch (error) {
      await this.#settleDenial(error, this.#connection)
      this.#assertActive()
      return false
    } finally {
      this.#reconnectGate = null
      this.#recoveryClient = null
      gate.resolve()
      this.#settleAttempt(connected)
      if (connected) this.#topics.flushRemovals()
      else this.#scheduleReconnect()
    }
  }

  retryNow = async (): Promise<boolean> => {
    this.#assertActive()
    const connection = this.#connection
    if (this.#denial?.pending) {
      const attempt = defer<boolean>()
      this.#attemptWaiters.push(attempt.resolve)
      return attempt.promise
    }
    if (this.#reconnectGate == null && this.#opened && this.#client != null) {
      const topics = [...this.#failedTopics.keys()].filter(
        (topicID) =>
          this.#topics.has(topicID) &&
          !(this.#isUnsettled(topicID) && this.#topics.isSubscribing(topicID)),
      )
      const results = await Promise.allSettled(
        topics.map((topicID) => this.#retryFailedTopic(topicID)),
      )
      if (connection !== this.#connection) return false
      for (const result of results) {
        if (result.status === 'fulfilled' || isSubscriptionProofFailure(result.reason)) continue
        if (isAccessDenied(result.reason)) {
          await this.#settleDenial(result.reason, connection)
          return false
        }
        if (isReplyAuthenticationFailure(result.reason)) return false
      }
      return true
    }
    const attempt = defer<boolean>()
    this.#attemptWaiters.push(attempt.resolve)
    this.#reconnectAttempt = 0
    if (this.#reconnectGate == null) {
      if (this.#openPromise != null && !this.#opened) this.#restartOpening = true
      else this.#scheduleReconnect()
    }
    this.#wakeReconnect?.()
    return await attempt.promise
  }
  publish = async ({
    senderDID,
    topicID,
    payload,
    retain,
    expectedHead,
    publishID,
    transition,
    proof,
    node,
  }: HubPublishParams): Promise<{ sequenceID: string }> => {
    if (senderDID !== this.#localDID) {
      this.#logger?.warn('hub-like publish senderDID does not match localDID', {
        senderDID,
        localDID: this.#localDID,
      })
    }
    const client = await this.#ready()
    const connection = this.#connection
    const result = await pacedRequest({
      pacer: this.#pacer,
      signal: this.#controller.signal,
      request: async () => {
        this.#assertCurrent({ client, connection })
        const signedProof = await requestProof(proof)
        this.#assertCurrent({ client, connection })
        return await this.#requestOnConnection({
          client,
          connection,
          request: () =>
            checkHubCall(
              client.request('hub/v1/publish', {
                param: {
                  topicID,
                  ...(node != null ? { node } : {}),
                  payload: toB64(payload),
                  retain,
                  expectedHead,
                  publishID,
                  ...(transition != null ? { rotation: toB64(transition.rotation) } : {}),
                  ...(transition?.handover != null ? { handover: toB64(transition.handover) } : {}),
                  ...(transition?.delegation != null
                    ? { delegation: toB64(transition.delegation) }
                    : {}),
                  ...(signedProof != null ? { proof: signedProof } : {}),
                },
              }),
            ),
        })
      },
    }).catch(rethrowRequestProofFailure)
    return { sequenceID: result.sequenceID }
  }
  fetchTopic = async ({
    topicID,
    after,
    limit,
    proof,
    liveHead,
    bound,
    requireBound,
    node,
  }: HubFetchTopicParams): Promise<HubFetchTopicResult> => {
    const client = await this.#ready()
    const connection = this.#connection
    const result = await pacedRequest({
      pacer: this.#pacer,
      signal: this.#controller.signal,
      request: async () => {
        this.#assertCurrent({ client, connection })
        const signedProof = await requestProof(proof)
        this.#assertCurrent({ client, connection })
        return await this.#requestOnConnection({
          client,
          connection,
          request: () =>
            checkHubCall(
              client.request('hub/v1/topic/fetch', {
                param: {
                  topicID,
                  ...(node != null ? { node } : {}),
                  ...(requireBound != null ? { requireBound } : {}),
                  after,
                  limit,
                  ...(liveHead != null ? { liveHead } : {}),
                  ...(signedProof != null ? { proof: signedProof } : {}),
                },
              }),
            ),
        })
      },
      tokens: bound === true || requireBound != null ? 1 : 0,
    }).catch(rethrowRequestProofFailure)
    return {
      messages: result.messages.map((message) => ({
        sequenceID: message.sequenceID,
        senderDID: message.senderDID,
        topicID: message.topicID,
        payload: fromB64(message.payload),
        ...(message.node != null ? { nodeID: message.node } : {}),
        ...(message.transition != null ? { transition: decodeTransition(message.transition) } : {}),
        logPosition: message.sequenceID,
      })),
      head: result.head,
      oldest: result.oldest,
      gap: result.gap,
    }
  }
  subscribe = async ({
    subscriberDID: _subscriberDID,
    topicID,
    ...options
  }: HubBaseSubscribeParams): Promise<void> => {
    this.#assertActive()
    if (this.#reconnectGate != null && this.#recoveryClient == null) {
      this.#topics.retain(topicID, options)
      return
    }
    if (this.#recoveryClient == null) await this.#ready()
    for (;;) {
      const connection = this.#connection
      const connectionEnded = this.#receiveTask
      const pending = this.#topics.subscribe(topicID, options)
      const settled = pending.then(
        () => {},
        () => {},
      )
      this.#pendingSubscribes.add(settled)
      let accepted: boolean
      try {
        accepted = await pending
      } catch (error) {
        const isUnsettled = isUnsettledSubscribe(error)
        const isRetained = options.ownerSignal == null && this.#topics.has(topicID)
        if (
          isReplyAuthenticationFailure(error) ||
          (isRetained && (isUnsettled || isHTTPFailure(error)))
        )
          this.#failedTopics.set(topicID, error)
        if (isRetained && isUnsettled && this.#client != null)
          void this.#repairTopic({ client: this.#client, topicID, connection: this.#connection })
        throw error
      } finally {
        this.#pendingSubscribes.delete(settled)
      }
      if (accepted) {
        this.#assertActive()
        if (connection !== this.#connection)
          throw HubClientErrors.create('HUB_REQUEST_INTERRUPTED', {
            message: 'hub-like connection replaced during subscribe',
          })
        this.#failedTopics.delete(topicID)
        return
      }
      await connectionEnded
      await this.#ready()
    }
  }
  unsubscribe = async ({
    subscriberDID: _subscriberDID,
    topicID,
    ownerSignal,
  }: HubBaseUnsubscribeParams): Promise<void> => {
    this.#assertActive()
    if (!this.#topics.release(topicID, ownerSignal)) return
    this.#failedTopics.delete(topicID)
    if (this.#reconnectGate != null) return
    await this.#ready()
    await this.#topics.remove(topicID)
  }
  receive = ({
    subscriberDID: _subscriberDID,
    ...options
  }: DeviceHubReceiveParams): HubReceiveSubscription => {
    this.#assertActive()
    const subscription = this.#fanout.open(options, (sequenceID) => {
      this.#acks.ack(sequenceID)
    })
    void this.#ensureOpen().catch((error) => {
      this.#logger?.warn('hub-like open on receive failed', { error })
    })
    return subscription
  }

  #pushMessage(message: StoredMessage): void {
    if (this.#disposed) {
      return
    }
    this.#fanout.push(message)
  }

  dispose = async (): Promise<void> => {
    if (this.#disposed) {
      return
    }
    this.#disposed = true
    this.#streamCheck?.stop()
    this.#audience = null
    this.#settleAttempt(false)
    clearTimeout(this.#reconnectTimer)
    this.#reconnectTimer = undefined
    this.#recoveryClient = null

    const draining = this.#acks.drainForDispose()
    if (draining != null) await draining

    const unacknowledged = this.#acks.unacknowledgedCount()
    if (unacknowledged > 0) {
      this.#logger?.warn('hub-like disposed with unacknowledged frames', {
        count: unacknowledged,
      })
    }

    this.#controller.abort()

    this.#fanout.close()

    try {
      this.#channel?.close()
    } catch {}

    const client = this.#client
    this.#client = null
    this.#closeClient(client)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.#logger?.debug('hub-like client disposal timed out')
        resolve()
      }, 5000)
    })
    try {
      await Promise.race([Promise.allSettled([...this.#closing]), timeout])
    } finally {
      clearTimeout(timer)
    }

    try {
      await this.#receiveTask
    } catch {}

    this.#channel = null
    this.#receiveTask = null
    this.#topics.clear()
    this.#acks.clear()
  }
}

export function createHubLike(
  params: CreateHubLikeParams | CreateAuthenticatedHubLikeParams,
): ReconnectingDeviceHub {
  return new HubLikeAdapter(params)
}
