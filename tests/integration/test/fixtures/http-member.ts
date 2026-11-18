import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { serve } from '@enkaku/server'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { createBufferedPeerHubView } from '@kumiai/hub-client'
import { createEncryptedHubTunnelTransport } from '@kumiai/hub-tunnel'
import {
  createGroup as createMLSGroup,
  decodeKeyPackage,
  type Invite,
  readMessageAAD,
  readMessageEpoch,
} from '@kumiai/mls'
import {
  createKeyPackagePool,
  createLastResortProvisioner,
  judgeWelcomeAdmission,
  openWelcome,
} from '@kumiai/mls-hub'
import {
  type AtRestCodec,
  createBufferedEpochInspection,
  createCheckpointService,
  createControlAdoptionPort,
  createControlBuildPort,
  createControlValidationPort,
  createGroupCrypto,
  createGroupHandleRegistry,
  createGroupSafety,
  createHandlerCompletion,
  createLedgerEntrySlot,
  createRecoveryContinuationPort,
  createRegistryAppPublication,
  createRegistryGroupMLS,
  createRegistryPeer,
  type GroupHandleRegistry,
  type GroupKey,
  type GroupSafety,
  GroupUnavailableError,
  groupDurableVersion,
  type MemoryStoreRows,
  MLSEncryptor,
  type RegistryPeer,
} from '@kumiai/mls-rpc'
import {
  createIncarnationStores,
  createMemoryDevicePersistence,
  createMemoryPackageStores,
  createMemoryTransaction,
  memoryFaults,
} from '@kumiai/mls-rpc/testing'
import {
  bindDurableClock,
  type ControlStore,
  type GroupCrypto,
  type GroupPeer,
  RETAINED_EPOCHS_DEFAULT,
  type ReceiveLaneEnded,
} from '@kumiai/rpc'
import { toPromise } from '@sozai/async'

import { createDeterministicAtRestCodec } from '../../../../packages/mls-rpc/test/fixtures/at-rest.js'
import type { HttpHub } from './http-hub.js'
import { storedPendingDrain } from './pending-drain.js'
import { createVersionedGroupPeer as createGroupPeer } from './versioned-peer.js'

type Received = { id: string; text: string; epoch: number; incarnation: number; senderDID: string }
type OutboxEvent = { kind: 'accepted' | 'published' | 'failed'; topicID?: string }
const tunnelProtocol = {
  echo: { type: 'request', param: { type: 'string' }, result: { type: 'string' } },
} as const
type TunnelProtocol = typeof tunnelProtocol
type TunnelClientMessage = AnyClientMessageOf<TunnelProtocol>
type TunnelServerMessage = AnyServerMessageOf<TunnelProtocol>
type HttpTunnel = {
  client: Client<TunnelProtocol>
  closeCounts(): Array<number>
  dispose(): Promise<void>
}
export type HttpMember = {
  identity: OwnIdentity
  registry: GroupHandleRegistry
  safety: GroupSafety
  createGroup(groupID: string): Promise<GroupKey>
  invite(groupID: string, invitee: HttpMember): Promise<void>
  acceptWelcomes(): Promise<Array<GroupKey>>
  start(groupID: string): Promise<RegistryPeer>
  tunnel(groupID: string, peer: HttpMember): Promise<HttpTunnel>
  receiveEnded(groupID: string): Array<ReceiveLaneEnded>
  send(groupID: string, text: string, id?: string): Promise<void>
  sendEphemeral(groupID: string, text: string, id?: string): Promise<void>
  rotate(groupID: string): Promise<void>
  received(groupID: string): Array<Received>
  outboxEvents(groupID: string): Promise<Array<OutboxEvent>>
  outboxEntries(groupID: string): Promise<Array<{ seq: number; status: string }>>
  controlStore(key: GroupKey): ControlStore
  rows(): MemoryStoreRows
  dropPublishResponses(): void
  loseState(groupID: string): void
  dispose(): Promise<void>
}

const messageData = {
  type: 'object',
  properties: { id: { type: 'string' }, text: { type: 'string' } },
  required: ['id', 'text'],
  additionalProperties: false,
} as const
const protocols = {
  chat: {
    posted: {
      type: 'event',
      retain: 'log',
      data: messageData,
    },
    typing: { type: 'event', retain: 'ephemeral', data: messageData },
  },
} as const

type Mailbox = { topicID: string; invites: Map<string, Invite> }
// The app carries Invite objects out of band; the spec defines no Invite wire format.
const mailboxes = new WeakMap<HttpMember, Mailbox>()
function topic(label: string): string {
  return createHash('sha256').update(label).digest('base64url')
}

export async function createHttpMember(params: {
  hub: HttpHub
  name: string
  identity?: OwnIdentity
  atRest?: AtRestCodec
  rows?: MemoryStoreRows
  beforePosted?: (message: Received) => Promise<void>
}): Promise<HttpMember> {
  const identity = params.identity ?? randomIdentity()
  const atRest =
    params.atRest ?? createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(13) })
  const db = createMemoryTransaction({ rows: params.rows ?? {} })
  const providerID = params.name
  const device = createMemoryDevicePersistence({ db, atRest, providerID, ownerDID: identity.id })
  let losePublishResponses = false
  const connection = params.hub.connect(identity, {
    fetch: async (input, options) => {
      const response = await globalThis.fetch(input, options)
      if (losePublishResponses && response.ok && typeof options?.body === 'string') {
        const message = JSON.parse(options.body)
        if (message.payload.prc === 'hub/v1/publish') {
          // Consume the real response only after the hub has stored the request.
          await response.arrayBuffer()
          throw new Error('HTTP publication response lost')
        }
      }
      return response
    },
  })
  const entrySlot = createLedgerEntrySlot()
  const options = {
    keyRetention: { retainKeysForGenerations: 1000, maximumForwardRatchetSteps: 1000 },
    resolveLedgerEntries: entrySlot.resolve,
  }
  const recovery = { identity, options }
  const ordinary = createMemoryPackageStores({ device, sourceID: 'ordinary' }).ordinary
  const lastResortStore = createMemoryPackageStores({ device, sourceID: 'fallback' }).lastResort
  const pool = createKeyPackagePool({
    sourceID: 'ordinary',
    identity,
    client: connection.client,
    store: ordinary,
    options,
    target: 1,
    lowWater: 1,
  })
  const lastResort = createLastResortProvisioner({
    sourceID: 'fallback',
    identity,
    client: connection.client,
    store: lastResortStore,
    options,
  })
  const participant = { providerID, ownerDID: identity.id }
  const deliveryStorage = new AsyncLocalStorage<object>()
  const openedDeliveryContext = {
    run: <T>(token: object, fn: () => T): T => deliveryStorage.run(token, fn),
    get: () => deliveryStorage.getStore(),
  }
  const registry = createGroupHandleRegistry({
    providerID,
    persistence: device,
    recovery,
    openedDeliveryContext,
    packages: {
      ...participant,
      sources: [
        { ...pool, ...participant },
        { ...lastResort, ...participant },
      ],
      stores: [
        { ...participant, sourceID: pool.sourceID, kind: 'ordinary', store: ordinary },
        {
          ...participant,
          sourceID: lastResort.sourceID,
          kind: 'last-resort',
          store: lastResortStore,
        },
      ],
      async rotateAvailability() {
        await pool.ensureStocked().value
        await lastResort.ensureProvisioned().value
      },
      async cleanup() {
        return 'unsupported'
      },
    },
  })
  const peers = new Map<string, Promise<RegistryPeer>>()
  const owners = new Set<RegistryPeer>()
  const tunnels = new Set<HttpTunnel>()
  const receiveEnded = new Map<string, Array<ReceiveLaneEnded>>()
  const safetyServices = new Map<string, GroupSafety>()
  const messages = new Map<string, Array<Received>>()
  const invitations = new Map<string, { invite: Invite; mailbox: Mailbox }>()
  const mailbox: Mailbox = { topicID: topic(`welcome:${identity.id}`), invites: new Map() }
  const targetFor = (groupID: string) => ({
    targetID: params.hub.serverDID,
    topicID: topic(`commit:${groupID}`),
  })

  async function safetyFor(key: GroupKey): Promise<GroupSafety> {
    let service = safetyServices.get(key.groupID)
    if (service == null) {
      const target = targetFor(key.groupID)
      const mls = await createRegistryGroupMLS({
        registry,
        key,
        recovery,
        target,
        identity,
        entrySlot,
      })
      service = createGroupSafety({
        registry,
        persistence: device.groups,
        mls,
        resolveTarget: async () => ({
          id: target.targetID,
          commitTopicID: target.topicID,
          hub: connection,
        }),
      })
      safetyServices.set(key.groupID, service)
    }
    return service
  }
  const safety: GroupSafety = {
    status: async (key) => (await safetyFor(key)).status(key),
    epochAuthenticator: async (key) => (await safetyFor(key)).epochAuthenticator(key),
    reportFork: async (key, evidence) => (await safetyFor(key)).reportFork(key, evidence),
    clearHold: async (key) => (await safetyFor(key)).clearHold(key),
    recover: async (key, choice) => (await safetyFor(key)).recover(key, choice),
    events: async (key) => (await safetyFor(key)).events(key),
    ackEvent: async (key, id) => (await safetyFor(key)).ackEvent(key, id),
    clearTombstone: async (groupID) => {
      const access = await registry.access(groupID)
      await (await safetyFor(access.key)).clearTombstone(groupID)
    },
  }

  async function keyFor(groupID: string): Promise<GroupKey> {
    const lifetime = await device.groups.load(groupID)
    if (lifetime?.activeIncarnation == null) throw new Error(`No active incarnation for ${groupID}`)
    return { groupID, incarnation: lifetime.activeIncarnation }
  }

  async function initialize(groupID: string): Promise<RegistryPeer> {
    const key = await keyFor(groupID)
    const target = targetFor(groupID)
    const owner = await createRegistryPeer({
      registry,
      key,
      recovery,
      target,
      onReceiveEnded: (ended) => {
        const notices = receiveEnded.get(groupID) ?? []
        notices.push(ended)
        receiveEnded.set(groupID, notices)
      },
      openedDeliveryContext,
      continuation: createRecoveryContinuationPort({ registry, persistence: device.groups }),
      createMLS: (current, _onConfirmedRecovery, context) =>
        createRegistryGroupMLS({
          registry,
          key: current,
          recovery,
          target: context.target,
          manualRecovery: context.manualRecovery,
          identity,
          entrySlot,
        }),
      createPeer: async (current, peerOptions) => {
        const access = peerOptions.recoveryOnly ? null : await registry.access(current.groupID)
        if (access != null && access.key.incarnation !== current.incarnation)
          throw new Error('Peer incarnation changed')
        const ports = device.groups.ports(current)
        const hub = peerOptions.hub ?? connection
        const control = peerOptions.control ?? ports.control
        const build =
          access == null
            ? null
            : createControlBuildPort({
                access,
                control,
                now: Date.now,
                newID: () => crypto.randomUUID(),
                resolveBuild: async (operation) => {
                  if (operation.kind === 'rotation') return { kind: 'rotation' }
                  const invitation = invitations.get(operation.id)
                  if (invitation == null) throw new Error(`Unknown invite ${operation.id}`)
                  const fetched = await connection.client.fetchKeyPackages({
                    did: invitation.invite.recipientDID,
                    count: 1,
                  })
                  const encoded = fetched.keyPackages[0]
                  const keyPackage = encoded == null ? null : decodeKeyPackage(encoded)
                  if (keyPackage == null) throw new Error('No valid HTTP key package')
                  return { kind: 'invite', keyPackage, invite: invitation.invite }
                },
              })
        const clock = groupDurableVersion(device.groups, current.groupID)
        const unavailable = bindDurableClock(clock, async (): Promise<never> => {
          throw new GroupUnavailableError({ reason: 'state-unreadable' })
        })
        const groupCrypto: GroupCrypto =
          access == null
            ? bindDurableClock(clock, {
                durableClock: clock,
                keyRetention: RETAINED_EPOCHS_DEFAULT,
                epoch: () => peerOptions.mls.sendAdmission().epoch,
                exportSecret: unavailable,
                wrap: unavailable,
                unwrap: unavailable,
                sealEntries: unavailable,
                openEntries: unavailable,
                frameAAD: readMessageAAD,
                frameEpoch: (bytes) => {
                  const epoch = readMessageEpoch(bytes)
                  return epoch == null ? null : Number(epoch)
                },
                pending: bindDurableClock(clock, {
                  ...storedPendingDrain(device.groups, current),
                  list: () =>
                    db.transact({ groupID: current.groupID, devicePackages: false }, async (tx) =>
                      createIncarnationStores({ tx, key: current, atRest }).pending.list(),
                    ),
                  complete: (id: string) => peerOptions.completion.complete([id]),
                }),
              })
            : createGroupCrypto({ access })
        return createGroupPeer({
          ...peerOptions,
          openedDeliveryContext,
          hub,
          localDID: identity.id,
          protocols,
          handlers: {
            chat: {
              posted: async ({ data, message, epoch, incarnation }) => {
                if (!('iss' in message.payload) || typeof message.payload.iss !== 'string') {
                  throw new Error('Missing authenticated sender')
                }
                const { id, text } = data
                const entry = { id, text, epoch, incarnation, senderDID: message.payload.iss }
                await params.beforePosted?.(entry)
                const received = messages.get(current.groupID) ?? []
                if (!received.some((entry) => entry.id === id)) {
                  received.push(entry)
                  messages.set(current.groupID, received)
                }
              },
              typing: ({ data, message, epoch, incarnation }) => {
                if (!('iss' in message.payload) || typeof message.payload.iss !== 'string') {
                  throw new Error('Missing authenticated sender')
                }
                const received = messages.get(current.groupID) ?? []
                if (!received.some((entry) => entry.id === data.id)) {
                  received.push({ ...data, epoch, incarnation, senderDID: message.payload.iss })
                  messages.set(current.groupID, received)
                }
              },
            },
          },
          crypto: groupCrypto,
          checkpoints:
            access == null
              ? peerOptions.checkpoints
              : createCheckpointService({ registry, key: current, identity }),
          completion: createHandlerCompletion({ persistence: device.groups, key: current }),
          control,
          prepareBuild: build?.prepareBuild ?? unavailable,
          validation:
            access == null
              ? { restoreValidation: unavailable }
              : createControlValidationPort({ access, identity, options }),
          adopt:
            access == null ? unavailable : createControlAdoptionPort({ access, control }).adopt,
          readEvidence: () => device.groups.readEvidence(current),
          anchorStore: ports.anchor,
          appCursorStore: ports.cursor,
          appOutbox: ports.outbox,
          appPublication:
            access == null
              ? bindDurableClock(clock, {
                  assertRoot() {
                    throw new GroupUnavailableError({ reason: 'state-unreadable' })
                  },
                  prepare: unavailable,
                  snapshot: unavailable,
                })
              : createRegistryAppPublication(access),
          appOutboxLimit: 128,
          deliverWelcome: async (obligation) => {
            const invitation = invitations.get(obligation.opID)
            if (invitation == null) throw new Error(`Missing invite for ${obligation.opID}`)
            await connection.publish({
              senderDID: identity.id,
              topicID: invitation.mailbox.topicID,
              payload: obligation.welcome,
              retain: 'mailbox',
            })
          },
        })
      },
    })
    owners.add(owner)
    try {
      if (shuttingDown) owner.dispose()
      await owner.ready
      return owner
    } catch (error) {
      try {
        owner.dispose()
        await owner.drained()
      } catch (cleanupError) {
        if (cleanupError !== error)
          // biome-ignore lint/style/useErrorCause: AggregateError forwards cause in its third argument.
          throw new AggregateError(
            [error, cleanupError],
            'HTTP owner initialization cleanup failed',
            { cause: error },
          )
      } finally {
        owners.delete(owner)
      }
      throw error
    }
  }

  let shuttingDown = false
  let disposal: Promise<void> | undefined
  function start(groupID: string): Promise<RegistryPeer> {
    if (shuttingDown) return Promise.reject(new Error('HTTP member is disposed'))
    const existing = peers.get(groupID)
    if (existing != null) return existing
    const initialization = toPromise(() => initialize(groupID))
    peers.set(groupID, initialization)
    void initialization.catch(() => {
      if (peers.get(groupID) === initialization) peers.delete(groupID)
    })
    return initialization
  }
  const member: HttpMember = {
    identity,
    registry,
    safety,
    async createGroup(groupID) {
      const { group } = await createMLSGroup({ identity, groupID, ...options })
      const key = await registry.seed(group, { packageUse: null })
      return key
    },
    async invite(groupID, invitee) {
      const destination = mailboxes.get(invitee)
      if (destination == null) throw new Error('Unknown HTTP invitee')
      const access = await registry.access(groupID)
      const { invite } = await access.createInvite({
        recipientDID: invitee.identity.id,
        permission: 'member',
      })
      const id = crypto.randomUUID()
      invitations.set(id, { invite, mailbox: destination })
      destination.invites.set(id, invite)
      const owner = await start(groupID)
      const peer = owner.peer()
      if (peer == null) throw new Error('Inviter peer unavailable')
      await peer.commit({ id, kind: 'invite', revokes: false, body: new Uint8Array() })
    },
    async acceptWelcomes() {
      const joined: Array<GroupKey> = []
      if (mailbox.invites.size === 0) return joined
      const incoming = connection.receive({ subscriberDID: identity.id })
      const iterator = incoming[Symbol.asyncIterator]()
      try {
        for (const [id, invite] of mailbox.invites) {
          const frame = await iterator.next()
          if (frame.done || frame.value.topicID !== mailbox.topicID)
            throw new Error('Missing HTTP Welcome')
          const opened = await openWelcome([pool, lastResort], {
            identity,
            invite,
            welcome: frame.value.payload,
            options,
          })
          if ('joined' in opened) {
            const group = opened.joined.group
            const lifetime = await device.groups.load(group.groupID)
            const heldKey =
              lifetime?.activeIncarnation == null
                ? null
                : { groupID: group.groupID, incarnation: lifetime.activeIncarnation }
            const heldState = heldKey == null ? null : await device.groups.loadState(heldKey)
            const trust = await device.groups.loadTrust(group.groupID)
            const status = heldKey == null ? null : await safety.status(heldKey)
            const admission = judgeWelcomeAdmission({
              held:
                heldKey == null
                  ? null
                  : {
                      incarnation: heldKey.incarnation,
                      epoch: heldState == null || heldState.deleted ? null : heldState.epoch,
                      deleted: heldState?.deleted ?? false,
                      forkHalted: status?.hold === 'fork-halted',
                    },
              spentEpochAuthenticators: trust?.spentEpochAuthenticators ?? [],
              welcome: {
                epoch: Number(group.epoch),
                epochAuthenticator: group.state.keySchedule.epochAuthenticator,
              },
            })
            // Host policy: defer mailbox ACKs on refusal, preserving the invitation for retry.
            if (admission === 'refused') continue
            if (admission === 'join' || admission === 'replace') {
              joined.push(
                await registry.seed(group, {
                  packageUse: opened.packageUse,
                  replace: admission === 'replace',
                }),
              )
            }
          }
          if (incoming.ack == null) throw new Error('HTTP mailbox has no acknowledgement')
          await incoming.ack(frame.value.sequenceID)
          mailbox.invites.delete(id)
        }
      } finally {
        incoming.return?.()
      }
      return joined
    },
    start,
    async tunnel(groupID, peer) {
      const sessionID = crypto.randomUUID()
      const replies = topic(`tunnel-replies:${sessionID}`)
      const requests = topic(`tunnel-requests:${sessionID}`)
      async function side<R, W>(
        local: HttpMember,
        remote: HttpMember,
        role: 'dialer' | 'listener',
        sendTopicID: string,
        receiveTopicID: string,
      ) {
        const owner = await local.start(groupID)
        const active = owner.peer()
        if (active == null) throw new Error('Tunnel peer unavailable')
        const access = await local.registry.access(groupID)
        const mailbox = active.mailbox
        const view = createBufferedPeerHubView({
          hub: mailbox,
          peerDID: remote.identity.id,
          groupID,
          epochs: createBufferedEpochInspection(access.runtime),
        })
        const encryptor = new MLSEncryptor({
          access,
          sourceWire: await local.registry.sourceWire(access.key),
          peerDID: remote.identity.id,
          role,
        })
        const transport = createEncryptedHubTunnelTransport<R, W>({
          hub: encryptor.trackPublish(view),
          encryptor,
          groupID,
          sessionID,
          localDID: local.identity.id,
          sendTopicID,
          receiveTopicID,
        })
        let closes = 0
        const unwatch = encryptor.watchPeerRemoval(() => {
          closes++
          return transport.dispose()
        })
        const subscription = { subscriberDID: local.identity.id, topicID: receiveTopicID }
        await view.subscribe(subscription)
        return {
          transport,
          closeCount: () => closes,
          async dispose() {
            await transport.dispose()
            unwatch()
            encryptor.clear()
            view.dispose()
            await mailbox.unsubscribe?.(subscription)
          },
        }
      }
      const local = await side<TunnelServerMessage, TunnelClientMessage>(
        member,
        peer,
        'dialer',
        requests,
        replies,
      )
      const remote = await side<TunnelClientMessage, TunnelServerMessage>(
        peer,
        member,
        'listener',
        replies,
        requests,
      )
      const server = serve<TunnelProtocol>({
        transport: remote.transport,
        requireAuth: false,
        handlers: { echo: ({ param }) => param },
      })
      const client = new Client<TunnelProtocol>({ transport: local.transport })
      let disposal: Promise<void> | undefined
      const tunnel: HttpTunnel = {
        client,
        closeCounts: () => [local.closeCount(), remote.closeCount()],
        dispose() {
          disposal ??= (async () => {
            await local.dispose()
            await remote.dispose()
            await client.dispose()
            await server.dispose()
            tunnels.delete(tunnel)
          })()
          return disposal
        },
      }
      tunnels.add(tunnel)
      return tunnel
    },
    receiveEnded: (groupID) => [...(receiveEnded.get(groupID) ?? [])],
    async send(groupID, text, id = crypto.randomUUID()) {
      const peer = (await start(groupID)).peer() as GroupPeer<typeof protocols> | null
      if (peer == null) throw new Error('Sender peer unavailable')
      await peer.protocol('chat').dispatch('posted', { data: { id, text } })
    },
    async sendEphemeral(groupID, text, id = crypto.randomUUID()) {
      const peer = (await start(groupID)).peer() as GroupPeer<typeof protocols> | null
      if (peer == null) throw new Error('Sender peer unavailable')
      await peer.protocol('chat').dispatch('typing', { data: { id, text } })
    },
    async rotate(groupID) {
      const peer = (await start(groupID)).peer()
      if (peer == null) throw new Error('Rotating peer unavailable')
      await peer.commit({
        id: crypto.randomUUID(),
        kind: 'rotation',
        revokes: false,
        body: new Uint8Array(),
      })
    },
    received: (groupID) => structuredClone(messages.get(groupID) ?? []),
    async outboxEvents(groupID) {
      const events = await device.groups.ports(await keyFor(groupID)).outbox.events()
      return events.map((event) =>
        event.kind === 'published'
          ? { kind: event.kind, topicID: event.occurrence.topicID }
          : { kind: event.kind },
      )
    },
    async outboxEntries(groupID) {
      return (await device.groups.ports(await keyFor(groupID)).outbox.list()).map(
        ({ seq, status }) => ({ seq, status }),
      )
    },
    controlStore: (key) => device.groups.ports(key).control,
    rows: () => db.snapshot(),
    dropPublishResponses() {
      losePublishResponses = true
    },
    loseState(groupID) {
      if (!shuttingDown) throw new Error('Dispose the HTTP member before losing its state')
      const keys = [...(db.snapshot().state?.keys() ?? [])]
        .filter((key) => JSON.parse(key)[0] === groupID)
        .sort((left, right) => JSON.parse(right)[1] - JSON.parse(left)[1])
      const key = keys[0]
      if (key == null) throw new Error(`No sealed state for ${groupID}`)
      memoryFaults(db).forceCommittedRow('state', key, undefined)
    },
    dispose() {
      if (disposal != null) return disposal
      shuttingDown = true
      const failures = new Set<unknown>()
      for (const owner of owners) {
        try {
          owner.dispose()
        } catch (error) {
          failures.add(error)
        }
      }
      disposal = (async () => {
        const initialized = await Promise.allSettled(peers.values())
        const drained = await Promise.allSettled([...owners].map(async (owner) => owner.drained()))
        const closed = await Promise.allSettled([...tunnels].map((tunnel) => tunnel.dispose()))
        for (const result of [...initialized, ...drained, ...closed]) {
          if (result.status === 'rejected') failures.add(result.reason)
        }
        for (const cleanup of [() => registry.dispose(), () => connection.disconnect()]) {
          try {
            await cleanup()
          } catch (error) {
            failures.add(error)
          }
        }
        if (failures.size === 1) throw [...failures][0]
        if (failures.size > 1) throw new AggregateError(failures, 'HTTP member shutdown failed')
      })()
      return disposal
    },
  }
  mailboxes.set(member, mailbox)
  await registry.start()
  await pool.ensureStocked().value
  await lastResort.ensureProvisioned().value
  await connection.subscribe({ subscriberDID: identity.id, topicID: mailbox.topicID })
  return member
}
