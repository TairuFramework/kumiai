import type { TransportType } from '@enkaku/transport'
import { raceSignal } from '@sozai/async'
import type { Logger } from '@sozai/log'

import { DeviceErrors } from './error-registry.js'
import { UNREAD_TIMEOUT_MS } from './tunnel-limits.js'
import type { DeviceTunnelSession } from './tunnel-session.js'
import type { TunnelServer } from './tunnel-types.js'

export type ServeTunnelParams = {
  session: DeviceTunnelSession
  signal: AbortSignal
  logger?: Logger
  serve(transport: TransportType<unknown, unknown>): TunnelServer
}

function startServer({ session, serve }: ServeTunnelParams): TunnelServer {
  const server: unknown = serve(session.transport)
  if (
    server == null ||
    typeof server !== 'object' ||
    !('dispose' in server) ||
    typeof server.dispose !== 'function'
  )
    throw DeviceErrors.create('TUNNEL_SERVER_INVALID', {
      message: 'A tunnel has to be served by an object with dispose()',
    })
  return server as TunnelServer
}

async function readRemaining(session: DeviceTunnelSession, signal: AbortSignal): Promise<void> {
  const limit = new AbortController()
  const timer = setTimeout(() => limit.abort(), UNREAD_TIMEOUT_MS)
  await raceSignal(session.read, AbortSignal.any([signal, limit.signal])).catch(() => {})
  clearTimeout(timer)
}

export async function serveTunnel(params: ServeTunnelParams): Promise<void> {
  const { session, signal, logger } = params
  let server: TunnelServer
  try {
    server = startServer(params)
  } catch (error) {
    logger?.warn('A tunnel could not be served', { error })
    session.close({ kind: 'error', error, notify: true })
    await session.closed
    return
  }
  void session.confirm().catch(() => {})
  if ((await session.ended) === 'remote') await readRemaining(session, signal)
  try {
    await server.dispose()
  } catch (error) {
    logger?.warn('A tunnel server failed to stop', { error })
  }
  await session.closed
}
