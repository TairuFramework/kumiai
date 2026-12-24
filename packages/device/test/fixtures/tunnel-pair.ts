import type { LogHub } from '@kumiai/hub-tunnel'
import type { GroupHandle } from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { vi } from 'vitest'

import {
  type CreateTunnelSessionParams,
  createTunnelSession,
  type DeviceTunnelSession,
} from '../../src/tunnel-session.js'
import { openTunnelTopic } from '../../src/tunnel-topic.js'
import { createTunnelHub, type TunnelHub } from './tunnel-hub.js'
import { agreeTunnelKeys } from './tunnel-keys.js'

type SideParams = Partial<Omit<CreateTunnelSessionParams, 'role' | 'keys'>>
export type TunnelPairParams = {
  hub?: TunnelHub
  opener?: SideParams
  acceptor?: SideParams
  serve?: boolean
}
export type TunnelSide = {
  did: string
  session: DeviceTunnelSession
  frames: Array<Uint8Array>
  seal(plaintext: Uint8Array): Uint8Array
  release: ReturnType<typeof vi.fn<() => Promise<void>>>
  state: { closed: boolean; error?: unknown; end?: string }
}

type CreateSideParams = {
  hub: LogHub
  did: string
  keys: CreateTunnelSessionParams['keys']
  role: CreateTunnelSessionParams['role']
  params?: SideParams
}
function createSide({ hub, did, keys, role, params }: CreateSideParams): TunnelSide {
  const frames: Array<Uint8Array> = []
  const release = vi.fn(async () => {
    await topic.release()
  })
  const session = createTunnelSession({
    role,
    keys,
    hub,
    localDID: did,
    runtime: createRuntime(),
    isConnected: () => true,
    release,
    ...params,
  })
  const topic = openTunnelTopic({
    hub,
    localDID: did,
    topicID: keys.receiveTopicID,
    onMessage: (message) => {
      frames.push(message.payload)
      session.receive(message.payload)
    },
    onFailed: (error) => session.close({ kind: 'error', error, notify: false }),
  })
  const state: TunnelSide['state'] = { closed: false }
  void session.closed.then(() => {
    state.closed = true
  })
  void session.ended.then((end) => {
    state.end = end
  })
  return { did, session, frames, release, state, seal: (plaintext) => keys.seal(plaintext).frame }
}

export async function createTunnelPair(
  [alice, bob]: Array<GroupHandle>,
  { hub = createTunnelHub(), serve = true, ...params }: TunnelPairParams = {},
) {
  if (alice == null || bob == null) throw new Error('Missing handles')
  const fake = vi.isFakeTimers()
  if (fake) vi.useRealTimers()
  const keys = await agreeTunnelKeys(alice, bob)
  if (fake) vi.useFakeTimers()
  const acceptor = createSide({
    hub: hub.connect(bob.credential.id),
    did: bob.credential.id,
    keys: keys.acceptor,
    role: 'acceptor',
    params: {
      onConfirmed: () => {
        if (serve) void acceptor.session.confirm().catch(() => {})
      },
      ...params.acceptor,
    },
  })
  const opener = createSide({
    hub: hub.connect(alice.credential.id),
    did: alice.credential.id,
    keys: keys.opener,
    role: 'opener',
    params: params.opener,
  })
  await vi.waitFor(() => {
    if (hub.topics(opener.did).length === 0 || hub.topics(acceptor.did).length === 0)
      throw new Error('Topics are not ready')
  })
  return { hub, opener, acceptor, topics: keys }
}
export type TunnelPair = Awaited<ReturnType<typeof createTunnelPair>>

export const outcome = async (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 'done',
    (error: unknown) => error,
  )
