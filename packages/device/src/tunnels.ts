import type { ClientTransportOf, ProtocolDefinition } from '@enkaku/protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import type { GroupHandle, LeafChanges } from '@kumiai/mls'
import { defer, raceSignal } from '@sozai/async'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { DeviceGroup, DeviceProtocols } from './device-types.js'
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
  definitions: TunnelDefinitions<Protocols>
  slots: DeviceTunnelSlots
  runtime: Runtime
  logger?: Logger
  group(): DeviceGroup<Protocols>
  groupEpoch(): number | null
  readHandle<T>(fn: (group: GroupHandle) => Promise<T>): Promise<T>
  isMoving(): boolean
}

export function checkTunnelDefinitions<Protocols extends DeviceProtocols>(
  definitions: TunnelDefinitions<Protocols>,
): void {
  for (const [name, { idleTimeoutMs }] of Object.entries(definitions)) {
    if (name.startsWith('device/') || name.startsWith('kumiai/'))
      throw new Error(`Reserved tunnel protocol: ${name}`)
    const { length } = new TextEncoder().encode(name)
    if (length === 0 || length > MAX_PROTOCOL_BYTES)
      throw new Error(`Tunnel protocol names have 1 to ${MAX_PROTOCOL_BYTES} bytes: ${name}`)
    if (
      idleTimeoutMs != null &&
      (!Number.isInteger(idleTimeoutMs) ||
        idleTimeoutMs < MIN_IDLE_TIMEOUT_MS ||
        idleTimeoutMs > MAX_IDLE_TIMEOUT_MS)
    )
      throw new Error(
        `The idle time of the tunnel ${name} has to be a whole number from ${MIN_IDLE_TIMEOUT_MS} to ${MAX_IDLE_TIMEOUT_MS}`,
      )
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
  let failure: { error: unknown } | undefined
  let closing: Promise<void> | undefined
  let checkTimer: ReturnType<typeof setTimeout> | undefined
  let isChecking = false

  const hub = (): LogHub => {
    if (hubView == null) throw new Error('The group has no hub connection yet')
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
  const acceptor = createTunnelAcceptor({ context, definitions, group: params.group })
  const incoming = createTunnelIncoming({
    context,
    receive: (opening) => {
      acceptor.receive(opening)
      watchPeers()
    },
  })

  const entries = () => [...outgoing.keys(), ...acceptor.entries()]
  const watchPeers = () => {
    if (checkTimer != null || isChecking || failure != null) return
    checkTimer = setTimeout(() => void checkPeers(), PEER_CHECK_MS)
  }
  const checkPeers = async () => {
    checkTimer = undefined
    isChecking = true
    await Promise.all(
      entries().map(async (entry) => {
        const peer = entry.session()?.peer
        if (peer == null) return
        try {
          await assertTunnelPeer(context, peer)
        } catch (error) {
          const isLapsed = error instanceof TunnelClosedError && error.reason === 'lapsed'
          entry.end({ error, notify: isLapsed })
        }
      }),
    )
    isChecking = false
    if (entries().length > 0) watchPeers()
  }
  const listen = () => {
    if (!servesAny || hubView == null || !isSettled || failure != null) return
    if (params.isMoving()) incoming.close()
    else incoming.listen()
  }
  const endAll = (end: TunnelEnd) => {
    for (const entry of [...outgoing.keys()]) entry.end(end)
  }
  const shutDown = async (error: unknown) => {
    clearTimeout(checkTimer)
    incoming.close()
    const reason = error instanceof HubChangingError ? 'hub' : 'stopped'
    const closed = new TunnelClosedError(reason, { cause: error })
    for (const [entry, { isOpen }] of [...outgoing])
      entry.end({ error: isOpen ? closed : error, notify: true })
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
      if (failure != null || hubView != null || !params.hasHub) return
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
      if (failure != null) return
      acceptor.epochChanged(changes)
      for (const entry of [...outgoing.keys()]) entry.epochChanged(changes)
      listen()
    },
    displaced: () => {
      if (failure != null) return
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
      if (!Object.hasOwn(definitions, protocol))
        throw new Error(`Unknown tunnel protocol: ${protocol}`)
      if (!params.hasHub) throw new NoHubError('A tunnel needs a group with a hub')
      if (failure != null) throw failure.error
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
        failure = { error }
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
