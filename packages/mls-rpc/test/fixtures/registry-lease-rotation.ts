import { decodeClientState, encodeClientState, type GroupHandle, restoreGroup } from '@kumiai/mls'
import {
  type AppOutbox,
  decodeAppAAD,
  type GroupMLS,
  type GroupPeerParams,
  type GroupProcedureHandlers,
  type LogHub,
  type OpenedDeliveryContext,
} from '@kumiai/rpc'
import { expect } from 'vitest'

import { decodeAutoRotationCandidate } from '../../src/auto-rotation.js'
import * as api from '../../src/index.js'
import type { GroupKey, MemoryTransaction } from '../../src/persistence-types.js'
import { type createRegistryFixture, registryFixtureObserveRestoredControl } from './registry.js'
import { restoreMemoryControlHandle } from './sealed-memory-mls.js'
import { createVersionedGroupPeer as createGroupPeer } from './versioned-peer.js'

export async function startLeaseRotationPeer(params: {
  mode: 'real-mls' | 'double'
  hub?: LogHub & { published: Array<{ topicID: string; payload: Uint8Array }> }
  onPing?: () => void
  configureMLS?: (mls: GroupMLS) => GroupMLS
  suspendControl?: true
  fixture: Awaited<ReturnType<typeof createRegistryFixture>>
  key: GroupKey
  outbox: AppOutbox
  handler?: GroupProcedureHandlers<
    {
      posted: { type: 'event'; retain: 'log'; data: { type: 'object' } }
    },
    MemoryTransaction
  >['posted']
  otherHandler?: () => Promise<void>
  openedDeliveryContext?: OpenedDeliveryContext
  recovery?: GroupPeerParams<Record<string, never>>['recovery']
  freezeHub?: boolean
  unobligated?: boolean
  withoutPending?: boolean
  onAppDrainAbandoned?: GroupPeerParams<Record<string, never>>['onAppDrainAbandoned']
}) {
  const { mode, fixture, key } = params
  const { FakeHub } = (await import(
    new URL('../../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
  )) as {
    FakeHub: new () => LogHub & {
      published: Array<{ topicID: string; payload: Uint8Array }>
    }
  }
  const hub = params.hub ?? new FakeHub()
  const wire = params.freezeHub
    ? Object.freeze<LogHub>({
        publish: (...args) => hub.publish(...args),
        fetchTopic: (...args) => hub.fetchTopic(...args),
        subscribe: (...args) => hub.subscribe?.(...args),
        unsubscribe: (...args) => hub.unsubscribe?.(...args),
        receive: (...args) => hub.receive(...args),
      })
    : hub
  const target = { targetID: 'lease-rotation-hub', topicID: 'lease-rotation-commits' }
  let mls: GroupMLS | undefined
  let peerMLS: GroupMLS | undefined
  let receiver: GroupHandle | undefined
  let receiverSnapshot:
    | { state: Uint8Array; credential: GroupHandle['credential']; ledger: Array<string> }
    | undefined
  // The fixture provider independently retains raw keys before sender reservation.
  registryFixtureObserveRestoredControl(fixture, (handle) => {
    if (receiverSnapshot !== undefined || handle.epoch === 0n) return
    receiverSnapshot = {
      state: encodeClientState(handle.state),
      credential: structuredClone(handle.credential),
      ledger: handle.ledgerTokens,
    }
  })
  const restore = async (bytes: Uint8Array) => {
    const candidate = decodeAutoRotationCandidate(bytes)
    const state = decodeClientState(candidate.state)
    if (state === undefined) throw new Error('Missing rotation candidate state')
    const options = {
      state,
      credential: candidate.credential,
      ledgerEntries: candidate.ledger,
      options: fixture.environment.options,
    }
    const restoreHandle = mode === 'double' ? restoreMemoryControlHandle : restoreGroup
    // Keep an independent receiver before the adopted sender consumes its fresh range.
    receiver = await restoreHandle({ ...options, state: structuredClone(state) })
    return restoreHandle(options)
  }
  const rawAccess = await fixture.registry.access(key.groupID)
  const groupCrypto = api.createGroupCrypto({ access: rawAccess })
  const owner = await api.createRegistryPeer<MemoryTransaction>({
    registry: fixture.registry,
    key,
    recovery: fixture.environment,
    target,
    continuation: api.createRecoveryContinuationPort({
      registry: fixture.registry,
      persistence: fixture.device.groups,
    }),
    createMLS: async (key) => {
      mls = await api.createRegistryGroupMLS({
        registry: fixture.registry,
        key,
        recovery: fixture.environment,
        target,
        identity: fixture.identity,
        entrySlot: api.createLedgerEntrySlot(),
      })
      return mls
    },
    createPeer: async (key, options) => {
      const access = rawAccess
      const ports = fixture.device.groups.ports(key)
      const build = api.createControlBuildPort({
        access,
        control: ports.control,
        resolveBuild: async () => ({ kind: 'rotation' }),
        now: Date.now,
        newID: () => crypto.randomUUID(),
      })
      peerMLS = params.configureMLS?.(options.mls) ?? options.mls
      const peerParams = {
        ...options,
        mls: peerMLS,
        suspendControl: params.suspendControl,
        ...(params.suspendControl ? { recoveryOnly: false } : {}),
        openedDeliveryContext: options.openedDeliveryContext ?? params.openedDeliveryContext,
        hub: wire,
        onAppDrainAbandoned: params.onAppDrainAbandoned,
        recovery: params.recovery,
        crypto: params.withoutPending ? { ...groupCrypto, pending: undefined } : groupCrypto,
        control: ports.control,
        anchorStore: ports.anchor,
        appCursorStore: ports.cursor,
        appOutbox: params.outbox,
        appPublication: api.createRegistryAppPublication(rawAccess),
        appOutboxLimit: 4,
        localDID: fixture.identity.id,
        protocols: {
          ...(params.otherHandler
            ? ({
                other: { posted: { type: 'event', retain: 'log', data: { type: 'object' } } },
              } as const)
            : {}),
          chat: {
            posted: { type: 'event', retain: 'log', data: { type: 'object' } },
            ping: { type: 'event', data: { type: 'object' } },
          },
        } as const,
        handlers: {
          ...(params.otherHandler ? { other: { posted: params.otherHandler } } : {}),
          chat: { posted: params.handler ?? (async () => {}), ping: params.onPing ?? (() => {}) },
        },
        prepareBuild: build.prepareBuild,
        validation: api.createControlValidationPort({
          access,
          identity: fixture.identity,
          options: fixture.environment.options,
          restoreCandidate: restore,
        }),
        readEvidence: () => fixture.device.groups.readEvidence(key),
        adopt: api.createControlAdoptionPort({
          access,
          control: ports.control,
          restoreCandidate: restore,
        }).adopt,
        deliverWelcome: async () => {},
      }
      return params.unobligated
        ? createGroupPeer({ ...peerParams, protocols: {}, handlers: {} })
        : createGroupPeer(peerParams)
    },
  })
  return {
    owner,
    crypto: groupCrypto,
    hub,
    mls: () => {
      if (mls === undefined) throw new Error('Missing peer MLS')
      return peerMLS ?? mls
    },
    frames() {
      return hub.published.filter((frame) => {
        const aad = groupCrypto.frameAAD(frame.payload)
        return aad !== null && decodeAppAAD(aad)?.intent === 'log'
      })
    },
    async open(frame: { payload: Uint8Array }) {
      if (receiver === undefined) {
        if (receiverSnapshot === undefined) throw new Error('Missing independent receiver snapshot')
        const state = decodeClientState(receiverSnapshot.state)
        if (state === undefined) throw new Error('Invalid independent receiver snapshot')
        receiver = await (mode === 'double' ? restoreMemoryControlHandle : restoreGroup)({
          state,
          credential: receiverSnapshot.credential,
          ledgerEntries: receiverSnapshot.ledger,
          options: fixture.environment.options,
        })
      }
      const aad = groupCrypto.frameAAD(frame.payload)
      if (aad === null) throw new Error('Missing application AAD')
      expect(groupCrypto.frameEpoch(frame.payload)).toBe(1)
      expect(decodeAppAAD(aad)).toMatchObject({ intent: 'log' })
      return receiver.decrypt({ message: frame.payload, expectedAAD: aad })
    },
  }
}
