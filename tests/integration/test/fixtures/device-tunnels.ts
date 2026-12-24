import { Client } from '@enkaku/client'
import type { ProtocolDefinition } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import {
  createDevice,
  type DeviceGroup,
  type DeviceProtocols,
  type DeviceStorage,
  type TunnelAcceptParams,
  type TunnelDefinition,
} from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { AuthorizeRequest } from '@kumiai/hub-server'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { toB64 } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, vi } from 'vitest'

import { wireFixture } from './delegated-recovery.js'
import { deviceIdentity } from './device.js'

export const hubURL = 'https://hub.example/'
export const groupProtocols = {
  app: {
    note: {
      type: 'event',
      retain: 'log',
      data: {
        type: 'object',
        properties: { value: { type: 'number' } },
        required: ['value'],
        additionalProperties: false,
      },
    },
  },
} as const satisfies DeviceProtocols
export type GroupProtocols = typeof groupProtocols

export const filesProtocol = {
  'files/size': {
    type: 'request',
    param: { type: 'string' },
    result: { type: 'number' },
  },
  'files/watch': {
    type: 'stream',
    param: { type: 'number' },
    receive: { type: 'number' },
    result: { type: 'string' },
  },
  'files/echo': {
    type: 'channel',
    param: { type: 'number' },
    send: { type: 'string' },
    receive: { type: 'string' },
    result: { type: 'number' },
  },
} as const satisfies ProtocolDefinition
export type FilesProtocol = typeof filesProtocol
export const chatProtocol = {
  'chat/greet': { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
} as const satisfies ProtocolDefinition
export type ChatProtocol = typeof chatProtocol

const controllerKey = hubKeyPairFromSeed(new Uint8Array(32).fill(91))

export type HubCounts = { subscribe: number; unsubscribe: number; publish: number }
export type TeamParams = {
  cleanup: Array<() => Promise<unknown>>
  anchored: boolean
  count?: number
  isPaced?: boolean
  adminStorage?: DeviceStorage<MemoryScope>
  accept?(params: TunnelAcceptParams<GroupProtocols>): boolean | Promise<boolean>
}

export async function createTunnelTeam({
  cleanup,
  anchored,
  count = 2,
  isPaced = true,
  adminStorage,
  accept,
}: TeamParams) {
  const policy = {
    allows: (request: AuthorizeRequest): boolean => {
      if (!anchored) return true
      if (request.action === 'publish') return request.retain === 'mailbox'
      return request.action !== 'topic/fetch'
    },
  }
  const requests: Array<AuthorizeRequest> = []
  const watch = { next: async (_value: number): Promise<void> => {} }
  const wire = wireFixture(cleanup, {
    chains: anchored,
    authorize: (request) => {
      requests.push(request)
      return policy.allows(request)
    },
  })
  const files: TunnelDefinition<GroupProtocols, FilesProtocol> = {
    accept,
    serve: ({ transport }) =>
      serve<FilesProtocol>({
        transport,
        protocol: filesProtocol,
        requireAuth: false,
        handlers: {
          'files/size': ({ param }) => param.length,
          'files/watch': async ({ param, writable }) => {
            const writer = writable.getWriter()
            for (let value = 0; value < param; value++) {
              await watch.next(value)
              await writer.write(value)
            }
            return 'watched'
          },
          'files/echo': async ({ param, readable, writable }) => {
            const reader = readable.getReader()
            const writer = writable.getWriter()
            for (let index = 0; index < param; index++) {
              const { value } = await reader.read()
              if (value != null) await writer.write(value.toUpperCase())
            }
            return param
          },
        },
      }),
  }
  const chat: TunnelDefinition<GroupProtocols, ChatProtocol> = {
    serve: ({ transport, memberDID }) =>
      serve<ChatProtocol>({
        transport,
        protocol: chatProtocol,
        requireAuth: false,
        handlers: { 'chat/greet': ({ param }) => `${param} ${memberDID}` },
      }),
  }
  const createMember = async (storage?: DeviceStorage<MemoryScope>) => {
    const identity = await deviceIdentity()
    const received: Array<number> = []
    const connection = isPaced ? undefined : wire.connect(identity)
    const device = await createDevice({
      identity,
      storage: storage ?? (await createMemoryDeviceWorld().open()),
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: groupProtocols,
      handlers: () => ({
        app: {
          note: async ({ data }) => {
            received.push(data.value)
          },
        },
      }),
      tunnels: { files, chat },
      ...(connection == null
        ? { createHubTransport: () => wire.openTransport() }
        : { hubs: { acquire: () => connection.adapter } }),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: controllerKey.publicKey }),
        signController: async () => null,
      },
    })
    cleanup.push(() => device.dispose())
    return { device, identity, received }
  }
  const first = await createMember(adminStorage)
  const admin = await first.device.createGroup({ hub: hubURL, anchored })
  const members = [{ ...first, group: admin }]
  const isCurrent = async () => {
    const epochs = await Promise.all(
      members.map(async ({ group }) => (await group.snapshot()).epoch),
    )
    expect(new Set(epochs).size).toBe(1)
    for (const { group } of members)
      expect(group.health()).toMatchObject({ activation: 'active', running: true })
  }
  const current = () => vi.waitFor(isCurrent, { timeout: 60_000 })
  const add = async () => {
    const member = await createMember()
    const { request } = await member.device.prepareJoin()
    const group = await member.device.join(await admin.invite(request))
    members.push({ ...member, group })
    await current()
    return { ...member, group }
  }
  while (members.length < count) await add()
  await current()
  const at = (index: number) => {
    const member = members[index]
    if (member == null) throw new Error('Missing member')
    return member
  }
  const counts = (did: string): HubCounts => {
    const messages = wire.publicationAttempts
      .filter(({ senderDID, retain }) => senderDID === did && retain !== 'log')
      .map(({ payload }) => toB64(payload))
    return {
      subscribe: requests.filter((request) => request.action === 'subscribe' && request.did === did)
        .length,
      unsubscribe: wire.unsubscriptions.filter(({ subscriberDID }) => subscriberDID === did).length,
      publish: new Set(messages).size,
    }
  }
  const closedTopics = (did: string) =>
    wire.unsubscriptions.filter(
      ({ subscriberDID, topicID }) =>
        subscriberDID === did &&
        requests.some(
          (request) =>
            request.action === 'subscribe' && request.did === did && request.topicID === topicID,
        ),
    ).length
  return {
    wire,
    policy,
    watch,
    admin,
    add,
    at,
    current,
    counts,
    closedTopics,
    resetCounts: () => {
      requests.length = 0
      wire.unsubscriptions.length = 0
      wire.publicationAttempts.length = 0
    },
    connect: async (from: number, to: number) =>
      new Client<FilesProtocol>({
        transport: await at(from).group.tunnel<FilesProtocol>({
          protocol: 'files',
          memberDID: at(to).device.did,
        }),
      }),
  }
}
export type TunnelTeam = Awaited<ReturnType<typeof createTunnelTeam>>
export type TunnelGroup = DeviceGroup<GroupProtocols>
