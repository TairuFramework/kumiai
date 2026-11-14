import type { createGroupPeer as CreateGroupPeer, LogHub } from '@kumiai/rpc'
import { bindDurableClock, durableClockOf } from '@kumiai/rpc'
import { versionedPeerFactory } from '@kumiai/rpc-conformance/testing'
import { afterEach, expect, test, vi } from 'vitest'

import { createRegistryAppPublication } from '../src/app-publication.js'
import * as api from '../src/index.js'
import { GroupStateConflictError } from '../src/persistence-errors.js'
import {
  createAsyncLocalOwnershipContext,
  openedDeliveryContext,
} from './fixtures/ownership-context.js'
import { registryFixtureSourceDiagnostics } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'

const { createGroupPeer: rawCreateGroupPeer } = (await import(
  new URL('../../rpc/src/peer.ts', import.meta.url).href
)) as { createGroupPeer: typeof CreateGroupPeer }
const createGroupPeer = versionedPeerFactory(rawCreateGroupPeer)
const { FakeHub } = (await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub }

afterEach(() => vi.restoreAllMocks())

async function drainAfterFailStop(pending: Promise<unknown> | undefined, fault: Error) {
  try {
    await pending
  } catch (error) {
    if (error === fault) return
    if (
      error instanceof AggregateError &&
      error.errors.length > 0 &&
      error.errors.every((item: unknown) => item === fault)
    )
      return
    throw error
  }
}

test.each([
  ['real-mls', false],
  ['real-mls', true],
  ['double', false],
  ['double', true],
] as const)(
  'registry fail-stop revokes a peer while subscription retries sleep (%s, context=%s)',
  async (mode, suppliedContext) => {
    const group = await createRegistryCryptoGroup(mode, 'subscribe-fail-stop', 1, {
      ownershipContext: suppliedContext ? createAsyncLocalOwnershipContext() : undefined,
    })
    const f = group.fixture()
    const hub = new FakeHub()
    const subscribe = vi.spyOn(hub, 'subscribe').mockRejectedValue(new Error('Hub unavailable'))
    const target = { targetID: 'authority-hub', topicID: 'authority-commits' }
    const fault = new GroupStateConflictError('Conflicting owner proof')
    let owner: api.RegistryPeer | undefined
    try {
      owner = await api.createRegistryPeer({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        target,
        continuation: api.createRecoveryContinuationPort({
          registry: f.registry,
          persistence: f.device.groups,
        }),
        createMLS: (key, _handoff, options) =>
          api.createRegistryGroupMLS({
            registry: f.registry,
            key,
            recovery: f.environment,
            identity: f.identity,
            entrySlot: api.createLedgerEntrySlot(),
            ...options,
          }),
        createPeer: async (key, options) => {
          const access = await f.registry.access(key.groupID)
          const ports = f.device.groups.ports(key)
          return createGroupPeer({
            openedDeliveryContext,
            ...options,
            hub,
            crypto: api.createGroupCrypto({ access }),
            control: ports.control,
            anchorStore: ports.anchor,
            appCursorStore: ports.cursor,
            appOutbox: ports.outbox,
            appPublication: createRegistryAppPublication(access),
            appOutboxLimit: 16,
            localDID: f.identity.id,
            protocols: {},
            handlers: {},
            validation: api.createControlValidationPort({
              access,
              identity: f.identity,
              options: f.environment.options,
            }),
            readEvidence: () => f.device.groups.readEvidence(key),
            prepareBuild: bindDurableClock(Reflect.get(access, durableClockOf), async () => {
              throw new Error('Unexpected control build')
            }),
            adopt: bindDurableClock(Reflect.get(access, durableClockOf), async () => {
              throw new Error('Unexpected control adoption')
            }),
            deliverWelcome: async () => {},
            onSubscribeFailed: () => {},
          })
        },
      })
      await owner.ready
      expect(owner.status(), 'ordinary startup produces a usable peer').toEqual({ kind: 'running' })
      expect(owner.peer()).not.toBeNull()
      await vi.waitFor(() => {
        expect(subscribe.mock.calls.length, 'live source starts hub subscriptions').toBeGreaterThan(
          0,
        )
      })
      registryFixtureSourceDiagnostics(f).failStop(fault)
      expect.soft(owner.status(), 'fail-stop synchronously revokes the source peer').toEqual({
        kind: 'source-revoked',
        error: fault,
      })
      subscribe.mockClear()
      await new Promise((resolve) => setTimeout(resolve, 175))
      expect
        .soft(subscribe, 'fail-stop fences sleeping subscription retries')
        .not.toHaveBeenCalled()
      expect.soft(owner.status(), 'fail-stop propagates the first source refusal').toEqual({
        kind: 'source-revoked',
        error: fault,
      })
    } finally {
      owner?.dispose()
      await Promise.all([
        drainAfterFailStop(owner?.drained(), fault),
        drainAfterFailStop(group.close(), fault),
      ])
    }
  },
)
