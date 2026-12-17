import { setImmediate } from 'node:timers/promises'
import type { OwnIdentity } from '@kokuin/token'
import { normalizeDID, randomIdentity } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import { deriveBoundTopicID, deriveNodeID } from '@kumiai/hub-chain'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { HUB_ERROR_CODES, hubErrorCodeOf, TopicNotBoundError } from '@kumiai/hub-protocol'
import type {
  HubBaseSubscribeParams,
  HubFetchTopicParams,
  HubPublishParams,
  LogHub,
} from '@kumiai/hub-tunnel'
import {
  commitLedgerEntries,
  createKeyPackageBundle,
  mergeReceiveState,
  restoreGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import type { HandleAccess } from '@kumiai/mls-rpc'
import {
  createGroupCrypto,
  guardedReplace,
  simpleHandleAccess,
  withRotationSigner,
} from '@kumiai/mls-rpc'
import type {
  AnchorStore,
  AppCursorKey,
  AppCursorStore,
  CommitCursor,
  CommitHeader,
  GroupMLSProcessCommitParams,
  GroupPeer,
  PendingAppFrame,
  ProcessCommitResult,
  ProvedPosition,
} from '@kumiai/rpc'
import {
  decodeCommitFrame,
  decodeHandshakeFrame,
  encodeAppAAD,
  FrameEpochError,
  HubActivationError,
  protocolTopic,
  RollbackSuspectedError,
} from '@kumiai/rpc'
import { createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'
import { fromB64U, toB64, toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import type { Protocols } from './app-lane-e2e.js'
import { encodeJournal } from './app-lane-e2e.js'
import type { ActivationHooks } from './fixtures/activation-peer.js'
import {
  activationDeviceIdentities,
  activationScenario,
  withholdCommitTraffic,
  withholdLiveCommitTraffic,
} from './fixtures/activation-peer.js'
import { drainUntil } from './fixtures/drain.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
})

type CommitMember = {
  identity: OwnIdentity
  access: HandleAccess
  peer: Pick<GroupPeer<Protocols>, 'commit'>
}

async function sendReady<TResult>(params: {
  peer: Pick<GroupPeer<Protocols>, 'resync'>
  send: () => Promise<TResult>
}): Promise<TResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    await params.peer.resync()
    try {
      return await params.send()
    } catch (error) {
      if (
        !(error instanceof HubActivationError) ||
        error.message !== 'Hub activation failed during proof: Anchored publication is blocked' ||
        attempt === 2
      )
        throw error
      await setImmediate()
    }
  }
  throw new Error('Unresolved member publication')
}

async function advance(member: CommitMember, groupID?: string): Promise<void> {
  const token = await signLedgerEntry({
    identity: member.identity,
    entry: {
      type: 'app.cursor',
      groupID: groupID ?? (await member.access.read((handle) => handle.groupID)),
      subject: member.identity.id,
      value: crypto.randomUUID(),
    },
  })
  await member.peer.commit({
    build: () =>
      member.access.read(async (parent) => {
        const result = await commitLedgerEntries({ group: parent, tokens: [token], yield: false })
        return withRotationSigner({
          parent,
          child: result.newGroup,
          pending: {
            commit: result.commitMessage,
            bodies: [token],
            tokens: result.carriedTokens,
            kind: 'ledger',
            journal: encodeJournal(result.newGroup),
            onAccepted: () => guardedReplace({ access: member.access, next: result.newGroup }),
          },
        })
      }),
  })
}

test.each(['ordinary', 'registry'] as const)(
  'subscription proof ownership survives adapter replacement (%s)',
  async (variant) => {
    const firstProof = Promise.withResolvers<void>()
    const replacementProof = Promise.withResolvers<void>()
    let proofCalls = 0
    let holdSubscription = false
    let subscriptionSettled = false
    let subscription: HubBaseSubscribeParams | undefined
    let deviceHub: LogHub | undefined
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: {
        hub: (hub) => {
          deviceHub = hub
          return {
            ...withholdLiveCommitTraffic(hub),
            subscribe: async (request) => {
              if (subscription != null) return hub.subscribe(request)
              subscription = {
                ...request,
                proof: async () => {
                  const signed = await request.proof?.()
                  if (signed == null) throw new Error('Missing member subscription proof')
                  if (holdSubscription) {
                    proofCalls++
                    if (proofCalls === 1) await firstProof.promise
                    if (proofCalls === 2) await replacementProof.promise
                  }
                  return signed
                },
              }
              return hub.subscribe(subscription)
            },
          }
        },
      },
    })
    const device = f.creator
    cleanup.push(async () => {
      firstProof.resolve()
      replacementProof.resolve()
    })
    await device.peer.resync()
    if (deviceHub == null || subscription == null) throw new Error('Missing device subscription')
    holdSubscription = true
    const subscribing = Promise.resolve(deviceHub.subscribe(subscription)).then(() => {
      subscriptionSettled = true
    })
    void subscribing.catch(() => {})
    await expect.poll(() => proofCalls).toBe(1)
    const connectionEvents: Array<string> = []
    device.connection.adapter.events?.on('status', (event) => {
      connectionEvents.push(event.type)
    })
    await device.connection.disconnect()
    const replacing = device.connection.adapter.retryNow()
    await expect.poll(() => connectionEvents).toContain('reconnecting')
    firstProof.resolve()
    await expect.poll(() => proofCalls).toBe(2)
    expect(subscriptionSettled).toBe(false)
    replacementProof.resolve()
    await replacing
    await subscribing
    await device.peer.resync()
    expect(subscriptionSettled).toBe(true)
    let substitutedProofCalls = 0
    await deviceHub.subscribe({
      ...subscription,
      proof: async () => {
        substitutedProofCalls++
        const signed = await subscription?.proof?.()
        if (signed == null) throw new Error('Missing replacement subscription proof')
        return signed
      },
    })
    expect(substitutedProofCalls).toBe(1)
    const beforeReplay = proofCalls
    await device.connection.disconnect()
    await device.connection.adapter.retryNow()
    expect(proofCalls).toBeGreaterThan(beforeReplay)
    await device.peer.resync()
    expect(substitutedProofCalls).toBeGreaterThan(1)
    await deviceHub.unsubscribe?.(subscription)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'restores and devices preserve exact keys through repeated advances (%s)',
  async (variant) => {
    const devices = await activationDeviceIdentities()
    const carolIdentity = randomIdentity()
    const [scenario, keyPackage] = await Promise.allSettled([
      activationScenario({
        variant,
        cleanup,
        approveController: true,
        identity: devices.identity,
        creatorHooks: { hub: withholdLiveCommitTraffic },
      }),
      createKeyPackageBundle({ identity: carolIdentity, now: Date.now }),
    ])
    if (scenario.status === 'rejected') throw scenario.reason
    if (keyPackage.status === 'rejected') throw keyPackage.reason
    const f = scenario.value
    await f.creator.peer.replay()
    const groupID = await f.creator.access.read((handle) => handle.groupID)
    const processed: Array<{
      request: GroupMLSProcessCommitParams
      header: CommitHeader | null
      result: ProcessCommitResult
    }> = []
    const creatorLeaf = await f.creator.access.read((handle) => handle.ownLeafIndex)
    const admission = await f.prepareAdmission({
      member: f.creator,
      identity: devices.device,
      keyPackageBundle: devices.keyPackageBundle,
      permission: 'admin',
      hooks: {
        hub: withholdLiveCommitTraffic,
        mls: (mls) => ({
          ...mls,
          processCommit: async (request) => {
            const header = await mls.readCommitHeader(request.commit)
            const result = await mls.processCommit(request)
            processed.push({ request, header, result })
            return result
          },
        }),
      },
    })
    await f.creator.connection.goOffline()
    const device = await admission.admit()
    await device.peer.replay()
    expect(normalizeDID(device.identity.id)).toBe(normalizeDID(f.creator.identity.id))
    expect(devices.device.publicKey).not.toEqual(devices.identity.publicKey)
    const deviceLeaf = await device.access.read((handle) => handle.ownLeafIndex)
    expect(deviceLeaf).not.toBe(creatorLeaf)
    const parent = (await device.stores.stores.anchorStore.load())?.proved
    if (parent == null) throw new Error('Missing admitted device proof')
    expect(await device.outbox.getCommitCursor()).not.toMatchObject({ stranded: true })
    await device.connection.goOffline()
    await f.creator.connection.goOnline()
    await advance(f.creator, groupID)
    const child = (await f.creator.stores.stores.anchorStore.load())?.proved
    if (child == null) throw new Error('Missing accepted child proof')
    expect(child.epoch).toBe(parent.epoch + 1)
    expect(child.nodeID).not.toBe(parent.nodeID)
    await f.creator.connection.goOffline()
    await device.connection.goOnline()
    await expect.poll(() => proof(device)).toEqual(await proof(f.creator))
    expect(processed).toHaveLength(1)
    const applied = processed[0]
    if (applied == null) throw new Error('Missing ordinary peer commit attempt')
    expect(normalizeDID(applied.header?.committerDID ?? '')).toBe(
      normalizeDID(f.creator.identity.id),
    )
    expect(applied.request.transition).toBeDefined()
    expect.soft(applied.result).toEqual({
      advanced: true,
      epochBefore: parent.epoch,
      epochAfter: child.epoch,
    })
    expect.soft(device.crypto.epoch()).toBe(f.creator.crypto.epoch())
    expect.soft((await device.stores.stores.anchorStore.load())?.proved).toEqual(child)
    expect.soft(await device.outbox.getCommitCursor()).not.toMatchObject({ stranded: true })
    let onlineAdvances = 1
    let offlineAdvances = 0
    for (let index = 1; index < 10; index++) {
      const author = index % 2 === 0 ? f.creator : device
      const follower = index % 2 === 0 ? device : f.creator
      await advance(author, groupID)
      await author.connection.goOffline()
      await follower.connection.goOnline()
      await expect.poll(() => proof(follower)).toEqual(await proof(author))
      expect(follower.crypto.epoch()).toBe(author.crypto.epoch())
      expect(await proof(follower)).toEqual({ ...(await proof(author)) })
      onlineAdvances++
    }
    const carol = await f.invite({
      member: f.creator,
      identity: carolIdentity,
      keyPackageBundle: keyPackage.value,
      permission: 'admin',
    })
    await carol.peer.replay()
    await f.creator.connection.goOffline()
    await device.connection.goOnline()
    await expect.poll(() => proof(device)).toEqual(await proof(f.creator))
    await device.close()
    await f.creator.connection.goOnline()
    for (let index = 0; index < 5; index++) {
      await advance(f.creator, groupID)
      await expect.poll(() => proof(carol)).toEqual(await proof(f.creator))
      await carol.peer.replay()
      await carol.peer
        .protocol('chat')
        .dispatch('chat/posted', { data: { label: `offline-${index}` } })
      await expect.poll(async () => (await carol.outbox.list()).length).toBe(0)
      offlineAdvances++
    }
    await f.creator.close()
    await device.restart({ resync: false })
    await device.peer.replay()
    await device.peer.retryAppDelivery()
    await expect
      .poll(() =>
        device.plaintexts.filter(
          (value) =>
            value != null &&
            typeof value === 'object' &&
            'label' in value &&
            String(value.label).startsWith('offline-'),
        ),
      )
      .toHaveLength(5)
    expect(device.crypto.epoch()).toBe(f.creator.crypto.epoch())
    const wanted = Array.from({ length: 5 }, (_, index) => `offline-${index}`)
    const observed = device.plaintexts
      .filter(
        (value): value is { label: string } =>
          value != null && typeof value === 'object' && 'label' in value,
      )
      .map((value) => value.label)
    const skippedPlaintexts = wanted.filter((value) => !observed.includes(value))
    const installedCursor = await device.outbox.getCommitCursor()
    if (installedCursor == null) throw new Error('Missing restored cursor')
    await device.outbox.putCommitCursor({ ...installedCursor, stranded: true })
    await device.restart({ resync: false })
    await device.peer.replay()
    const restoredCursor = await device.outbox.getCommitCursor()
    if (restoredCursor == null) throw new Error('Missing stranded cursor')
    expect(onlineAdvances).toBe(10)
    expect(offlineAdvances).toBe(5)
    expect(restoredCursor.stranded).toBe(true)
    expect(skippedPlaintexts).toEqual([])
  },
)

function restrictedTraffic() {
  let offline = false
  let replay: StoredMessage | undefined
  const replayed: Array<StoredMessage> = []
  const fetches: Array<HubFetchTopicParams> = []
  const publications: Array<HubPublishParams & { sequenceID: string }> = []
  const deliveries: Array<StoredMessage> = []
  const wrap = (hub: LogHub): LogHub => ({
    ...hub,
    chain: hub.chain,
    events: hub.events,
    fetchTopic: async (request) => {
      fetches.push(request)
      const result = await hub.fetchTopic(request)
      return offline ? { ...result, messages: [] } : result
    },
    publish: async (request) => {
      const result = await hub.publish(request)
      publications.push({ ...request, ...result })
      return result
    },
    receive: (request) => {
      const subscription = hub.receive(request)
      return {
        ...subscription,
        [Symbol.asyncIterator]() {
          const iterator = subscription[Symbol.asyncIterator]()
          return {
            next: async () => {
              while (true) {
                const result = await iterator.next()
                if (result.done) return result
                deliveries.push(result.value)
                if (replay != null) {
                  const value = replay
                  replay = undefined
                  replayed.push(value)
                  return { value, done: false as const }
                }
                if (!offline && result.value.transition == null) return result
              }
            },
            return: iterator.return?.bind(iterator),
          }
        },
      }
    },
  })
  return {
    wrap,
    fetches,
    publications,
    deliveries,
    replayed,
    replay: (message: StoredMessage) => {
      replay = message
    },
    setOffline: (value: boolean) => {
      offline = value
    },
  }
}

type ProvedMember = { stores: { stores: { anchorStore: AnchorStore } } }

async function proof(member: ProvedMember): Promise<ProvedPosition> {
  const proved = (await member.stores.stores.anchorStore.load())?.proved
  if (proved == null) throw new Error('Missing installed proof')
  return proved
}

function cursorKey(input: {
  source: string
  topicID: string
  proved: ProvedPosition
}): AppCursorKey {
  const { source, topicID, proved } = input
  return {
    source,
    topicID,
    authority: { audience: proved.audience, chainID: proved.chainID, nodeID: proved.nodeID },
  }
}

test.each(['ordinary', 'registry'] as const)(
  'child advance discards the remaining parent page (%s)',
  async (variant) => {
    const sender = restrictedTraffic()
    const f = await activationScenario({ variant, cleanup, creatorHooks: { hub: sender.wrap } })
    await f.creator.peer.resync()
    const receiver = restrictedTraffic()
    const cursors: Array<CommitCursor> = []
    const appliedPositions: Array<string> = []
    const keys: Array<AppCursorKey> = []
    const bob = await f.invite({
      member: f.creator,
      permission: 'admin',
      hooks: {
        hub: receiver.wrap,
        params: (params) => ({
          ...params,
          appOutbox: {
            ...params.appOutbox,
            putCommitCursor: async (cursor) => {
              if (cursor != null) cursors.push(structuredClone(cursor))
              await params.appOutbox.putCommitCursor(cursor)
            },
          },
          appCursorStore: {
            ...params.appCursorStore,
            load: async (key) => {
              keys.push(structuredClone(key))
              return params.appCursorStore.load(key)
            },
          },
        }),
        mls: (mls) => ({
          ...mls,
          processCommit: async (request) => {
            const result = await mls.processCommit(request)
            if (result.advanced) {
              const frame = receiver.fetches.at(-1)
              const published = sender.publications.find(
                (value) =>
                  value.transition != null &&
                  toB64(decodeCommitFrame(decodeHandshakeFrame(value.payload).payload).commit) ===
                    toB64(request.commit),
              )
              if (published != null) appliedPositions.push(published.sequenceID)
              else if (frame != null) appliedPositions.push('unmatched')
            }
            return result
          },
        }),
      },
    })
    await bob.peer.resync()
    const parent = await proof(bob)
    const snapshot = await f.creator.snapshot()
    receiver.setOffline(true)
    await advance(f.creator)
    const child = await proof(f.creator)
    await advance(f.creator)
    const hiddenChildPosition = sender.publications
      .filter((value) => value.transition != null)
      .at(-1)?.sequenceID
    if (hiddenChildPosition == null) throw new Error('Missing hidden child commit')
    await f.creator.close()
    const hostileParentSibling = await f.open({
      identity: f.creator.identity,
      snapshot,
      hooks: { hub: receiver.wrap },
    })
    await hostileParentSibling.peer.resync()
    await advance(hostileParentSibling)
    await hostileParentSibling.close()
    await f.creator.restart()
    receiver.setOffline(false)
    receiver.fetches.splice(0)
    await bob.peer.resync()
    expect(bob.crypto.epoch()).toBe(f.creator.crypto.epoch())
    const childNode = child.nodeID
    const chainID = child.chainID
    const source = f.source.logSource
    const audience = child.audience
    const commitTopicID = sender.publications.find((value) => value.transition != null)?.topicID
    if (commitTopicID == null) throw new Error('Missing final commit topic')
    const firstChildFetch = receiver.fetches.find(
      (request) => request.node === childNode && request.topicID === commitTopicID,
    )
    if (firstChildFetch == null) throw new Error('Missing child fetch')
    expect(firstChildFetch).toMatchObject({
      topicID: commitTopicID,
      node: childNode,
      requireBound: chainID,
    })
    expect(firstChildFetch.after).toBeUndefined()
    const selectedChildKey = keys.find(
      (key) => key.topicID === commitTopicID && key.authority?.nodeID === childNode,
    )
    expect(selectedChildKey).toEqual({
      source,
      topicID: commitTopicID,
      authority: { audience, chainID, nodeID: childNode },
    })
    const savedChildCursor = cursors.find(
      (cursor) => cursor.authority?.nodeID === childNode && cursor.position === hiddenChildPosition,
    )
    if (savedChildCursor == null) throw new Error('Missing child cursor')
    expect(appliedPositions).toContain(hiddenChildPosition)
    expect(savedChildCursor.position).toBe(hiddenChildPosition)
    const siblingPosition = receiver.publications.find(
      (frame) => frame.transition != null,
    )?.sequenceID
    if (siblingPosition == null) throw new Error('Missing later parent sibling')
    expect(appliedPositions).not.toContain(siblingPosition)
    expect(
      cursors
        .filter((cursor) => cursor.authority?.nodeID === childNode)
        .map((cursor) => cursor.position),
    ).not.toContain(siblingPosition)
    const parentPage = await bob.connection.adapter.fetchTopic({
      subscriberDID: bob.identity.id,
      topicID: commitTopicID,
      node: parent.nodeID,
      requireBound: chainID,
      bound: true,
    })
    expect(parentPage.messages.map((message) => message.sequenceID)).toContain(siblingPosition)
    expect(parentPage.messages.map((message) => message.sequenceID)).not.toContain(
      hiddenChildPosition,
    )

    const commitCursorBefore = await bob.outbox.getCommitCursor()
    const offNode = receiver.deliveries.find(
      (message) => message.transition != null && message.nodeID === parent.nodeID,
    )
    if (offNode == null) throw new Error('Missing authenticated off-node frame')
    receiver.replay(offNode)
    await f.creator.peer.protocol('chat').dispatch('chat/changed', { data: { wake: true } })
    await expect.poll(() => receiver.replayed.length).toBe(1)
    await bob.peer.resync()
    const commitCursorAfterOffNode = await bob.outbox.getCommitCursor()
    expect(commitCursorAfterOffNode).toEqual(commitCursorBefore)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'parent thirty and child twenty use independent coverage (%s)',
  async (variant) => {
    const parentTransport = restrictedTraffic()
    const childTransport = restrictedTraffic()
    const readerTransport = restrictedTraffic()
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: { hub: parentTransport.wrap },
    })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator, hooks: { hub: readerTransport.wrap } })
    await bob.peer.resync()
    const carol = await f.invite({
      member: f.creator,
      permission: 'admin',
      hooks: { hub: childTransport.wrap },
    })
    await carol.peer.resync()
    await bob.peer.resync()
    const parent = await proof(bob)
    const parentSlot = await bob.stores.stores.anchorStore.load()
    if (parentSlot == null) throw new Error('Missing parent anchor')
    readerTransport.setOffline(true)
    parentTransport.setOffline(true)
    while (Number(childTransport.publications.at(-1)?.sequenceID ?? 0) < 9)
      await carol.peer.protocol('chat').dispatch('chat/changed', { data: {} })
    await advance(carol)
    expect(childTransport.publications.at(-1)?.sequenceID).toBe('000000000010')
    const child = await proof(carol)
    expect((await carol.stores.stores.anchorStore.load())?.anchor).toEqual(parentSlot.anchor)
    const topicID = deriveBoundTopicID({
      chainID: fromB64U(parent.chainID),
      tag: protocolTopic({ ...parentSlot.anchor, protocol: 'chat' }),
    })
    while (Number(childTransport.publications.at(-1)?.sequenceID ?? 0) < 19)
      await carol.peer.protocol('chat').dispatch('chat/changed', { data: {} })
    await carol.peer.protocol('chat').dispatch('chat/posted', { data: { label: 'C20' } })
    await expect.poll(async () => (await carol.outbox.list()).length).toBe(0)
    expect(childTransport.publications.at(-1)?.sequenceID).toBe('000000000020')
    while (Number(parentTransport.publications.at(-1)?.sequenceID ?? 0) < 29)
      await f.creator.peer.protocol('chat').dispatch('chat/changed', { data: {} })
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { label: 'P30' } })
    await expect.poll(() => parentTransport.publications.at(-1)?.sequenceID).toBe('000000000030')
    readerTransport.fetches.splice(0)
    readerTransport.setOffline(false)
    await bob.peer.resync()
    const opened = bob.plaintexts
      .filter(
        (value): value is { label: string } =>
          value != null && typeof value === 'object' && 'label' in value,
      )
      .map((value) => value.label)
    expect(opened).toEqual(['P30', 'C20'])
    await bob.peer.retryAppDelivery()
    await expect
      .poll(() =>
        readerTransport.fetches.some(
          (request) => request.node === child.nodeID && request.topicID === topicID,
        ),
      )
      .toBe(true)
    const firstChildFetch = readerTransport.fetches.find(
      (request) => request.node === child.nodeID && request.topicID === topicID,
    )
    if (firstChildFetch == null) throw new Error('Missing child member fetch')
    expect(firstChildFetch.after).toBeUndefined()
    expect(firstChildFetch).toMatchObject({
      topicID,
      node: child.nodeID,
      requireBound: child.chainID,
    })
    for (const [proved, position] of [
      [parent, '000000000030'],
      [child, '000000000020'],
    ] as const)
      expect(
        await bob.stores.stores.appCursorStore.load(
          cursorKey({ source: f.source.logSource, topicID, proved }),
        ),
      ).toBe(position)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'historical emptiness rechecks later unchanged anchors (%s)',
  async (variant) => {
    let enableChat = false
    let chatTopicID = ''
    let historicalEmpty = false
    let applyingChild = false
    const releaseChild = Promise.withResolvers<void>()
    const f = await activationScenario({
      variant,
      cleanup,
      creatorHooks: { params: (params) => ({ ...params, protocols: {} }) },
    })
    await f.creator.peer.resync()
    const reader = restrictedTraffic()
    const gaps: Array<unknown> = []
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        hub: (hub) => ({
          ...reader.wrap(hub),
          subscribe: async (request) => {
            try {
              await hub.subscribe(request)
            } catch (error) {
              if (
                request.topicID === chatTopicID &&
                hubErrorCodeOf(error) === HUB_ERROR_CODES.topicNotBound
              )
                historicalEmpty = true
              throw error
            }
          },
        }),
        mls: (mls) => ({
          ...mls,
          processCommit: async (request) => {
            if (enableChat && !applyingChild) {
              applyingChild = true
              await releaseChild.promise
            }
            return mls.processCommit(request)
          },
        }),
        params: (params) => ({
          ...params,
          ...(enableChat ? {} : { protocols: {} }),
          onAppWindowPruned: (notice) => {
            gaps.push(notice)
          },
        }),
      },
    })
    await bob.peer.resync()
    const parentSlot = await bob.stores.stores.anchorStore.load()
    if (parentSlot?.proved == null) throw new Error('Missing parent proof')
    const topicID = deriveBoundTopicID({
      chainID: fromB64U(parentSlot.proved.chainID),
      tag: protocolTopic({ ...parentSlot.anchor, protocol: 'chat' }),
    })
    chatTopicID = topicID
    expect(await f.wire.store.getTopicBinding({ topicID })).toBeNull()
    await bob.close()
    await advance(f.creator)
    const child = await proof(f.creator)
    expect((await f.creator.stores.stores.anchorStore.load())?.anchor).toEqual(parentSlot.anchor)
    enableChat = true
    await bob.restart({ resync: false })
    const catchingUp = bob.peer.resync()
    cleanup.push(async () => {
      releaseChild.resolve()
      await catchingUp.catch(() => {})
    })
    await expect.poll(() => applyingChild).toBe(true)
    expect(historicalEmpty).toBe(true)
    expect(await f.wire.store.getTopicBinding({ topicID })).toBeNull()
    reader.setOffline(true)
    const writerSnapshot = await f.creator.snapshot()
    await f.creator.close()
    const writer = await f.open({
      identity: f.creator.identity,
      snapshot: writerSnapshot,
      stores: f.creator.stores,
    })
    await writer.peer.resync()
    const newlyBoundFrame = { newlyBound: true }
    await writer.peer.protocol('chat').dispatch('chat/posted', { data: newlyBoundFrame })
    await expect
      .poll(async () => ({
        queued: (await writer.outbox.list()).length,
        errors: writer.errors.map(String),
      }))
      .toEqual({ queued: 0, errors: [] })
    reader.setOffline(false)
    releaseChild.resolve()
    await catchingUp
    await bob.peer.retryAppDelivery()
    await expect.poll(() => bob.plaintexts).toEqual([newlyBoundFrame])
    const emptyStepGap = gaps.length !== 0
    const nextEpochOpened = bob.plaintexts
    expect(emptyStepGap).toBe(false)
    expect(nextEpochOpened).toEqual([newlyBoundFrame])
    expect(
      reader.fetches.some(
        (request) => request.topicID === topicID && request.node === child.nodeID,
      ),
    ).toBe(true)
    const cursor = await bob.stores.stores.appCursorStore.load(
      cursorKey({ source: f.source.logSource, topicID, proved: await proof(bob) }),
    )
    if (cursor == null) throw new Error('Missing authorised member cursor')
    reader.setOffline(true)
    await writer.peer.protocol('chat').dispatch('chat/posted', { data: { removed: true } })
    await expect.poll(async () => (await writer.outbox.list()).length).toBe(0)
    const unread = await bob.connection.adapter.fetchTopic({
      subscriberDID: bob.identity.id,
      topicID,
      node: child.nodeID,
      requireBound: child.chainID,
      bound: true,
      after: cursor,
    })
    if (unread.head == null) throw new Error('Missing unread authorised frame')
    await f.wire.store.trim({ topicID, before: `${unread.head}~` })
    reader.setOffline(false)
    await bob.peer.retryAppDelivery()
    await expect.poll(() => gaps.length).toBeGreaterThan(0)
    await bob.peer.resync()
    const removedAuthorisedGap = gaps.length !== 0
    expect(removedAuthorisedGap).toBe(true)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'exact possession never grants intervening frames or metadata (%s)',
  async (variant) => {
    const sent = restrictedTraffic()
    const f = await activationScenario({
      variant,
      cleanup,
      approveController: true,
      creatorHooks: { hub: sent.wrap },
    })
    await f.creator.peer.resync()
    const proofs: Array<Uint8Array> = []
    let commitTopicID = ''
    let node1 = ''
    let loseProofReply = false
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing authenticated chain')
          return {
            ...hub,
            chain: {
              ...chain,
              prove: async (request) => {
                proofs.push(request.proof.slice())
                const result = await chain.prove(request)
                if (loseProofReply && result.node != null && result.node !== node1) {
                  loseProofReply = false
                  throw new Error('Installed proof reply lost')
                }
                return result
              },
            },
          }
        },
      },
    })
    await bob.peer.resync()
    node1 = (await proof(bob)).nodeID
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { epoch: 1 } })
    await expect.poll(async () => (await f.creator.outbox.list()).length).toBe(0)
    const frame1 = sent.publications.at(-1)
    if (frame1 == null) throw new Error('Missing first frame')
    await bob.close()
    const interveningNodes: Array<string> = []
    for (let epoch = 2; epoch <= 7; epoch++) {
      await advance(f.creator)
      interveningNodes.push((await proof(f.creator)).nodeID)
      await expect.poll(() => f.creator.obligations.list()).toEqual([])
      await f.creator.peer.resync()
      await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { epoch } })
      await expect.poll(async () => (await f.creator.outbox.list()).length).toBe(0)
    }
    commitTopicID = sent.publications.find((value) => value.transition != null)?.topicID ?? ''
    const outgoing = sent.publications.filter((value) => value.transition != null)[1]?.sequenceID
    if (outgoing == null) throw new Error('Missing retained parent transition')
    await f.wire.store.trim({ topicID: commitTopicID, before: `${outgoing}~` })
    await bob.restart({ resync: false })
    loseProofReply = true
    await expect(bob.peer.recover()).rejects.toThrow('Installed proof reply lost')
    await bob.restart({ resync: false })
    await bob.peer.recover()
    const node8 = (await proof(bob)).nodeID
    expect(bob.crypto.epoch()).toBe(8)
    await f.creator.peer.resync()
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { epoch: 8 } })
    await expect.poll(async () => (await f.creator.outbox.list()).length).toBe(0)
    const frame8 = sent.publications.at(-1)
    if (frame8 == null) throw new Error('Missing eighth frame')
    const chain = bob.connection.adapter.chain
    if (chain == null) throw new Error('Missing authenticated chain')
    const oldProof = proofs[0]
    if (oldProof == null) throw new Error('Missing original proof')
    await chain.prove({ proof: oldProof })
    await chain.prove({ proof: oldProof })
    const readFrames: Array<StoredMessage> = []
    const normalFetchInterveningHeads: Array<string> = []
    for (const topicID of new Set([frame1.topicID, frame8.topicID])) {
      const result = await bob.connection.adapter.fetchTopic({
        subscriberDID: bob.identity.id,
        topicID,
        requireBound: (await proof(bob)).chainID,
        bound: true,
      })
      readFrames.push(...result.messages)
      if (
        result.head != null &&
        sent.publications.some(
          (frame) =>
            frame.sequenceID === result.head &&
            frame.node != null &&
            interveningNodes.includes(frame.node),
        )
      )
        normalFetchInterveningHeads.push(result.head)
    }
    const readNodes = [...new Set(readFrames.map((frame) => frame.nodeID))]
    expect(readNodes).toEqual([node1, node8])
    expect(normalFetchInterveningHeads).toEqual([])
    for (const node of interveningNodes)
      await expect(
        bob.connection.adapter.fetchTopic({
          subscriberDID: bob.identity.id,
          topicID: frame1.topicID,
          node,
          requireBound: (await proof(bob)).chainID,
          bound: true,
        }),
      ).rejects.toMatchObject({ code: 'HUB_PROOF_REQUIRED' })
    const headOnly = await bob.connection.adapter.fetchTopic({
      subscriberDID: bob.identity.id,
      topicID: commitTopicID,
      liveHead: true,
    })
    expect(headOnly.messages).toEqual([])
    await expect(bob.crypto.unwrap({ bytes: frame1.payload })).rejects.toBeInstanceOf(Error)
    const lastIntervening = sent.publications
      .filter((frame) => frame.node != null && interveningNodes.includes(frame.node))
      .at(-1)
    if (lastIntervening == null) throw new Error('Missing intervening retained frame')
    await f.wire.store.trim({ topicID: frame1.topicID, before: `${lastIntervening.sequenceID}~` })
    const removedParent = await bob.connection.adapter.fetchTopic({
      subscriberDID: bob.identity.id,
      topicID: frame1.topicID,
      node: node1,
      requireBound: (await proof(bob)).chainID,
      bound: true,
    })
    const retainedChild = await bob.connection.adapter.fetchTopic({
      subscriberDID: bob.identity.id,
      topicID: frame8.topicID,
      node: node8,
      requireBound: (await proof(bob)).chainID,
      bound: true,
    })
    expect(removedParent.gap).toBe(true)
    expect(retainedChild.gap).toBe(false)
    const childOnly = await f.invite({ member: f.creator })
    await childOnly.peer.resync()
    const childHistory = await childOnly.connection.adapter.fetchTopic({
      subscriberDID: childOnly.identity.id,
      topicID: commitTopicID,
      requireBound: (await proof(childOnly)).chainID,
      bound: true,
    })
    expect(childHistory).toMatchObject({ messages: [], head: null, gap: false })
    const parentInfo = await childOnly.connection.adapter.chain?.info({
      chainID: (await proof(childOnly)).chainID,
      nodes: [node8],
    })
    expect(parentInfo?.nodes?.[0]?.head).toBe(
      sent.publications.filter((frame) => frame.transition != null).at(-1)?.sequenceID,
    )
  },
)

test.each(['ordinary', 'registry'] as const)(
  'vanished guarded bindings retain trusted evidence across repair (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup, durablePending: true })
    await f.creator.peer.resync()
    let missing = false
    let refuseHandler = true
    let retireProtocol = false
    const rebinds: Array<unknown> = []
    let savedTopic = ''
    const bob = await f.invite({
      member: f.creator,
      hooks: {
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing authenticated chain')
          return {
            ...hub,
            chain: {
              ...chain,
              bind: async (request) => {
                if (missing) rebinds.push(request)
                return chain.bind(request)
              },
            },
            subscribe: async (request) => {
              if (missing && request.topicID === savedTopic) throw new TopicNotBoundError()
              return hub.subscribe(request)
            },
          }
        },
        params: (params) => ({
          ...params,
          protocols: retireProtocol ? {} : params.protocols,
          handlers: {
            chat: {
              ...params.handlers.chat,
              'chat/posted': () => {
                if (refuseHandler) throw new Error('Handler interrupted after durable open')
              },
            },
          },
        }),
      },
    })
    await bob.peer.resync()
    const savedProof = await proof(bob)
    const slot = await bob.stores.stores.anchorStore.load()
    if (slot == null) throw new Error('Missing anchor')
    savedTopic = deriveBoundTopicID({
      chainID: fromB64U(savedProof.chainID),
      tag: protocolTopic({ ...slot.anchor, protocol: 'chat' }),
    })
    await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { retained: true } })
    await expect.poll(async () => (await bob.pending.list()).length).toBe(1)
    const pendingBefore = await bob.pending.list()
    missing = true
    refuseHandler = false
    await bob.peer.retryAppDelivery()
    await expect(bob.peer.resync()).rejects.toBeInstanceOf(Error)
    const pendingAfterFailure = await bob.pending.list()
    const rebindCalls = rebinds.length
    const notice = bob.notices.find((value) => value.kind === 'rollbackSuspected')
    expect(rebindCalls).toBe(0)
    expect(notice).toMatchObject({
      kind: 'rollbackSuspected',
      nodeID: savedProof.nodeID,
      epoch: savedProof.epoch,
    })
    expect(pendingAfterFailure).toEqual(pendingBefore)
    retireProtocol = true
    await bob.restart({ resync: false })
    let refused = false
    const refusal = bob.peer.resync()
    void refusal.then(
      () => {
        refused = true
      },
      () => {
        refused = true
      },
    )
    await expect.poll(() => refused).toBe(true)
    await expect(refusal).rejects.toBeInstanceOf(RollbackSuspectedError)
    expect(await bob.pending.list()).toEqual(pendingBefore)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'future mailbox rows obey live completion or expiry (%s)',
  async (variant) => {
    const devices = await activationDeviceIdentities()
    const muted = restrictedTraffic()
    const f = await activationScenario({
      variant,
      cleanup,
      identity: devices.identity,
      creatorHooks: { hub: muted.wrap },
    })
    await f.creator.peer.resync()
    let allowCatchUp = false
    let futureFailures = 0
    let muteMailbox = false
    const deliveries: Array<StoredMessage> = []
    const acks: Array<string> = []
    const admission = await f.prepareAdmission({
      member: f.creator,
      identity: devices.device,
      permission: 'admin',
      keyPackageBundle: devices.keyPackageBundle,
      hooks: {
        crypto: (crypto) => ({
          ...crypto,
          unwrap: async (request) => {
            try {
              return await crypto.unwrap(request)
            } catch (error) {
              if (error instanceof FrameEpochError && error.frameEpoch > error.handleEpoch)
                futureFailures++
              throw error
            }
          },
        }),
        hub: (hub) => {
          const withheld = withholdCommitTraffic(hub)
          return {
            ...withheld,
            fetchTopic: (request) =>
              allowCatchUp ? hub.fetchTopic(request) : withheld.fetchTopic(request),
            receive: (request) => {
              const subscription = withheld.receive(request)
              return {
                ...subscription,
                ack: async (position) => {
                  acks.push(position)
                  await subscription.ack?.(position)
                },
                [Symbol.asyncIterator]() {
                  const iterator = subscription[Symbol.asyncIterator]()
                  return {
                    next: async () => {
                      while (true) {
                        const result = await iterator.next()
                        if (result.done) return result
                        deliveries.push(result.value)
                        if (!muteMailbox) return result
                      }
                    },
                    return: iterator.return?.bind(iterator),
                  }
                },
              }
            },
          }
        },
      },
    })
    const sent = restrictedTraffic()
    const carol = await f.invite({
      member: f.creator,
      permission: 'admin',
      hooks: { hub: sent.wrap },
    })
    await carol.peer.resync()
    await f.creator.close()
    const device = await admission.admit()
    allowCatchUp = true
    await device.peer.resync()
    allowCatchUp = false
    muted.setOffline(true)
    await device.close()
    await f.creator.restart()
    await advance(f.creator)
    await f.creator.close()
    await device.restart()
    await carol.peer.resync()
    await carol.peer.protocol('chat').dispatch('chat/changed', { data: { future: true } })
    const futureFrame = sent.publications.at(-1)?.sequenceID
    if (futureFrame == null) throw new Error('Missing future mailbox frame')
    await expect
      .poll(() => deliveries.filter((message) => message.sequenceID === futureFrame).length)
      .toBe(1)
    await expect.poll(() => futureFailures).toBeGreaterThan(0)
    await setImmediate()
    const acksBeforeOpen = acks.filter((position) => position === futureFrame)
    expect(acksBeforeOpen).toEqual([])
    const beforeReconnect = deliveries.length
    await device.connection.disconnect()
    await device.connection.adapter.retryNow()
    await expect
      .poll(() =>
        deliveries.slice(beforeReconnect).some((message) => message.sequenceID === futureFrame),
      )
      .toBe(true)
    const reconnectDeliveries = deliveries
      .slice(beforeReconnect)
      .map((message) => message.sequenceID)
    expect(reconnectDeliveries).toContain(futureFrame)
    await device.close()
    muted.setOffline(false)
    await f.creator.restart()
    const otherDevice = f.creator.connection.adapter.receive({
      subscriberDID: f.creator.identity.id,
    })
    await otherDevice.ack?.(futureFrame)
    await expect
      .poll(async () =>
        (await f.wire.store.fetch({ recipientDID: f.creator.identity.id })).messages.some(
          (message) => message.sequenceID === futureFrame,
        ),
      )
      .toBe(false)
    const acknowledged = await f.wire.store.fetch({ recipientDID: f.creator.identity.id })
    const afterOtherDeviceAck = acknowledged.messages.filter(
      (message) => message.sequenceID === futureFrame,
    )
    expect(afterOtherDeviceAck).toEqual([])
    otherDevice.return?.()
    muted.setOffline(true)
    await carol.peer.protocol('chat').dispatch('chat/changed', { data: { unopened: true } })
    const unopened = sent.publications.at(-1)
    if (unopened == null) throw new Error('Missing unopened mailbox frame')
    const unopenedEpoch = carol.crypto.epoch()
    await advance(f.creator)
    await f.creator.close()
    allowCatchUp = true
    await device.restart()
    expect(device.crypto.epoch()).toBeGreaterThan(unopenedEpoch)
    await expect(device.crypto.unwrap({ bytes: unopened.payload })).rejects.toBeInstanceOf(Error)
    expect(device.plaintexts).not.toContainEqual({ unopened: true })
    await carol.peer.resync()
    muteMailbox = true
    await carol.peer.protocol('chat').dispatch('chat/changed', { data: { expire: true } })
    const expiryFrame = sent.publications.at(-1)
    if (expiryFrame == null) throw new Error('Missing expiring mailbox frame')
    await expect
      .poll(() => deliveries.some((message) => message.sequenceID === expiryFrame.sequenceID))
      .toBe(true)
    expect(
      (await f.wire.store.fetch({ recipientDID: device.identity.id })).messages.map(
        (message) => message.sequenceID,
      ),
    ).toContain(expiryFrame.sequenceID)
    const at = Date.now()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(at + 29 * 24 * 60 * 60 * 1000)
      const expired = await f.wire.store.purge({ olderThan: 0 })
      expect(expired).toContain(expiryFrame.sequenceID)
      expect(
        (await f.wire.store.fetch({ recipientDID: device.identity.id })).messages.map(
          (message) => message.sequenceID,
        ),
      ).not.toContain(expiryFrame.sequenceID)
    } finally {
      vi.useRealTimers()
    }
  },
)

test.each(['ordinary', 'registry'] as const)(
  'every member path retains its actual sealing node (%s)',
  async (variant) => {
    const devices = await activationDeviceIdentities()
    const sealed = new Map<string, string>()
    const publications: Array<HubPublishParams> = []
    const ownPublications: Array<Array<HubPublishParams>> = []
    let chainID: Uint8Array = new Uint8Array()
    let delayReply = false
    let heldReplies = 0
    const release = Promise.withResolvers<void>()
    const outboxEntered = Promise.withResolvers<void>()
    const outboxRelease = Promise.withResolvers<void>()
    const outboxLanded = Promise.withResolvers<void>()
    const outboxFail = Promise.withResolvers<void>()
    let holdOutbox = true
    const hooks: ActivationHooks = {
      params: (params) => ({
        ...params,
        handlers: {
          chat: {
            ...params.handlers.chat,
            'chat/double': async () => {
              if (delayReply) {
                heldReplies++
                await release.promise
              }
              return { delayed: true }
            },
          },
        },
      }),
      crypto: (crypto) => ({
        ...crypto,
        wrap: async (request) => {
          const key = await crypto.hubEpochKey()
          const payload = await crypto.wrap(request)
          sealed.set(toB64(payload), toB64U(deriveNodeID({ chainID, publicKey: key.publicKey })))
          return payload
        },
      }),
      hub: (hub) => {
        const own: Array<HubPublishParams> = []
        ownPublications.push(own)
        const transport = {
          ...withholdLiveCommitTraffic(hub),
          publish: async (request: HubPublishParams) => {
            if (request.transition == null) {
              publications.push(request)
              own.push(request)
            }
            if (request.transition == null && request.retain === 'log' && holdOutbox) {
              holdOutbox = false
              outboxEntered.resolve()
              await outboxRelease.promise
              await hub.publish(request)
              outboxLanded.resolve()
              await outboxFail.promise
              throw new Error('Outbox publication reply lost')
            }
            return hub.publish(request)
          },
        }
        return transport
      },
    }
    const f = await activationScenario({
      variant,
      cleanup,
      identity: devices.identity,
      creatorHooks: {
        ...hooks,
        hub: (hub) => hooks.hub?.(withholdCommitTraffic(hub)) ?? hub,
      },
    })
    await f.creator.peer.resync()
    chainID = fromB64U((await proof(f.creator)).chainID)
    const admission = await f.prepareAdmission({
      member: f.creator,
      identity: devices.device,
      permission: 'admin',
      keyPackageBundle: devices.keyPackageBundle,
      hooks,
    })
    const observer = await f.invite({ member: f.creator, hooks })
    await observer.peer.resync()
    await sendReady({
      peer: f.creator.peer,
      send: () =>
        f.creator.peer.protocol('chat').dispatch('chat/changed', { data: { parent: true } }),
    })
    const parentFrame = publications.at(-1)
    if (parentFrame == null) throw new Error('Missing original member frame')
    const parentClient = await f.creator.peer.protocol('chat').to(observer.identity.id)
    await parentClient.request('chat/double', { param: {} })
    const delayedClient = await observer.peer.protocol('chat').to(f.creator.identity.id)
    cleanup.push(async () => {
      release.resolve()
      outboxRelease.resolve()
      outboxFail.resolve()
    })
    delayReply = true
    const delayed = delayedClient.request('chat/double', { param: {} })
    void delayed.catch(() => {})
    await expect.poll(() => heldReplies).toBe(1)
    const beforeLateReply = ownPublications[0]?.length ?? 0
    release.resolve()
    delayReply = false
    await delayed
    await expect.poll(() => ownPublications[0]?.length ?? 0).toBeGreaterThan(beforeLateReply)
    await f.creator.close()
    const device = await admission.admit()
    await device.peer.resync()
    const parent = await proof(device)
    const devicePublications = ownPublications.at(-1)
    await device.peer.protocol('chat').dispatch('chat/posted', { data: { outbox: true } })
    await outboxEntered.promise
    await advance(device)
    await device.peer.resync()
    const child = await proof(device)
    expect(child.nodeID).not.toBe(parent.nodeID)
    expect((await device.stores.stores.anchorStore.load())?.anchor).toEqual(
      (await f.creator.stores.stores.anchorStore.load())?.anchor,
    )
    await sendReady({
      peer: device.peer,
      send: () => device.peer.protocol('chat').dispatch('chat/changed', { data: { child: true } }),
    })
    outboxRelease.resolve()
    await outboxLanded.promise
    await device.connection.disconnect()
    await device.connection.adapter.retryNow()
    await device.peer.resync()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      outboxFail.resolve()
      await setImmediate()
      await vi.advanceTimersByTimeAsync(1000)
      await drainUntil({
        done: async () => (await device.outbox.list()).length === 0,
        description: 'rebuilt child outbox publication',
      })
    } finally {
      vi.useRealTimers()
    }
    const outboxAttempts = devicePublications?.filter((frame) => frame.retain === 'log')
    expect(outboxAttempts).toHaveLength(2)
    expect(outboxAttempts?.map((frame) => frame.node)).toEqual([parent.nodeID, child.nodeID])
    expect(outboxAttempts?.[1]?.payload).not.toEqual(outboxAttempts?.[0]?.payload)
    expect(publications.at(-1)?.node).toBe(child.nodeID)
    await observer.peer.resync()
    const childClient = await device.peer.protocol('chat').to(observer.identity.id)
    await childClient.request('chat/double', { param: {} })
    const topicID = parentFrame.topicID
    f.wire.rateLimitNextPublication(topicID)
    const attemptOffset = f.wire.publicationAttempts.length
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const sending = device.peer.protocol('chat').dispatch('chat/posted', {
        data: { paced: true },
      })
      void sending.catch(() => {})
      await drainUntil({
        done: async () => f.wire.publicationAttempts.length > attemptOffset,
        description: 'rate-limited member publication',
      })
      const firstAttempt = f.wire.publicationAttempts[attemptOffset]
      if (firstAttempt?.chain?.kind !== 'member')
        throw new Error('Missing paced member publication')
      const original = { payload: firstAttempt.payload, node: firstAttempt.chain.nodeID }
      expect(original.node).toBe(child.nodeID)
      let advanceSettled = false
      const advancing = advance(device)
      void advancing
        .finally(() => {
          advanceSettled = true
        })
        .catch(() => {})
      await drainUntil({
        done: async () => advanceSettled,
        description: 'handle advance during paced retry',
      })
      await advancing
      expect((await proof(device)).nodeID).not.toBe(original.node)
      await vi.advanceTimersByTimeAsync(1000)
      await sending
      await drainUntil({
        done: async () => (await device.outbox.list()).length === 0,
        description: 'paced publication acknowledgement',
      })
      const retriedAttempt = f.wire.publicationAttempts
        .slice(attemptOffset + 1)
        .find((attempt) => toB64(attempt.payload) === toB64(original.payload))
      if (retriedAttempt?.chain?.kind !== 'member') throw new Error('Missing adapter-paced retry')
      const retry = { payload: retriedAttempt.payload, node: retriedAttempt.chain.nodeID }
      expect(retry.payload).toEqual(original.payload)
      expect(retry.node).toBe(original.node)
    } finally {
      vi.useRealTimers()
    }
    const sealingNodes = publications.map((frame) => sealed.get(toB64(frame.payload)))
    expect(sealingNodes.every((node) => node != null)).toBe(true)
    expect(publications.map((frame) => frame.node)).toEqual(sealingNodes)
    expect(publications.some((frame) => frame.node === parent.nodeID)).toBe(true)
    expect(publications.some((frame) => frame.node === child.nodeID)).toBe(true)
    expect(new Set(publications.map((frame) => frame.topicID)).size).toBeGreaterThan(1)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'empty acknowledged bindings survive reconnect and cursor replacement (%s)',
  async (variant) => {
    let missing = false
    let topicID = ''
    let cursorBackend: AppCursorStore | undefined
    const binds: Array<unknown> = []
    const hooks: ActivationHooks = {
      params: (params) => {
        cursorBackend = params.appCursorStore
        return {
          ...params,
          appCursorStore: {
            load: async (key) => {
              if (cursorBackend == null) throw new Error('Missing host cursor store')
              return cursorBackend.load(key)
            },
            save: async (value) => {
              if (cursorBackend == null) throw new Error('Missing host cursor store')
              await cursorBackend.save(value)
            },
          },
        }
      },
      hub: (hub) => {
        const chain = hub.chain
        if (chain == null) throw new Error('Missing authenticated chain')
        return {
          ...hub,
          chain: {
            ...chain,
            bind: async (request) => {
              if (missing) binds.push(request)
              return chain.bind(request)
            },
          },
          subscribe: async (request) => {
            if (missing && request.topicID === topicID) throw new TopicNotBoundError()
            await hub.subscribe(request)
          },
        }
      },
    }
    const f = await activationScenario({ variant, cleanup, creatorHooks: hooks })
    await f.creator.peer.resync()
    const slot = await f.creator.stores.stores.anchorStore.load()
    const savedProof = await proof(f.creator)
    if (slot == null) throw new Error('Missing anchor')
    topicID = deriveBoundTopicID({
      chainID: fromB64U(savedProof.chainID),
      tag: protocolTopic({ ...slot.anchor, protocol: 'chat' }),
    })
    const key = cursorKey({ source: f.source.logSource, topicID, proved: savedProof })
    expect(await f.creator.stores.stores.appCursorStore.load(key)).toBeNull()
    missing = true
    await expect(f.creator.peer.resync()).rejects.toBeInstanceOf(Error)
    cursorBackend = createMemoryPeerStoresFixture().stores.appCursorStore
    await f.creator.outbox.putCommitCursor(null)
    await f.creator.connection.disconnect()
    await f.creator.connection.adapter.retryNow()
    await expect(f.creator.peer.resync()).rejects.toBeInstanceOf(Error)
    expect(binds).toEqual([])
    expect(f.creator.notices).toContainEqual(
      expect.objectContaining({
        kind: 'rollbackSuspected',
        nodeID: savedProof.nodeID,
        epoch: savedProof.epoch,
      }),
    )
    missing = false
    await f.creator.peer.resync()
    missing = true
    await expect(f.creator.peer.resync()).rejects.toBeInstanceOf(Error)
    expect(binds).toEqual([])
  },
)

test.each(['ordinary', 'registry'] as const)(
  'a restored parent ignores a future cursor after child proof persistence (%s)',
  async (variant) => {
    const devices = await activationDeviceIdentities()
    const f = await activationScenario({
      variant,
      cleanup,
      approveController: true,
      identity: devices.identity,
      creatorHooks: { hub: withholdLiveCommitTraffic },
    })
    await f.creator.peer.resync()
    let interrupt = false
    const traffic = restrictedTraffic()
    const admission = await f.prepareAdmission({
      member: f.creator,
      identity: devices.device,
      keyPackageBundle: devices.keyPackageBundle,
      permission: 'admin',
      hooks: {
        hub: traffic.wrap,
        params: (params) => ({
          ...params,
          appOutbox: {
            ...params.appOutbox,
            putCommitCursor: async (cursor) => {
              if (interrupt && cursor?.epoch === 2)
                throw new Error('Child cursor write interrupted')
              await params.appOutbox.putCommitCursor(cursor)
            },
          },
        }),
      },
    })
    await f.creator.close()
    const device = await admission.admit()
    await device.peer.resync()
    const snapshot = await device.snapshot()
    const parent = await proof(device)
    interrupt = true
    await device.close()
    await f.creator.restart()
    await advance(f.creator)
    await f.creator.close()
    await device.restart({ resync: false })
    await expect(device.peer.resync()).rejects.toThrow('Child cursor write interrupted')
    const child = await proof(device)
    expect(child.epoch).toBe(2)
    expect((await device.outbox.getCommitCursor())?.epoch).toBe(1)
    interrupt = false
    await device.restart()
    const future = await device.outbox.getCommitCursor()
    if (future == null) throw new Error('Missing future cursor')
    expect(future.epoch).toBe(child.epoch)
    await device.outbox.putCommitCursor(future)
    traffic.fetches.splice(0)
    await device.restart({ snapshot })
    const parentFetch = traffic.fetches.find((request) => request.node === parent.nodeID)
    expect(parentFetch).toMatchObject({ node: parent.nodeID, requireBound: parent.chainID })
    expect(parentFetch?.after).toBeUndefined()
    expect(device.crypto.epoch()).toBe(2)
    expect(await device.outbox.getCommitCursor()).toEqual(future)
  },
)

test.each(['ordinary', 'registry'] as const)(
  'external opens and imported cursors stay outside peer binding evidence (%s)',
  async (variant) => {
    const f = await activationScenario({ variant, cleanup })
    await f.creator.peer.resync()
    const bob = await f.invite({ member: f.creator })
    await bob.peer.resync()
    const saved = await bob.snapshot()
    const slot = await bob.stores.stores.anchorStore.load()
    const proved = await proof(bob)
    if (slot == null) throw new Error('Missing anchor')
    const topicID = deriveBoundTopicID({
      chainID: fromB64U(proved.chainID),
      tag: protocolTopic({ ...slot.anchor, protocol: 'chat' }),
    })
    const externalPending = new Map<string, PendingAppFrame>()
    let externalSaved = structuredClone(saved)
    const externalHandle = await restoreGroupState({ serialized: saved })
    const externalCrypto = createGroupCrypto({
      access: simpleHandleAccess({
        handle: () => externalHandle,
        adopt: async () => {
          throw new Error('Unexpected external membership replacement')
        },
      }),
      pending: {
        list: async () => [...externalPending.values()],
        complete: async (id) => {
          externalPending.delete(id)
        },
        persistOpened: async (state, record) => {
          externalSaved = mergeReceiveState(externalSaved, state)
          externalPending.set(record.frame.id, structuredClone(record))
        },
      },
    })
    const aad = encodeAppAAD({ topicID, intent: 'log' })
    const bytes = await f.creator.crypto.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { external: true } }),
      aad,
    })
    await externalCrypto.unwrap({
      bytes,
      expectedAAD: aad,
      frame: {
        id: 'external-open',
        topicID,
        protocol: 'retired',
        position: '999999999999',
        segment: 0,
      },
    })
    expect(await externalCrypto.pending?.list()).toHaveLength(1)
    expect(externalSaved.mlsState).not.toEqual(saved.mlsState)
    expect(await bob.pending.list()).toEqual([])
    const isolated = createMemoryPeerStoresFixture()
    await isolated.stores.appCursorStore.save({
      source: f.source.logSource,
      topicID,
      position: '999999999999',
    })
    expect(
      await isolated.stores.appCursorStore.load(
        cursorKey({ source: f.source.logSource, topicID, proved }),
      ),
    ).toBeNull()
    await bob.close()
    let bindingAttempts = 0
    const fresh = await f.open({
      identity: bob.identity,
      snapshot: saved,
      stores: isolated,
      hooks: {
        hub: (hub) => {
          const chain = hub.chain
          if (chain == null) throw new Error('Missing authenticated chain')
          return {
            ...hub,
            chain: {
              ...chain,
              bind: async () => {
                bindingAttempts++
                throw new TopicNotBoundError()
              },
            },
            subscribe: async (request) => {
              if (request.topicID === topicID) throw new TopicNotBoundError()
              return hub.subscribe(request)
            },
          }
        },
      },
    })
    await expect(fresh.peer.resync()).rejects.toBeInstanceOf(Error)
    expect(bindingAttempts).toBeGreaterThan(0)
    expect(fresh.notices.filter((notice) => notice.kind === 'rollbackSuspected')).toEqual([])
    expect(await externalCrypto.pending?.list()).toHaveLength(1)
  },
)
