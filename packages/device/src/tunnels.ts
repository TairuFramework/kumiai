import type { ClientTransportOf, ProtocolDefinition } from '@enkaku/protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import type { GroupHandle, LeafChanges } from '@kumiai/mls'
import { defer, raceSignal } from '@sozai/async'
import type { Logger } from '@sozai/log'
import type { Runtime, Scheduler } from '@sozai/runtime'

import type { DeviceGroup, DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { HubChangingError, NoHubError, TunnelClosedError } from './errors.js'
import { createGroupHub, type GroupHub } from './group-hub.js'
import { createTunnelAcceptor } from './tunnel-acceptor.js'
import {
  assertTunnelPeer,
  createTunnelTopicOpener,
  type TunnelContext,
  type TunnelEnd,
  type TunnelEntry,
} from './tunnel-context.js'
import { createTunnelIncoming } from './tunnel-incoming.js'
import {
  type DeviceTunnelSlots,
  MAX_IDLE_TIMEOUT_MS,
  MAX_PROTOCOL_BYTES,
  MIN_IDLE_TIMEOUT_MS,
  PEER_CHECK_MS,
  SHUTDOWN_TIMEOUT_MS,
} from './tunnel-limits.js'
import { openTunnelAttempt } from './tunnel-opener.js'
import type { OpenTunnelRequest, TunnelDefinitions } from './tunnel-types.js'

export type GroupTunnels = {
  attach(hub: LogHub): void
  settled(): void
  moving(): void
  epochChanged(changes: LeafChanges | null): void
  displaced(): void
  refresh(): Promise<void>
  open<Tunnel extends ProtocolDefinition>(
    params: OpenTunnelRequest,
  ): Promise<ClientTransportOf<Tunnel>>
  close(error: unknown): Promise<void>
  drained(): Promise<void>
}
export type CreateGroupTunnelsParams<Protocols extends DeviceProtocols> = {
  groupID: string
  localDID: string
  hasHub: boolean
  allDefinitions?: TunnelDefinitions<Protocols>
  definitions: TunnelDefinitions<Protocols>
  slots: DeviceTunnelSlots
  runtime: Runtime
  scheduler: Scheduler
  logger?: Logger
  group(): DeviceGroup<Protocols>
  groupEpoch(): number | null
  readHandle<T>(fn: (group: GroupHandle) => Promise<T>): Promise<T>
  isMoving(): boolean
  refusal(): unknown
}

export function checkTunnelDefinitions<Protocols extends DeviceProtocols>(
  definitions: TunnelDefinitions<Protocols>,
): void {
  for (const [name, { idleTimeoutMs }] of Object.entries(definitions)) {
    if (name.startsWith('device/') || name.startsWith('kumiai/'))
      throw DeviceErrors.create('PROTOCOL_RESERVED', {
        message: `Reserved tunnel protocol: ${name}`,
      })
    const { length } = new TextEncoder().encode(name)
    if (length === 0 || length > MAX_PROTOCOL_BYTES)
      throw DeviceErrors.create('TUNNEL_DEFINITION_INVALID', {
        message: `Tunnel protocol names have 1 to ${MAX_PROTOCOL_BYTES} bytes: ${name}`,
      })
    if (
      idleTimeoutMs != null &&
      (!Number.isInteger(idleTimeoutMs) ||
        idleTimeoutMs < MIN_IDLE_TIMEOUT_MS ||
        idleTimeoutMs > MAX_IDLE_TIMEOUT_MS)
    )
      throw DeviceErrors.create('TUNNEL_DEFINITION_INVALID', {
        message: `The idle time of the tunnel ${name} has to be a whole number from ${MIN_IDLE_TIMEOUT_MS} to ${MAX_IDLE_TIMEOUT_MS}`,
      })
  }
}

export function createGroupTunnels<Protocols extends DeviceProtocols>(
  params: CreateGroupTunnelsParams<Protocols>,
): GroupTunnels {
  const { definitions, groupID, localDID, logger, runtime } = params
  const servesAny = Object.values(definitions).some((definition) => definition.serve != null)
  const caughtUp = defer<void>()
  const outgoing = new Map<TunnelEntry, { isOpen: boolean }>()
  let hubView: GroupHub | undefined
  let stopStatus: (() => void) | undefined
  let isConnected = false
  let isSettled = false
  let isClosed = false
  let closing: Promise<void> | undefined
  let isChecking = false

  const hub = (): LogHub => {
    if (hubView == null)
      throw DeviceErrors.create('HUB_UNAVAILABLE', {
        message: 'The group has no hub connection yet',
      })
    return hubView.hub
  }
  const topics = createTunnelTopicOpener({ hub, localDID, logger })
  const context: TunnelContext = {
    localDID,
    runtime,
    logger,
    hub,
    slots: params.slots,
    groupEpoch: params.groupEpoch,
    readHandle: params.readHandle,
    openTopic: topics.open,
    isConnected: () => isConnected,
  }
  const acceptor = createTunnelAcceptor({
    context,
    definitions,
    group: params.group,
    added: () => watchPeers(),
  })
  const incoming = createTunnelIncoming({
    context,
    receive: acceptor.receive,
  })

  const entries = () => [...outgoing.keys(), ...acceptor.entries()]
  const peerCheck = params.scheduler.alarm(() => void checkPeers(), {
    name: 'tunnel peer check',
    keepAlive: true,
  })
  const watchPeers = () => {
    if (peerCheck.isSet || isChecking || isClosed) return
    peerCheck.set(PEER_CHECK_MS)
  }
  const checkPeers = async () => {
    isChecking = true
    await Promise.all(
      entries().map(async (entry) => {
        const peer = entry.session()?.peer
        if (peer == null) return
        try {
          await assertTunnelPeer(context, peer)
        } catch (error) {
          const isLapsed = error instanceof TunnelClosedError && error.detail === 'lapsed'
          entry.end({ error, notify: isLapsed })
        }
      }),
    )
    isChecking = false
    if (entries().length > 0) watchPeers()
  }
  const listen = () => {
    if (!servesAny || hubView == null || !isSettled || isClosed) return
    if (params.isMoving()) incoming.close()
    else incoming.listen()
  }
  const endAll = (end: TunnelEnd) => {
    for (const entry of [...outgoing.keys()]) entry.end(end)
  }
  const shutDown = async (error: unknown) => {
    peerCheck.cancel()
    incoming.close()
    const refusal = params.refusal()
    const detail = DeviceErrors.isDirect(refusal, 'HUB_CHANGING') ? 'hub' : 'stopped'
    const closed = new TunnelClosedError(detail, { cause: error })
    for (const [entry, { isOpen }] of [...outgoing])
      entry.end({ error: isOpen ? closed : refusal, notify: true })
    const sessions = entries()
    acceptor.end({ error: closed, notify: true })
    const limit = new AbortController()
    const timer = setTimeout(() => limit.abort(), SHUTDOWN_TIMEOUT_MS)
    const released = Promise.all(sessions.map((entry) => entry.session()?.closed)).then(() =>
      topics.released(),
    )
    await raceSignal(released, limit.signal).catch(() => {})
    clearTimeout(timer)
    stopStatus?.()
    hubView?.close(error)
  }

  return {
    attach: (source) => {
      if (isClosed || hubView != null || !params.hasHub) return
      hubView = createGroupHub(source)
      isConnected = !('connected' in source) || source.connected !== false
      stopStatus = source.events?.on('status', ({ type }) => {
        if (type === 'connected') isConnected = true
        else if (type === 'disconnected' || type === 'reconnecting') isConnected = false
      })
      listen()
    },
    settled: () => {
      if (isSettled || hubView == null) return
      isSettled = true
      caughtUp.resolve()
      listen()
    },
    moving: listen,
    epochChanged: (changes) => {
      if (isClosed) return
      acceptor.epochChanged(changes)
      for (const entry of [...outgoing.keys()]) entry.epochChanged(changes)
      listen()
    },
    displaced: () => {
      if (isClosed) return
      acceptor.epochChanged(null)
      endAll({ error: new TunnelClosedError('removed'), notify: false })
      listen()
    },
    refresh: () => acceptor.refresh(),
    open: async <Tunnel extends ProtocolDefinition>({
      protocol,
      memberDID,
      signal,
    }: OpenTunnelRequest) => {
      if (!Object.hasOwn(params.allDefinitions ?? definitions, protocol))
        throw DeviceErrors.create('TUNNEL_PROTOCOL_UNKNOWN', {
          message: `Unknown tunnel protocol: ${protocol}`,
        })
      if (!Object.hasOwn(definitions, protocol))
        throw DeviceErrors.create('PROTOCOL_NOT_IN_GROUP', {
          message: `Tunnel not in group: ${protocol}`,
        })
      if (!params.hasHub) throw new NoHubError('A tunnel needs a group with a hub')
      if (isClosed) throw params.refusal()
      if (params.isMoving()) throw new HubChangingError(groupID)
      signal?.throwIfAborted()
      const attempt = openTunnelAttempt({
        context,
        memberDID,
        protocol,
        signal,
        idleTimeoutMs: definitions[protocol]?.idleTimeoutMs,
        caughtUp: caughtUp.promise,
      })
      const state = { isOpen: false }
      outgoing.set(attempt, state)
      void attempt.finished.then(() => outgoing.delete(attempt))
      watchPeers()
      const transport = await attempt.transport
      state.isOpen = true
      return transport as ClientTransportOf<Tunnel>
    },
    close: (error) => {
      if (closing == null) {
        isClosed = true
        closing = shutDown(error)
      }
      return closing
    },
    drained: async () => {
      await closing
      await acceptor.drained()
      await Promise.all([...outgoing.keys()].map((entry) => entry.finished))
    },
  }
}
