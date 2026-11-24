import { randomIdentity } from '@kokuin/token'
import { encodeEventFrame } from '@kumiai/broadcast'
import * as mlsAPI from '@kumiai/mls'
import {
  commitInvite,
  commitKeyRotation,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeClientState,
  processWelcome,
} from '@kumiai/mls'
import type { ConfirmedRecoveryHandoff, LogHub, ReceiveLaneEnded, RecoveryEvent } from '@kumiai/rpc'
import * as rpcAPI from '@kumiai/rpc'
import {
  bindDurableClock,
  commitTopic,
  decodeCommitFrame,
  decodeHandshakeFrame,
  durableClockOf,
  encodeCommitFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  openedDeliveryBinding,
  PeerRemovedError,
  runOpenedDelivery,
} from '@kumiai/rpc'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import { createRegistryAppPublication } from '../src/app-publication.js'
import type { EntryReads } from '../src/entry-capability.js'
import * as api from '../src/index.js'
import type { PendingAppFrame } from '../src/persistence-types.js'
import * as recoveryAPI from '../src/recovery.js'
import {
  createVerdictJudge,
  RecoveryCandidateError,
  restoreRecoveryCandidate,
} from '../src/recovery.js'
import {
  decodeCapturedRecoveryCandidate,
  encodeCapturedRecoveryCandidate,
} from '../src/recovery-codec.js'
import * as publicRecovery from '../src/recovery-public-state.js'
import { validateCapturedRecoveryRecord } from '../src/recovery-record.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { registryRetirement } from '../src/registry/retirement.js'
import { registrySafety } from '../src/registry/safety.js'
import { recoveryTrustFor } from '../src/registry/trust.js'
import * as verdictAPI from '../src/registry/verdict.js'
import { registryPeerExpectedClosure } from '../src/registry-peer-build.js'
import { drainRegistryMaintenance } from '../src/testing.js'
import { copyEntryReads } from './fixtures/entry-reads.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import {
  createAsyncLocalOwnershipContext,
  openedDeliveryContext,
} from './fixtures/ownership-context.js'
import { createPeerDouble as peerDouble } from './fixtures/peerDouble.js'
import { registerUnmanagedFixtureRequest } from './fixtures/recovery-request.js'
import {
  createNotMemberFixture,
  createRegistryFixture,
  registryFixtureCapturedRecovery,
  registryFixtureMutateControl,
  registryFixtureRecoverySource,
} from './fixtures/registry.js'
import { createRegistryRecovery } from './fixtures/registry-recovery.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { type SourceReplayMode, sourceReplayModes } from './fixtures/source-replay.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'

const groupID = 'registry-peer'
const source = { groupID, incarnation: 1 }
const destination = { groupID, incarnation: 2 }
const target = { targetID: 'registry-recovery-hub', topicID: `commits/${groupID}` }
const { FakeHub } = (await import(
  new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub }

async function setup(
  confirmed = true,
  deliverOpened?: (record: PendingAppFrame) => Promise<void>,
  gated = true,
  fixtureMode: SourceReplayMode = { mode: 'real-mls', context: 'absent' },
) {
  const f = await createRegistryFixture({
    mode: fixtureMode.mode,
    ownershipContext:
      fixtureMode.context === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
    setup: 'empty',
    groupID,
    deliverOpened,
    openedDeliveryContext,
    backgroundMaintenance: gated ? 'gated' : undefined,
  })
  const responderIdentity = randomIdentity()
  const genesis = (await createGroup({ identity: f.identity, groupID, ...f.environment.options }))
    .group
  const bundle = await createKeyPackageBundle({ identity: responderIdentity })
  const { invite } = await createInvite({
    group: genesis,
    identity: f.identity,
    recipientDID: responderIdentity.id,
    permission: 'member',
  })
  const added = await commitInvite({ group: genesis, keyPackage: bundle.publicPackage, invite })
  const responder = (
    await processWelcome({
      identity: responderIdentity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      options: f.environment.options,
    })
  ).group
  const own = added.newGroup
  const installed = await registryHandle({
    mode: fixtureMode.mode,
    handle: own,
    options: f.environment.options,
  })
  await f.installRows({
    key: source,
    state: {
      ...source,
      version: 1,
      deleted: false,
      terminal: false,
      epoch: Number(installed.epoch),
      epochAuthenticator: installed.state.keySchedule.epochAuthenticator,
      state: encodeClientState(installed.state),
      credential: installed.credential,
      ledger: installed.ledgerTokens,
      senderHWM: 0,
    },
    trust: recoveryTrustFor(installed, source, null),
  })
  const recovery =
    fixtureMode.mode === 'double'
      ? await registryFixtureCapturedRecovery(f, source, {
          responder: { identity: responderIdentity, group: responder },
        })
      : await createRegistryRecovery({
          format: 'captured',
          recoverySource: await registryFixtureRecoverySource(f, source),
          mode: 'real-mls',
          identity: f.identity,
          options: f.environment.options,
          source: own,
          sourceKey: source,
          sourceTrust: (await f.device.groups.loadTrust(groupID)) ?? undefined,
          responder: { identity: responderIdentity, group: responder },
        })
  if (fixtureMode.mode === 'real-mls')
    await registerUnmanagedFixtureRequest(f.registry, f.device.groups, recovery.record)
  if (confirmed) await f.installRows({ key: source, control: { putRejoin: recovery.record } })
  if (deliverOpened !== undefined) {
    const access = await f.registry.access(groupID)
    const binding = openedDeliveryBinding(access.pending)
    if (binding === undefined) throw new Error('Missing fixture delivery binding')
    binding.attach(openedDeliveryContext, {
      deliver: deliverOpened,
      handoff: async () => {},
      completed: async () => {},
      async prepare() {
        for (const record of await binding.list())
          await binding.claim(record, async () => {
            await runOpenedDelivery(openedDeliveryContext, { key: source }, () =>
              deliverOpened(record),
            )
            await binding.complete(record.frame.id)
          })
        return { remaining: (await binding.list()).length }
      },
    })
  }
  const created: Array<{ key: api.GroupKey; options: api.RegistryPeerOptions }> = []
  let handoff: ((value: ConfirmedRecoveryHandoff) => void) | undefined
  const continuation = api.createRecoveryContinuationPort({
    registry: f.registry,
    persistence: f.device.groups,
  })
  const start = (extra: Partial<Parameters<typeof api.createRegistryPeer>[0]> = {}) =>
    api.createRegistryPeer({
      registry: extra.registry ?? f.registry,
      key: source,
      recovery: f.environment,
      target,
      continuation,
      createMLS: async (key) =>
        api.createRegistryGroupMLS({
          registry: f.registry,
          key,
          recovery: f.environment,
          target,
          identity: f.identity,
          entrySlot: api.createLedgerEntrySlot(),
        }),
      createPeer: async (key, options) => {
        created.push({ key, options })
        handoff = options.onConfirmedRecovery
        return peerDouble()
      },
      ...extra,
    })
  return {
    f,
    recovery,
    responder,
    responderIdentity,
    created,
    start,
    continuation,
    handoff: () => {
      if (handoff === undefined) throw new Error('Missing sink')
      return handoff
    },
  }
}

function endReceive(options: api.RegistryPeerOptions | undefined, ended: ReceiveLaneEnded = {}) {
  expect(options?.onReceiveEnded).toBeTypeOf('function')
  if (options === undefined) throw new Error('Missing peer options')
  options.onReceiveEnded(ended)
}

describe('registry peer receive lane', () => {
  test.each([undefined, new Error('connection lost')])(
    'lane end sets receive-ended and calls the host once: %s',
    async (error) => {
      const s = await setup(false)
      const notices: Array<ReceiveLaneEnded> = []
      const owner = await s.start({ onReceiveEnded: (ended) => notices.push(ended) })
      try {
        await owner.ready
        const ended = error === undefined ? {} : { error }
        endReceive(s.created[0]?.options, ended)
        endReceive(s.created[0]?.options, ended)
        expect(owner.status()).toEqual({ kind: 'receive-ended', ...ended })
        expect(notices).toEqual([ended])
      } finally {
        owner.dispose()
        await owner.drained()
        await s.f.close()
      }
    },
  )

  test('receive-ended beats a later pending-recovery write', async () => {
    const s = await setup(false)
    const owner = await s.start()
    try {
      await owner.ready
      const options = s.created[0]?.options
      const error = new Error('receive stopped')
      endReceive(options, { error })
      await options?.onRecovery?.({
        groupID,
        attemptID: 'pending-recovery',
        trigger: 'automatic',
        phase: 'failed',
        reason: 'error',
        pendingReason: 'no-reply',
      })
      expect(owner.status()).toEqual({ kind: 'receive-ended', error })
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('receive-ended beats a condition refresh', async () => {
    const f = await createNotMemberFixture()
    let owner: api.RegistryPeer | undefined
    let options: api.RegistryPeerOptions | undefined
    try {
      owner = await api.createRegistryPeer({
        registry: f.local().registry,
        key: f.key,
        recovery: f.local().environment,
        target: { targetID: 'diagnostic-hub', topicID: 'diagnostic-commits' },
        continuation: api.createRecoveryContinuationPort({
          registry: f.local().registry,
          persistence: f.local().device.groups,
        }),
        createMLS: async () => f.mls(),
        createPeer: async (_key, captured) => {
          options = captured
          return peerDouble()
        },
      })
      await owner.ready
      endReceive(options)
      expect(options?.onNotMember).toBeTypeOf('function')
      await options?.onNotMember?.(await f.proof())
      expect(await f.local().safety().status(f.key)).toMatchObject({ condition: 'not-member' })
      expect(owner.status()).toEqual({ kind: 'receive-ended' })
    } finally {
      owner?.dispose()
      await owner?.drained()
      await f.close()
    }
  })

  test('the projection does not show switch-blocked over receive-ended', async () => {
    const entered = defer<void>()
    const release = defer<void>()
    const s = await setup(false, async () => {
      entered.resolve()
      await release.promise
    })
    const owner = await s.start()
    try {
      await owner.ready
      const options = s.created[0]?.options
      expect(options?.onReceiveEnded).toBeTypeOf('function')
      const entry = registrySafety(s.f.registry)?.entry
      if (entry === undefined || options === undefined) throw new Error('Missing source')
      await entry.run(
        { groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: null }),
        async (stores) => {
          await stores.incarnation(1).pending.put([
            {
              frame: {
                ...source,
                id: 'receive-ended-drain',
                protocol: 'chat',
                procedure: 'posted',
                topicID: 'original-topic',
                segment: 1,
                position: '1',
              },
              payload: encodeEventFrame({ prc: 'posted', data: {} }),
              senderDID: randomIdentity().id,
              epoch: 1,
              idempotencyKey: 'receive-ended-drain',
            },
          ])
        },
      )
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      options.onConfirmedRecovery({ record: s.recovery.record, completion: Promise.resolve() })
      await entered.promise
      expect(owner.status()).toEqual({
        kind: 'switch-blocked',
        key: source,
        reason: 'opened-records',
        pending: 1,
      })
      endReceive(options)
      expect(owner.status()).toEqual({ kind: 'receive-ended' })
      release.resolve()
      await vi.waitFor(() => {
        expect(owner.installedKey()).toEqual(destination)
        expect(owner.status()).toEqual({ kind: 'running' })
      })
    } finally {
      release.resolve()
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test.each([
    ['receive-ended', 'failed'],
    ['failed', 'receive-ended'],
    ['receive-ended', 'source-revoked'],
    ['source-revoked', 'receive-ended'],
    ['failed', 'source-revoked'],
    ['source-revoked', 'failed'],
  ] as const)('the first terminal holds: %s before %s', async (first, second) => {
    const s = await setup(false)
    const completion = defer<void>()
    const events: Array<RecoveryEvent> = []
    const owner = await s.start({
      onRecovery: (event) => {
        events.push(event)
      },
    })
    const error = new Error('coordinator failed')
    const revoked = new Error('source closed')
    try {
      await owner.ready
      const options = s.created[0]?.options
      expect(options?.onReceiveEnded).toBeTypeOf('function')
      if (options === undefined) throw new Error('Missing source')
      if (first === 'failed' || second === 'failed')
        options.onConfirmedRecovery({ record: s.recovery.record, completion: completion.promise })
      const setTerminal = async (kind: typeof first | typeof second) => {
        if (kind === 'receive-ended') endReceive(options)
        else if (kind === 'source-revoked') options.onSourceRevoked(revoked)
        else {
          completion.reject(error)
          await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({ error })))
        }
      }
      await setTerminal(first)
      await setTerminal(second)
      expect(owner.status()).toEqual(
        first === 'receive-ended'
          ? { kind: first }
          : { kind: first, error: first === 'failed' ? error : revoked },
      )
      owner.dispose()
      expect(owner.status()).toEqual({ kind: 'disposed' })
      if (first === 'failed' || second === 'failed')
        await expect(owner.drained()).rejects.toBe(error)
      else await owner.drained()
    } finally {
      completion.resolve()
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  })

  test('a source revocation echo before dispose is not a coordinator failure', async () => {
    const s = await setup(false)
    const error = new PeerRemovedError('source closed during startup')
    const owner = await s.start({
      createPeer: async (_key, options) => {
        options.onSourceRevoked(error)
        throw error
      },
    })
    try {
      await expect(owner.ready).rejects.toBe(error)
      expect(owner.status()).toEqual({ kind: 'source-revoked', error })
      owner.dispose()
      await expect(owner.drained()).resolves.toBeUndefined()
      expect(owner.status()).toEqual({ kind: 'disposed' })
    } finally {
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  })

  test('a source revocation echo after dispose is not a coordinator failure', async () => {
    const s = await setup(false)
    const completion = defer<void>()
    const owner = await s.start()
    const error = new Error('source closed before disposal')
    try {
      await owner.ready
      const options = s.created[0]?.options
      if (options === undefined) throw new Error('Missing source')
      options.onConfirmedRecovery({ record: s.recovery.record, completion: completion.promise })
      options.onSourceRevoked(error)
      expect(owner.status()).toEqual({ kind: 'source-revoked', error })
      owner.dispose()
      completion.reject(error)
      await expect(owner.drained()).resolves.toBeUndefined()
      expect(owner.status()).toEqual({ kind: 'disposed' })
    } finally {
      completion.resolve()
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  })

  test('a coordinator failure after dispose is rethrown by drained', async () => {
    const s = await setup(false)
    const completion = defer<void>()
    const owner = await s.start()
    const error = new Error('coordinator failed after disposal')
    try {
      await owner.ready
      const options = s.created[0]?.options
      if (options === undefined) throw new Error('Missing source')
      options.onConfirmedRecovery({ record: s.recovery.record, completion: completion.promise })
      owner.dispose()
      completion.reject(error)
      await expect(owner.drained()).rejects.toBe(error)
      expect(owner.status()).toEqual({ kind: 'disposed' })
    } finally {
      completion.resolve()
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  })

  test.each(['same-key', 'recovery-only', 'during-factory'] as const)(
    'a notice from a replaced build is ignored: %s',
    async (path) => {
      const s = await setup(false)
      const notices: Array<ReceiveLaneEnded> = []
      const owner = await s.start({
        resolveTarget: async () => ({
          id: target.targetID,
          commitTopicID: target.topicID,
          hub: new FakeHub(),
        }),
        onReceiveEnded: (ended) => {
          notices.push(ended)
        },
        createPeer: async (key, options) => {
          if (path === 'during-factory' && s.created.length === 1)
            endReceive(s.created[0]?.options, { error: new Error('stale during replacement') })
          s.created.push({ key, options })
          return peerDouble()
        },
      })
      try {
        await owner.ready
        const old = s.created[0]?.options
        expect(old?.onReceiveEnded).toBeTypeOf('function')
        if (old === undefined) throw new Error('Missing source')
        if (path === 'recovery-only') {
          // Rebuild through the manual path with a saved attempt, which cannot move current.
          const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
            mode: 'resync',
            targetID: target.targetID,
            commitTopicID: target.topicID,
            allowOpenFork: false,
          })
          await s.f.installRows({ key: source, control: { strand: { reason: 'retention-gap' } } })
          const running = owner.runManualRecovery(saved)
          void running.catch(() => {})
          await vi.waitFor(() => {
            expect(s.created).toHaveLength(2)
            expect(s.created[1]?.options.recoveryOnly).toBe(true)
            expect(owner.peer()).not.toBeNull()
            expect(owner.status()).toEqual({ kind: 'running' })
          })
          // Stop the recovery-only build without changing incarnation.
          const attempt = registryRetirement(s.f.registry).beginRetirement(source)
          await attempt.drain()
          attempt.settle('rolled-back')
          endReceive(s.created[1]?.options)
          expect(owner.status().kind).not.toBe('receive-ended')
        } else {
          const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
            mode: 'resync',
            targetID: target.targetID,
            commitTopicID: target.topicID,
            allowOpenFork: false,
          })
          expect(await owner.runManualRecovery(saved)).toEqual(source)
          expect(s.created).toHaveLength(2)
          expect(owner.installedKey()).toEqual(source)
          endReceive(old)
          expect(owner.status()).toEqual({ kind: 'running' })
        }
        expect(notices).toEqual([])
      } finally {
        owner.dispose()
        await owner.drained()
        await s.f.close()
      }
    },
  )

  test.each([false, true])(
    'a newly installed build clears receive-ended: ended new lane=%s',
    async (endedNew) => {
      const s = await setup(false)
      const notices: Array<ReceiveLaneEnded> = []
      const freshError = new Error('new lane ended during construction')
      const owner = await s.start({
        onReceiveEnded: (ended) => {
          notices.push(ended)
        },
        createPeer: async (key, options) => {
          if (key.incarnation === 2 && endedNew) endReceive(options, { error: freshError })
          s.created.push({ key, options })
          return peerDouble()
        },
      })
      try {
        await owner.ready
        const old = s.created[0]?.options
        endReceive(old, { error: new Error('old lane ended') })
        await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
        old?.onConfirmedRecovery({ record: s.recovery.record, completion: Promise.resolve() })
        await vi.waitFor(() => {
          expect(owner.installedKey()).toEqual(destination)
          expect(owner.status()).toEqual(
            endedNew ? { kind: 'receive-ended', error: freshError } : { kind: 'running' },
          )
        })
        expect(notices).toHaveLength(endedNew ? 2 : 1)
        if (!endedNew) {
          endReceive(s.created[1]?.options)
          expect(owner.status()).toEqual({ kind: 'receive-ended' })
          expect(notices).toHaveLength(2)
        }
      } finally {
        owner.dispose()
        await owner.drained()
        await s.f.close()
      }
    },
  )

  test('a notice during the factory call belongs to that build', async () => {
    const s = await setup(false)
    const notices: Array<ReceiveLaneEnded> = []
    const error = new Error('factory lane ended')
    const owner = await s.start({
      onReceiveEnded: (ended) => {
        notices.push(ended)
      },
      createPeer: async (key, options) => {
        s.created.push({ key, options })
        if (typeof options.onReceiveEnded === 'function') endReceive(options, { error })
        return peerDouble()
      },
    })
    try {
      await owner.ready
      expect(s.created[0]?.options.onReceiveEnded).toBeTypeOf('function')
      expect(owner.status()).toEqual({ kind: 'receive-ended', error })
      expect(notices).toEqual([{ error }])
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test.each([false, true])('own dispose is silent: creating=%s', async (creating) => {
    const s = await setup(false)
    const entered = defer<void>()
    const release = defer<void>()
    const notices: Array<ReceiveLaneEnded> = []
    const owner = await s.start({
      onReceiveEnded: (ended) => {
        notices.push(ended)
      },
      createPeer: async (key, options) => {
        s.created.push({ key, options })
        entered.resolve()
        if (creating) await release.promise
        const peer = peerDouble()
        return {
          ...peer,
          dispose: async () => {
            endReceive(options)
            await peer.dispose()
          },
        }
      },
    })
    try {
      await entered.promise
      if (!creating) await owner.ready
      expect(s.created[0]?.options.onReceiveEnded).toBeTypeOf('function')
      owner.dispose()
      endReceive(s.created[0]?.options)
      release.resolve()
      await owner.ready
      await owner.drained()
      expect(owner.status()).toEqual({ kind: 'disposed' })
      expect(notices).toEqual([])
    } finally {
      release.resolve()
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  })

  test('a throwing host callback does not break the registry', async () => {
    const s = await setup(false)
    const owner = await s.start({
      onReceiveEnded: () => {
        throw new Error('host failed')
      },
    })
    try {
      await owner.ready
      expect(s.created[0]?.options.onReceiveEnded).toBeTypeOf('function')
      expect(() => endReceive(s.created[0]?.options)).not.toThrow()
      expect(owner.status()).toEqual({ kind: 'receive-ended' })
      expect(owner.installedKey()).toEqual(source)
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('a successful manual recovery installation clears a held coordinator failure', async () => {
    const s = await setup(false)
    const candidate = await s.f.confirmedRecovery(source)
    if (!('format' in candidate.record)) throw new Error('Missing captured recovery')
    const candidateTarget = candidate.record.target
    const owner = await s.start({
      resolveTarget: async (id) => ({
        id,
        hub: new FakeHub(),
        commitTopicID: candidateTarget.topicID,
      }),
      createMLS: (key, _handoff, options) =>
        api.createRegistryGroupMLS({
          registry: s.f.registry,
          key,
          recovery: s.f.environment,
          identity: s.f.identity,
          entrySlot: api.createLedgerEntrySlot(),
          ...options,
        }),
    })
    try {
      await owner.ready
      const error = new Error('old coordinator failed')
      s.handoff()({ record: s.recovery.record, completion: Promise.reject(error) })
      await vi.waitFor(() => {
        expect(owner.status()).toEqual({ kind: 'failed', error })
        expect(owner.peer()).toBeNull()
      })
      const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
        mode: 'resync',
        targetID: candidate.record.target.targetID,
        commitTopicID: candidate.record.target.topicID,
        allowOpenFork: false,
      })
      await s.f
        .manualRecovery()
        .manualRecoveryControl(saved.id)
        .apply(
          { putRejoin: { ...candidate.record, trigger: 'manual', authorisationID: saved.id } },
          'save-manual-choice',
        )
      await expect(owner.runManualRecovery(saved)).resolves.toEqual(destination)
      expect(owner.installedKey()).toEqual(destination)
      expect(owner.status()).toEqual({ kind: 'running' })
      owner.dispose()
      await expect(owner.drained()).resolves.toBeUndefined()
    } finally {
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  })

  test.each(['startup', 'handoff'] as const)(
    'a superseded %s failure cannot latch the selected manual recovery as failed',
    async (phase) => {
      const f = await createRegistryFixture({ mode: 'real-mls', groupID, setup: 'seeded' })
      const entered = defer<void>()
      const release = defer<void>()
      const selecting = defer<void>()
      const created: Array<api.RegistryPeerOptions> = []
      let owner: api.RegistryPeer | undefined
      const spies: Array<{ mockRestore(): void }> = []
      try {
        const ordinary = await f.confirmedRecovery(source, { confirm: phase === 'startup' })
        const candidate = await f.confirmedRecovery(source)
        if (!('format' in ordinary.record) || !('format' in candidate.record))
          throw new Error('Missing captured recovery')
        const candidateTarget = candidate.record.target
        const coordinator = registryRecoveryCoordinator(f.registry)
        const resolve = coordinator.resolveRecoverySwitch.bind(coordinator)
        spies.push(
          vi.spyOn(coordinator, 'resolveRecoverySwitch').mockImplementation(async (record) => {
            if (record.id === ordinary.record.id) {
              entered.resolve()
              await release.promise
            }
            return await resolve(record)
          }),
        )
        owner = await api.createRegistryPeer({
          registry: f.registry,
          key: source,
          recovery: f.environment,
          target: ordinary.record.target,
          continuation: api.createRecoveryContinuationPort({
            registry: f.registry,
            persistence: f.device.groups,
          }),
          resolveTarget: async (id) => ({
            id,
            hub: new FakeHub(),
            commitTopicID: candidateTarget.topicID,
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
          createPeer: async (_key, options) => {
            created.push(options)
            return peerDouble()
          },
        })
        if (phase === 'handoff') {
          await owner.ready
          await f.installRows({ key: source, control: { putRejoin: ordinary.record } })
          created[0]?.onConfirmedRecovery({
            record: ordinary.record,
            completion: Promise.resolve(),
          })
        }
        await entered.promise
        const saved = await f.manualRecovery().authoriseManualRecovery(source, {
          mode: 'resync',
          targetID: candidate.record.target.targetID,
          commitTopicID: candidate.record.target.topicID,
          allowOpenFork: false,
        })
        await f
          .manualRecovery()
          .manualRecoveryControl(saved.id)
          .apply(
            {
              putRejoin: { ...candidate.record, trigger: 'manual', authorisationID: saved.id },
            },
            'save-manual-choice',
          )
        const retirement = registryRetirement(f.registry)
        const assertEntry = retirement.assertEntry.bind(retirement)
        spies.push(
          vi.spyOn(retirement, 'assertEntry').mockImplementation((...args) => {
            assertEntry(...args)
            selecting.resolve()
          }),
        )
        const running = owner.runManualRecovery(saved)
        void running.catch(() => {})
        await selecting.promise
        release.resolve()
        await expect(running).resolves.toEqual(destination)
        expect(owner.installedKey()).toEqual(destination)
        expect(owner.status()).toEqual({ kind: 'running' })
        owner.dispose()
        await expect(owner.drained()).resolves.toBeUndefined()
      } finally {
        release.resolve()
        for (const spy of spies) spy.mockRestore()
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await f.close()
      }
    },
  )
})

test('an ordinary registry peer receives a private rotation producer that stops with its owner', async () => {
  const f = await setup(false)
  const access = vi.spyOn(f.f.registry, 'access')
  const owner = await f.start()
  try {
    await owner.ready
    expect(f.created[0]?.options.internalOperations).toMatchObject({
      bind: expect.any(Function),
      onOutcome: expect.any(Function),
    })
    f.created[0]?.options.internalOperations?.bind({ enqueue: async () => {} })
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    expect(access).not.toHaveBeenCalled()
  } finally {
    owner.dispose()
    await owner.drained()
    await f.f.registry.dispose()
  }
})

describe('registry peer recovery coordination', () => {
  test('publication settlement blocks switching with its durable obligation count', async () => {
    const s = await setup(true, undefined, true)
    const release = defer<void>()
    const capability = registrySafety(s.f.registry)?.entry
    if (capability === undefined) throw new Error('Missing capability')
    const finalise = capability.finaliseCertifiedAppBatch
    let owner: api.RegistryPeer | undefined
    try {
      const state = await s.f.device.groups.loadState(source)
      if (state === null || state.deleted) throw new Error('Missing source')
      const outbox = s.f.device.groups.ports(source).outbox
      await outbox.put({
        seq: 70,
        protocol: 'chat',
        prc: 'posted',
        data: encodeEventFrame({ prc: 'posted', data: {} }),
        status: 'accepted',
        lastAttempt: {
          incarnation: 1,
          epoch: state.epoch,
          segment: 0,
          floor: null,
          attempts: 1,
          publishID: 'original',
          topicID: 'original-topic',
        },
      })
      const current = await s.f.device.groups.loadState(source)
      if (current === null || current.deleted) throw new Error('Missing source')
      expect(
        await outbox.recordSettlement(
          70,
          {
            sequenceID: '42',
            attemptID: 'original',
            topicID: 'original-topic',
            outcome: 'published',
          },
          {
            identity: { ...source, epoch: state.epoch, authenticator: state.epochAuthenticator },
            stateVersion: current.version,
            attemptID: 'original',
          },
        ),
      ).toEqual({ recorded: true })
      capability.finaliseCertifiedAppBatch = async (...args) => {
        await release.promise
        return await finalise(...args)
      }
      owner = await s.start()
      await vi.waitFor(() =>
        expect(owner?.status()).toEqual({
          kind: 'switch-blocked',
          key: source,
          reason: 'publication-settlement',
          pending: 1,
        }),
      )
      expect(owner.installedKey()).toEqual(source)
      expect(s.created.map(({ key }) => key)).toEqual([source])
      release.resolve()
      await owner.ready
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), { timeout: 10000 })
      const events = await capability.read(groupID, (reads) => reads.events(1))
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: 'published',
          occurrence: expect.objectContaining({ position: '42', topicID: 'original-topic' }),
        }),
      )
    } finally {
      release.resolve()
      capability.finaliseCertifiedAppBatch = finalise
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test('automatic retirement consumes authenticated advancing-state authority before fencing a live build', async () => {
    const s = await setup(false, undefined, true)
    let owner: api.RegistryPeer | undefined
    const release = defer<void>()
    const settled = defer<'refused' | 'committed'>()
    const originalSwitch = s.f.registry.switchIncarnation.bind(s.f.registry)
    vi.spyOn(s.f.registry, 'switchIncarnation').mockImplementation(async (...args) => {
      try {
        const result = await originalSwitch(...args)
        settled.resolve('committed')
        await release.promise
        return result
      } catch (error) {
        settled.resolve('refused')
        await release.promise
        throw error
      }
    })
    try {
      const access = await s.f.registry.access(groupID)
      await s.f.acceptedOrdinary(access)
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      const control = await s.f.device.groups.ports(source).control.load()
      expect(control.commitOnce).not.toBeNull()
      const before = await s.f.inspectRows()
      const inspection = vi.spyOn(recoveryAPI, 'inspectRecoveryCapture').mockResolvedValue({
        groupID,
        epoch: s.recovery.record.target.groupInfoEpoch,
        authenticator: Uint8Array.from(s.recovery.record.target.groupInfoAuthenticator),
      })
      const confirmation = vi.spyOn(verdictAPI, 'verifyRegistryResync')
      const retirement = vi.spyOn(registryRetirement(s.f.registry), 'beginRetirement')
      owner = await s.start()
      await owner.ready
      expect(await settled.promise).toBe('refused')
      expect(inspection).toHaveBeenCalledTimes(1)
      expect(confirmation).not.toHaveBeenCalled()
      expect(retirement).not.toHaveBeenCalled()
      expect(await s.f.inspectRows()).toEqual(before)
      expect(await s.f.device.groups.ports(source).control.load()).toEqual(control)
      expect(owner.installedKey()).toEqual(source)
    } finally {
      release.resolve()
      owner?.dispose()
      await owner?.drained().catch(() => {})
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test('cold opened work blocks switching through the suspended source peer', async () => {
    const release = defer<void>()
    const delivered: Array<PendingAppFrame> = []
    const s = await setup(true, async (record) => {
      delivered.push(record)
      await release.promise
    })
    let owner: api.RegistryPeer | undefined
    try {
      const entry = registrySafety(s.f.registry)?.entry
      if (entry === undefined) throw new Error('Missing capability')
      const records = ['one', 'two'].map((id) => ({
        frame: {
          ...source,
          id,
          protocol: 'chat',
          procedure: 'posted',
          topicID: 'original-topic',
          segment: 1,
          position: id,
        },
        payload: encodeEventFrame({ prc: 'posted', data: { text: id } }),
        senderDID: randomIdentity().id,
        epoch: 1,
        idempotencyKey: id,
      }))
      await entry.run(
        { groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: null }),
        async (stores) => {
          await stores.incarnation(1).pending.put(records)
        },
      )
      const access = vi.spyOn(s.f.registry, 'access')
      owner = await s.start()
      let ready = false
      void owner.ready.then(() => {
        ready = true
      })
      await vi.waitFor(() =>
        expect(owner?.status()).toEqual({
          kind: 'switch-blocked',
          key: source,
          reason: 'opened-records',
          pending: 2,
        }),
      )
      expect(owner.peer()).not.toBeNull()
      expect(s.created.map(({ key }) => key)).toEqual([source])
      expect(access).not.toHaveBeenCalled()
      await owner.ready
      expect(ready).toBe(true)
      expect(owner.installedKey()).toEqual(source)
      release.resolve()
      await owner.ready
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), { timeout: 10000 })
      expect(delivered).toEqual(records)
      expect(s.created.map(({ key }) => key)).toEqual([source, destination])
      expect(owner.status()).toEqual({ kind: 'running' })
    } finally {
      release.resolve()
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test('pending recovery events preserve a durable switching block during suspended drainage', async () => {
    const entered = defer<void>()
    const release = defer<void>()
    const delivered: Array<PendingAppFrame> = []
    const s = await setup(false, async (record) => {
      delivered.push(record)
      entered.resolve()
      await release.promise
    })
    const events: Array<RecoveryEvent> = []
    const owner = await s.start({
      onRecovery: (event) => {
        events.push(event)
      },
    })
    try {
      await owner.ready
      const options = s.created[0]?.options
      if (options === undefined) throw new Error('Missing source peer')
      const entry = registrySafety(s.f.registry)?.entry
      if (entry === undefined) throw new Error('Missing capability')
      const record: PendingAppFrame = {
        frame: {
          ...source,
          id: 'suspended',
          protocol: 'chat',
          procedure: 'posted',
          topicID: 'original-topic',
          segment: 1,
          position: '1',
        },
        payload: encodeEventFrame({ prc: 'posted', data: {} }),
        senderDID: randomIdentity().id,
        epoch: 1,
        idempotencyKey: 'suspended',
      }
      await entry.run(
        { groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: null }),
        async (stores) => {
          await stores.incarnation(1).pending.put([record])
        },
      )
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      options.onConfirmedRecovery({ record: s.recovery.record, completion: Promise.resolve() })
      await entered.promise
      const blocked = { kind: 'switch-blocked', key: source, reason: 'opened-records', pending: 1 }
      expect(owner.status()).toEqual(blocked)
      const event: RecoveryEvent = {
        groupID: target.topicID,
        attemptID: s.recovery.record.id,
        trigger: 'automatic',
        phase: 'failed',
        reason: 'error',
        pendingReason: 'no-reply',
      }
      await options.onRecovery?.(event)
      await Promise.resolve()
      expect(events).toEqual([event])
      expect(await entry.read(groupID, (reads) => reads.pendingFrames(1))).toEqual([record])
      expect(owner.status()).toEqual(blocked)
      expect(owner.installedKey()).toEqual(source)
      expect(s.created.map(({ key }) => key)).toEqual([source])
      release.resolve()
      await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
      expect(delivered).toEqual([record])
      expect(owner.status()).toEqual({ kind: 'running' })
    } finally {
      release.resolve()
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('peer factories receive the registry-bound checkpoint service', async () => {
    const s = await setup(false)
    const owner = await s.start()
    try {
      await owner.ready
      const created = s.created[0]
      if (created === undefined) throw new Error('Missing peer factory call')
      const service = created.options.checkpoints
      const records = await service.readRecords()
      const fact = records.find((row) => row.kind === 'fact')
      if (fact?.kind !== 'fact') throw new Error('Missing installed fact')
      expect(await service.signInstalled(fact.id)).toBeInstanceOf(Uint8Array)
      expect(await service.checkpointCoverage(source.groupID)).toMatchObject({
        current: { key: source },
      })
      await expect(
        service.updateRecords({ put: [{ ...fact, id: 'fabricated' }] }),
      ).rejects.toThrow()
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })
  test.each(['return', 'throw', 'reject'] as const)(
    'a terminal handoff failure reaches the live host when its diagnostic callback will %s',
    async (callback) => {
      const s = await setup(false)
      let owner: api.RegistryPeer | undefined
      try {
        const events: Array<RecoveryEvent> = []
        owner = await s.start({
          onRecovery: (event) => {
            events.push(event)
            if (callback === 'throw') throw new Error('Host diagnostic failed')
            if (callback === 'reject') return Promise.reject(new Error('Host diagnostic rejected'))
          },
        })
        await owner.ready
        const error = new api.GroupStateConflictError('Confirmed recovery cannot continue')
        vi.spyOn(
          registryRecoveryCoordinator(s.f.registry),
          'resolveRecoverySwitch',
        ).mockRejectedValue(error)
        await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
        const before = await s.f.inspectRows()
        s.handoff()({ record: s.recovery.record, completion: Promise.resolve() })
        await vi.waitFor(() => expect(owner?.peer()).toBeNull())
        await vi.waitFor(() => expect(events).toHaveLength(1))
        expect(events[0]).toEqual({
          groupID: target.topicID,
          attemptID: s.recovery.record.id,
          trigger: 'automatic',
          phase: 'failed',
          reason: 'error',
          error,
        })
        expect(owner.status()).toEqual({ kind: 'failed', error })
        expect(await s.f.inspectRows()).toEqual(before)
        owner.dispose()
        await expect(owner.drained()).rejects.toBe(error)
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        vi.restoreAllMocks()
        await s.f.close()
      }
    },
  )

  test('an unresolved switch exposes pending state while ready waits without a timeout', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      vi.spyOn(
        registryRecoveryCoordinator(s.f.registry),
        'resolveRecoverySwitch',
      ).mockResolvedValue({ kind: 'pending' })
      const events: Array<RecoveryEvent> = []
      vi.useFakeTimers()
      owner = await s.start({
        onRecovery: (event) => {
          events.push(event)
        },
      })
      let ready = false
      void owner.ready.then(() => {
        ready = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(owner.status()).toEqual({ kind: 'pending' })
      expect(owner.peer()).toBeNull()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(owner.status()).toEqual({ kind: 'pending' })
      expect(ready).toBe(false)
      expect(events).toEqual([])
      owner.dispose()
      await owner.drained()
      expect(owner.status()).toEqual({ kind: 'disposed' })
    } finally {
      owner?.dispose()
      await owner?.drained().catch(() => {})
      vi.useRealTimers()
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test.each([null, 'unsupported-version'] as const)(
    'restart with %s preserves hold policy through normal delivery',
    async (reason) => {
      const s = await setup(false)
      await s.f.installRows({
        key: source,
        control: { controlHold: reason === null ? null : { reason, position: null } },
      })
      const f = await s.f.reopen()
      let owner: api.RegistryPeer | undefined
      try {
        const hub = new FakeHub()
        owner = await api.createRegistryPeer({
          registry: f.registry,
          key: source,
          recovery: f.environment,
          target,
          continuation: api.createRecoveryContinuationPort({
            registry: f.registry,
            persistence: f.device.groups,
          }),
          createMLS: (key) =>
            api.createRegistryGroupMLS({
              registry: f.registry,
              key,
              recovery: f.environment,
              target,
              identity: f.identity,
              entrySlot: api.createLedgerEntrySlot(),
            }),
          createPeer: async (key, options) => {
            const ports = f.device.groups.ports(key)
            return createGroupPeer({
              openedDeliveryContext,
              ...options,
              hub,
              crypto: api.createGroupCrypto({ access: await f.registry.access(key.groupID) }),
              control: ports.control,
              anchorStore: ports.anchor,
              appCursorStore: ports.cursor,
              appOutbox: ports.outbox,
              appPublication: createRegistryAppPublication(await f.registry.access(key.groupID)),
              appOutboxLimit: 16,
              localDID: f.identity.id,
              protocols: {},
              handlers: {},
              validation: api.createControlValidationPort({
                access: await f.registry.access(key.groupID),
                identity: f.identity,
                options: f.environment.options,
                restoreCandidate: async () => {
                  throw new Error('No own candidate expected')
                },
              }),
              readEvidence: () => f.device.groups.readEvidence(key),
              prepareBuild: bindDurableClock(
                Reflect.get(ports.control, durableClockOf),
                async () => {
                  throw new Error('No own build expected')
                },
              ),
              adopt: bindDurableClock(Reflect.get(ports.control, durableClockOf), async () => {
                throw new Error('No own adoption expected')
              }),
              deliverWelcome: async () => {},
            })
          },
        })
        if (reason === 'unsupported-version') {
          await expect(owner.ready).rejects.toThrow('held')
          expect(owner.peer()).toBeNull()
          expect((await f.device.groups.ports(source).control.load()).controlHold?.reason).toBe(
            reason,
          )
        } else {
          await owner.ready
          const peer = owner.peer()
          if (peer === null) throw new Error('Restart did not start a peer')
          await peer.replay()
          expect((await f.device.groups.ports(source).control.load()).controlHold).toBeNull()
          const rotation = await commitKeyRotation(s.responder)
          const topicID = commitTopic(await api.deriveRecoverySecret(s.responder))
          await hub.publish({
            topicID,
            senderDID: s.responderIdentity.id,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.commit,
              payload: encodeCommitFrame({
                commit: rotation.commitMessage,
                sealedEntries: new Uint8Array(),
              }),
            }),
            retain: 'log',
          })
          await vi.waitFor(async () => {
            const control = await f.device.groups.ports(source).control.load()
            expect(control.cursor?.epoch).toBe(Number(rotation.newGroup.epoch))
            expect(control.controlHold).toBeNull()
          })
        }
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await f.close()
        await s.f.close()
      }
    },
  )

  test.each([
    [null, false],
    [null, true],
    ['unsupported-version', false],
    ['unsupported-version', true],
  ] as const)(
    'confirmed recovery with %s and missing switch ID=%s obeys hold policy',
    async (reason, missingID) => {
      const s = await setup(false)
      let owner: api.RegistryPeer | undefined
      try {
        const record = {
          ...s.recovery.record,
          switchMutationID: missingID ? null : s.recovery.record.switchMutationID,
        }
        await s.f.installRows({
          key: source,
          control: {
            putRejoin: record,
            controlHold: reason === null ? null : { reason, position: null },
          },
        })
        const before = await s.f.inspectRows()
        owner = await s.start()
        if (reason === 'unsupported-version') {
          await expect(owner.ready).rejects.toThrow('held')
          expect(await s.f.inspectRows()).toEqual(before)
          expect(owner.peer()).toBeNull()
          if (missingID)
            await expect(
              registryRecoveryCoordinator(s.f.registry).assignSwitchID(record),
            ).rejects.toThrow('held')
        } else {
          await owner.ready
          await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), {
            timeout: 10000,
          })
          const old = await s.f.device.groups.ports(source).control.load()
          expect(old.rejoin?.stage).toBe('adopted')
          expect(old.controlHold).toBeNull()
          if (old.rejoin === null || !('format' in old.rejoin))
            throw new Error('Missing captured adoption')
          expect(await s.f.device.groups.ports(source).control.lastMutation()).toBe(
            old.rejoin.switchMutationID,
          )
          expect((await s.f.device.groups.ports(destination).control.load()).controlHold).toBeNull()
        }
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )

  test.each([null, 'unsupported-version'] as const)(
    'accepted-unadoptable settlement with %s obeys hold policy in one transition',
    async (reason) => {
      const s = await setup(false)
      let owner: api.RegistryPeer | undefined
      try {
        owner = await s.start()
        await owner.ready
        const record = { ...s.recovery.record, ledgerBefore: ['owed-X'] }
        await s.f.installRows({
          key: source,
          control: {
            putRejoin: record,
            controlHold: reason === null ? null : { reason, position: null },
            putOutcomes: [{ id: 'prior', opID: null, at: 1, kind: 'unknown' }],
            putWelcomes: [
              {
                opID: 'owed',
                welcome: new Uint8Array([7]),
                recipients: ['member'],
              },
            ],
          },
        })
        const before = await s.f.inspectRows()
        const settle = s.created[0]?.options.settleAcceptedRecovery
        if (settle === undefined) throw new Error('Missing settlement sink')
        let transitions = 0
        s.f.onPhase('work', () => {
          transitions++
        })
        if (reason === 'unsupported-version') {
          await expect(
            settle(record, record.epochAfter + 1, 'authenticated-leaf', record.epochAfter + 2),
          ).rejects.toThrow('settlement')
          expect(await s.f.inspectRows()).toEqual(before)
          expect(transitions).toBe(0)
          expect(record.requestKey.some((byte) => byte !== 0)).toBe(true)
        } else {
          await settle(record, record.epochAfter + 1, 'authenticated-leaf', record.epochAfter + 2)
          expect(transitions).toBe(1)
          const snapshot = await s.f.device.groups.ports(source).control.load()
          expect(snapshot.controlHold).toBeNull()
          expect(snapshot.rejoin).toBeNull()
          expect(snapshot.recoveryEpochFloor).toBe(record.epochAfter + 2)
          expect(snapshot.settledRejoins).toEqual([
            expect.objectContaining({
              id: record.id,
              kind: 'accepted-unadoptable',
              ledgerBefore: ['owed-X'],
            }),
          ])
          expect(snapshot.outcomes).toContainEqual({
            id: 'prior',
            opID: null,
            at: 1,
            kind: 'unknown',
          })
          expect(snapshot.welcomes.map((row) => row.opID)).toEqual(['owed'])
          expect(record.requestKey.every((byte) => byte === 0)).toBe(true)
          expect(record.candidate.every((byte) => byte === 0)).toBe(true)
        }
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )

  test('resumes a saved confirmed switch through a suspended source peer', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      expect(api.createRegistryPeer).toBeTypeOf('function')
      owner = await s.start()
      await owner.ready
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), { timeout: 10000 })
      expect(s.created.map(({ key }) => key)).toEqual([source, destination])
      expect(s.created[1]?.options).toMatchObject({
        recoveryOnly: false,
        continuation: { source, destination },
        recoveryCompletion: expect.any(Function),
      })
      expect((await s.f.device.groups.ports(source).control.load()).rejoin).toMatchObject({
        stage: 'adopted',
        switchMutationID: s.recovery.record.switchMutationID,
      })
    } finally {
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test('assigns an absent switch ID once before resuming', async () => {
    const s = await setup(false)
    let owner: api.RegistryPeer | undefined
    try {
      await s.f.installRows({
        key: source,
        control: { putRejoin: { ...s.recovery.record, switchMutationID: null } },
      })
      owner = await s.start()
      await owner.ready
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination))
      const record = (await s.f.device.groups.ports(source).control.load()).rejoin
      expect(record).toMatchObject({ stage: 'adopted', switchMutationID: expect.any(String) })
      expect(owner.installedKey()).toEqual(destination)
    } finally {
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test.each(['null', 'client-state'] as const)(
    'starts %s state recovery-only without restoring a handle',
    async (damage) => {
      const s = await setup(false)
      let owner: api.RegistryPeer | undefined
      try {
        if (damage === 'null') {
          const state = await s.f.device.groups.loadState(source)
          if (state === null || state.deleted) throw new Error('Missing state')
          await s.f.installRows({
            key: source,
            state: { ...state, version: state.version + 1, state: null },
          })
        } else await s.f.corruptState(source, damage)
        const restores = s.f.restoreCount(groupID)
        owner = await s.start()
        await owner.ready
        expect(s.created[0]?.options.recoveryOnly).toBe(true)
        expect(s.f.restoreCount(groupID)).toBe(restores)
      } finally {
        owner?.dispose()
        await owner?.drained()
        await s.f.close()
      }
    },
  )

  test('waits for callback completion then installs while source cleanup is pending', async () => {
    const s = await setup(false)
    const completion = defer<void>()
    const drain = defer<void>()
    let owner: api.RegistryPeer | undefined
    try {
      owner = await s.start({
        createPeer: async (key, options) => {
          s.created.push({ key, options })
          return peerDouble(() => (key.incarnation === 1 ? drain.promise : Promise.resolve()))
        },
      })
      await owner.ready
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      s.created[0]?.options.onConfirmedRecovery({
        record: s.recovery.record,
        completion: completion.promise,
      })
      expect((await s.f.device.groups.load(groupID))?.activeIncarnation).toBe(1)
      completion.resolve()
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination))
      expect((await s.f.device.groups.load(groupID))?.activeIncarnation).toBe(2)
      drain.resolve()
      expect(s.created.map(({ key }) => key)).toEqual([source, destination])
    } finally {
      completion.resolve()
      drain.resolve()
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test('a rejected handoff never authorises a write', async () => {
    const s = await setup(false)
    let owner: api.RegistryPeer | undefined
    try {
      owner = await s.start()
      await owner.ready
      const before = await s.f.inspectRows()
      const completion = Promise.reject(new Error('source callback failed'))
      s.handoff()({ record: s.recovery.record, completion })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(await s.f.inspectRows()).toEqual(before)
      expect(owner.installedKey()).toEqual(source)
    } finally {
      owner?.dispose()
      await owner?.drained().catch(() => {})
      await s.f.close()
    }
  })

  test('moved identity preserves accepted bytes and obligations while offering authenticated settlement', async () => {
    const s = await setup(true, undefined, false)
    let owner: api.RegistryPeer | undefined
    try {
      const access = await s.f.registry.access(groupID)
      await drainRegistryMaintenance(access)
      const trust = await s.f.device.groups.loadTrust(groupID)
      if (trust === null) throw new Error('Missing trust')
      const state = await s.f.device.groups.loadState(source)
      if (state === null || state.deleted) throw new Error('Missing state')
      const advanced = await s.f.advance(await s.f.restoreHostSender(groupID))
      await s.f.installRows({
        key: source,
        state: {
          ...state,
          version: state.version + 1,
          epoch: Number(advanced.epoch),
          epochAuthenticator: advanced.state.keySchedule.epochAuthenticator,
          state: encodeClientState(advanced.state),
        },
        trust: await recoveryTrustFor(advanced, source, trust),
        control: {
          putWelcomes: [{ opID: 'owed', welcome: new Uint8Array([9]), recipients: ['member'] }],
          putOutcomes: [{ id: 'old', opID: null, at: 1, kind: 'unknown' }],
        },
      })
      const before = await s.f.device.groups.ports(source).control.load()
      owner = await s.start()
      await owner.ready
      expect(await s.f.device.groups.ports(source).control.load()).toEqual(before)
      expect(owner.peer()).not.toBeNull()
      expect(s.created[0]?.options.reconcileConfirmedRecovery).toBe(before.rejoin?.id)
      expect(s.created[0]?.options.settleAcceptedRecovery).toBeTypeOf('function')
    } finally {
      owner?.dispose()
      await owner?.drained().catch(() => {})
      await s.f.close()
    }
  })

  test.each([false, true])(
    'holds missing retained trust with confirmed=%s before constructing MLS or issuing requests',
    async (confirmed) => {
      const s = await setup(confirmed)
      let owner: api.RegistryPeer | undefined
      try {
        await s.f.corruptTrust(groupID)
        const make = vi.fn(() => {
          throw new Error('Must not construct MLS')
        })
        owner = await s.start({ createMLS: make })
        await expect(owner.ready).rejects.toThrow()
        expect(make).not.toHaveBeenCalled()
        expect(registrySafety(s.f.registry)?.held(source)).toBe('recovery-unavailable')
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )
  test('an unconfirmed saved candidate starts recovery-only and retains its exact bytes', async () => {
    const s = await setup(false)
    let owner: api.RegistryPeer | undefined
    try {
      const record = { ...s.recovery.record, stage: 'published' as const, switchMutationID: null }
      await s.f.installRows({ key: source, control: { putRejoin: record } })
      owner = await s.start()
      await owner.ready
      expect(s.created[0]?.options.recoveryOnly).toBe(true)
      expect((await s.f.device.groups.ports(source).control.load()).rejoin).toEqual(record)
    } finally {
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test.each(['manual', 'policy-hold'] as const)(
    'stops %s before assigning a switch ID',
    async (kind) => {
      const s = await setup(false)
      let owner: api.RegistryPeer | undefined
      try {
        const record = {
          ...s.recovery.record,
          switchMutationID: null,
          ...(kind === 'manual'
            ? { trigger: 'manual' as const, authorisationID: 'host-authorisation' }
            : {}),
        }
        await s.f.installRows({
          key: source,
          control: {
            putRejoin: record,
            ...(kind === 'policy-hold'
              ? { controlHold: { reason: 'unsupported-version' as const, position: null } }
              : {}),
          },
        })
        const before = await s.f.device.groups.ports(source).control.load()
        owner = await s.start()
        await expect(owner.ready).rejects.toThrow()
        expect(await s.f.device.groups.ports(source).control.load()).toEqual(before)
        expect(s.created).toEqual([])
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )

  test('preparation counter movement retries the identical switch ID and candidate', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      let moved = false
      s.f.onRetirePrepared(source, async () => {
        if (moved) return
        moved = true
        const state = await s.f.device.groups.loadState(source)
        if (state === null || state.deleted) throw new Error('Missing state')
        await s.f.installRows({ key: source, state: { ...state, version: state.version + 1 } })
      })
      const calls = vi.spyOn(s.f.registry, 'switchIncarnation')
      owner = await s.start()
      await owner.ready
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination))
      expect(calls).toHaveBeenCalledTimes(2)
      expect(calls.mock.calls.map(([, input]) => input.write.mutationID)).toEqual([
        s.recovery.record.switchMutationID,
        s.recovery.record.switchMutationID,
      ])
      expect(calls.mock.calls.map(([candidate]) => Object.keys(candidate))).toEqual([
        ['id'],
        ['id'],
      ])
      expect(owner.installedKey()).toEqual(destination)
    } finally {
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test.each(['committed', 'rolled-back'] as const)(
    'unhooked uncertainty resolves %s through a fresh read after a later marker',
    async (outcome) => {
      const s = await setup()
      let owner: api.RegistryPeer | undefined
      try {
        const switchCall = s.f.registry.switchIncarnation.bind(s.f.registry)
        let first = true
        vi.spyOn(s.f.registry, 'switchIncarnation').mockImplementation(async (candidate, input) => {
          if (!first) return switchCall(candidate, input)
          first = false
          if (outcome === 'committed') await switchCall(candidate, input)
          await s.f.device.groups
            .ports(outcome === 'committed' ? destination : source)
            .control.apply({ deleteOutcomes: [] }, 'later-marker')
          throw new api.GroupStateUncertainError('Unhooked switch result')
        })
        owner = await s.start()
        await owner.ready
        await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), {
          timeout: 10000,
        })
        expect(s.created.map(({ key }) => key)).toEqual([source, destination])
        expect((await s.f.device.groups.ports(source).control.load()).rejoin).toMatchObject({
          stage: 'adopted',
          switchMutationID: s.recovery.record.switchMutationID,
        })
      } finally {
        owner?.dispose()
        await owner?.drained()
        await s.f.close()
      }
    },
  )

  test('switch-before-peer restart loads continuation after destination epoch advancement', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      owner = await s.start()
      await owner.ready
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination))
      owner.dispose()
      await owner.drained()
      owner = undefined
      const state = await s.f.device.groups.loadState(destination)
      if (state === null || state.deleted) throw new Error('Missing destination')
      const advanced = await s.f.advance(await s.f.restoreHostSender(groupID))
      const trust = await s.f.device.groups.loadTrust(groupID)
      await s.f.installRows({
        key: destination,
        state: {
          ...state,
          version: state.version + 1,
          epoch: Number(advanced.epoch),
          epochAuthenticator: advanced.state.keySchedule.epochAuthenticator,
          state: encodeClientState(advanced.state),
        },
        trust: await recoveryTrustFor(advanced, destination, trust),
      })
      s.created.length = 0
      owner = await s.start({ key: destination })
      await owner.ready
      expect(s.created[0]?.options.continuation).toMatchObject({ source, destination })
      expect(s.created[0]?.options.mls.sendAdmission().epoch).toBe(Number(advanced.epoch))
      await s.created[0]?.options.recoveryCompletion?.({
        ledger: [],
        mutationID: 'complete-after-restart',
      })
      expect((await s.f.device.groups.ports(source).control.load()).rejoin).toBeNull()
    } finally {
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test.each([
    'missing-record',
    'spent-without-installation',
    'missing-initial-proof',
    'committed-marker-only',
  ] as const)('inconsistent %s never proves rollback', async (kind) => {
    const s = await setup()
    try {
      if (kind === 'missing-record')
        await s.f.installRows({ key: source, control: { deleteRejoin: true } })
      if (kind === 'spent-without-installation') {
        const trust = await s.f.device.groups.loadTrust(groupID)
        if (trust === null) throw new Error('Missing trust')
        await s.f.installRows({
          key: source,
          trust: {
            ...trust,
            spentEpochAuthenticators: [
              ...trust.spentEpochAuthenticators,
              s.recovery.candidate.state.keySchedule.epochAuthenticator,
            ],
          },
        })
      }
      if (kind === 'missing-initial-proof') {
        await switchRecovery(s.f.registry, s.recovery.candidate, {
          source: await s.f.registry.recoverySource(groupID),
          rejoinID: s.recovery.record.id,
          proof: s.recovery.proof,
          write: {
            mutationID: s.recovery.record.switchMutationID ?? 'missing-switch-id',
            source: { rejoinID: s.recovery.record.id },
            destination: {
              control: {
                cursor: {
                  position: s.recovery.proof.position,
                  epoch: s.recovery.record.epochAfter,
                },
              },
            },
          },
        })
        await s.f.mutateMetadata(destination, (value) => ({
          ...(value as object),
          initialIdentity: null,
        }))
      }
      if (kind === 'committed-marker-only')
        await s.f.device.groups
          .ports(source)
          .control.apply(
            { deleteOutcomes: [] },
            s.recovery.record.switchMutationID ?? 'missing-switch-id',
          )
      expect(
        await registryRecoveryCoordinator(s.f.registry).resolveRecoverySwitch(s.recovery.record),
      ).toEqual({ kind: 'pending' })
    } finally {
      await s.f.close()
    }
  })
  test.each(['commit', 'rollback'] as const)(
    'hooked uncertain %s never releases a destination before settlement',
    async (outcome) => {
      const s = await setup()
      let owner: api.RegistryPeer | undefined
      const id = s.recovery.record.switchMutationID ?? 'missing-switch-id'
      const fault = s.f.armWorkFault(id, 'pending')
      const proof = s.f.holdProof(id)
      try {
        owner = await s.start()
        await fault.rejected
        await proof.started
        expect(s.created.map(({ key }) => key)).toEqual([source])
        expect(owner.installedKey()).toEqual(source)
        await fault.finish(outcome)
        proof.release()
        await owner.ready
        await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination))
        expect(s.created.map(({ key }) => key)).toEqual([source, destination])
      } finally {
        await fault.finish(outcome)
        proof.release()
        owner?.dispose()
        await owner?.drained()
        await s.f.close()
      }
    },
  )

  test.each([false, true])(
    'rolled-back switch with phase 2=%s stops the source before refused-acceptance rebuild',
    async (submitted) => {
      const s = await setup(false)
      const peers: Array<ReturnType<typeof peerDouble>> = []
      const stops: Array<ReturnType<typeof vi.fn>> = []
      let owner: api.RegistryPeer | undefined
      let phase2Observed = false
      const switching = s.f.registry.switchIncarnation.bind(s.f.registry)
      const calls = vi
        .spyOn(s.f.registry, 'switchIncarnation')
        .mockImplementation(async (...args) => {
          if (calls.mock.calls.length !== 1)
            throw new api.RegistryResyncRefusedError({ reason: 'candidate' })
          const mutationID = args[1].write.mutationID
          if (!submitted) {
            s.f.armWorkFault(mutationID, 'before-commit')
            return switching(...args).catch((error: unknown) => {
              phase2Observed = Boolean(
                registryPeerExpectedClosure.get(s.created[0]?.options ?? {})?.(),
              )
              throw error
            })
          }
          const fault = s.f.armWorkFault(mutationID, 'pending')
          const operation = switching(...args).catch((error: unknown) => error)
          await fault.rejected
          phase2Observed = Boolean(registryPeerExpectedClosure.get(s.created[0]?.options ?? {})?.())
          await fault.finish('rollback')
          throw await operation
        })
      try {
        owner = await s.start({
          createPeer: async (key, options) => {
            s.created.push({ key, options })
            const peer = peerDouble()
            peers.push(peer)
            stops.push(vi.spyOn(peer, 'dispose'))
            return peer
          },
        })
        await owner.ready
        await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
        s.created[0]?.options.onConfirmedRecovery({
          record: s.recovery.record,
          completion: Promise.resolve(),
        })
        await expect.poll(() => peers.length).toBe(2)
        expect(phase2Observed).toBe(submitted)
        expect(stops[0]).toHaveBeenCalledTimes(1)
        expect(peers.filter((peer) => peer.status().kind !== 'disposed')).toHaveLength(1)
        expect(s.created.map(({ key }) => key)).toEqual([source, source])
        expect(owner.peer()).toBe(peers[1])
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        calls.mockRestore()
        await s.f.close()
      }
      expect(stops[0]).toHaveBeenCalledTimes(1)
    },
  )

  test('the switch worker reports real remaining work and prepares once per attempt', async () => {
    const s = await setup(false)
    const owner = await s.start()
    const entry = registrySafety(s.f.registry)?.entry
    if (entry === undefined) throw new Error('Missing entry')
    await owner.ready
    const retirement = registryRetirement(s.f.registry)
    const begin = retirement.beginRetirement.bind(retirement)
    const preparations: Array<ReturnType<typeof vi.fn>> = []
    const beginnings = vi.spyOn(retirement, 'beginRetirement').mockImplementation((...args) => {
      const attempt = begin(...args)
      preparations.push(vi.spyOn(attempt, 'prepare'))
      return attempt
    })
    const submissions = vi.fn()
    const run = entry.run.bind(entry)
    const writes = vi.spyOn(entry, 'run').mockImplementation((...args) => {
      if (args[0].mutationID === s.recovery.record.switchMutationID) submissions()
      return run(...args)
    })
    try {
      await entry.run(
        { groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: null }),
        async (stores) => {
          await stores.incarnation(1).pending.put([
            {
              frame: {
                ...source,
                id: 'blocked-worker',
                protocol: 'chat',
                procedure: 'posted',
                topicID: 'old-topic',
                segment: 1,
                position: '1',
              },
              payload: new Uint8Array([1]),
              senderDID: randomIdentity().id,
              epoch: 1,
              idempotencyKey: 'blocked-worker',
            },
          ])
        },
      )
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      s.created[0]?.options.onConfirmedRecovery({
        record: s.recovery.record,
        completion: Promise.resolve(),
      })
      await expect.poll(() => preparations.length).toBeGreaterThanOrEqual(2)
      expect(owner.status()).toEqual({
        kind: 'switch-blocked',
        key: source,
        reason: 'opened-records',
        pending: 1,
      })
      expect(preparations.every((prepare) => prepare.mock.calls.length === 1)).toBe(true)
      expect(submissions).not.toHaveBeenCalled()
      expect(await s.f.device.groups.load(groupID)).toMatchObject({ activeIncarnation: 1 })
    } finally {
      owner.dispose()
      await owner.drained().catch(() => {})
      beginnings.mockRestore()
      writes.mockRestore()
      await entry.run(
        { groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: null }),
        async (stores) => {
          await stores.incarnation(1).pending.complete(['blocked-worker'])
        },
      )
      await s.f.close()
    }
  })

  test('rejected retirement hooks retry after acceptance while the destination stays running', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      const hook = vi.fn(async () => {
        throw new Error('Host drain rejected')
      })
      registrySafety(s.f.registry)?.onRetire(source, hook)
      owner = await s.start()
      await owner.ready
      await expect.poll(() => hook.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(owner.installedKey()).toEqual(destination)
      expect(owner.status()).toMatchObject({ kind: 'running' })
      expect((await s.f.device.groups.ports(source).control.load()).rejoin?.stage).toBe('adopted')
    } finally {
      owner?.dispose()
      await owner?.drained().catch(() => {})
      await s.f.close().catch(() => {})
    }
  })

  test('switch proof remains visibly pending without elapsed bound', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    const capability = registryRecoveryCoordinator(s.f.registry)
    const resolve = vi
      .spyOn(capability, 'resolveRecoverySwitch')
      .mockResolvedValue({ kind: 'pending' })
    const write = vi.spyOn(s.f.registry, 'switchIncarnation')
    try {
      vi.useFakeTimers()
      const delays: Array<number> = []
      owner = await s.start()
      for (let round = 0; round < 100; round++) {
        await vi.advanceTimersByTimeAsync(0)
        expect(resolve.mock.calls.length).toBe(round + 1)
        expect(vi.getTimerCount()).toBe(1)
        const before = Date.now()
        await vi.advanceTimersToNextTimerAsync()
        delays.push(Date.now() - before)
      }
      expect(delays).toEqual([
        100,
        200,
        400,
        800,
        1600,
        3200,
        6400,
        12800,
        ...Array<number>(92).fill(15000),
      ])
      expect(owner.status()).toEqual({ kind: 'pending' })
      expect(await s.f.device.groups.ports(source).control.load()).toMatchObject({
        rejoin: s.recovery.record,
      })
      expect(write).not.toHaveBeenCalled()
      expect(s.created).toEqual([])
      expect(
        resolve.mock.calls.every(
          ([record]) => record.switchMutationID === s.recovery.record.switchMutationID,
        ),
      ).toBe(true)
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1)
    } finally {
      owner?.dispose()
      await owner?.drained()
      vi.useRealTimers()
      await s.f.close()
    }
  })

  test('local switch rollback and source movement recapture accepted X through the shared settlement callback', async () => {
    const s = await setup(true, undefined, false)
    let owner: api.RegistryPeer | undefined
    try {
      const record = { ...s.recovery.record, ledgerBefore: ['owed-X'] }
      await s.f.installRows({
        key: source,
        control: {
          putRejoin: record,
          putWelcomes: [{ opID: 'owed', welcome: new Uint8Array([7]), recipients: ['member'] }],
          putOutcomes: [{ id: 'prior', opID: null, at: 1, kind: 'unknown' }],
        },
      })
      const access = await s.f.registry.access(groupID)
      await drainRegistryMaintenance(access)
      const stored = await s.f.device.groups.loadState(source)
      if (stored === null || stored.deleted) throw new Error('Missing source')
      const trust = await s.f.device.groups.loadTrust(groupID)
      const handle = await s.f.restoreHostSender(groupID)
      const moved = await s.f.advance(handle)
      await s.f.installRows({
        key: source,
        state: {
          ...stored,
          version: stored.version + 1,
          epoch: Number(moved.epoch),
          epochAuthenticator: moved.state.keySchedule.epochAuthenticator,
          state: encodeClientState(moved.state),
        },
        trust: await recoveryTrustFor(moved, source, trust),
      })
      owner = await s.start()
      await owner.ready
      expect(owner.installedKey()).toEqual(source)
      const options = s.created[0]?.options
      if (
        options?.reconcileAcceptedRecovery === undefined ||
        options.settleAcceptedRecovery === undefined
      )
        throw new Error('Missing accepted settlement callbacks')
      expect(options.recoveryOnly).toBe(true)
      expect((await s.f.device.groups.ports(source).control.load()).rejoin).toEqual(record)
      const requestID = 'moved-accepted-X'
      const { request, requestKey } = await options.mls.createRecoveryRequest({ requestID })
      await s.responder.processMessage({
        message: decodeCommitFrame(decodeHandshakeFrame(record.payload).payload).commit,
      })
      const advanced = await s.f.advance(s.responder)
      const sealed = await mlsAPI.sealCapturedGroupInfo({
        group: advanced,
        identity: s.responderIdentity,
        request: new TextDecoder().decode(request),
        captureHead: null,
      })
      const result = await options.reconcileAcceptedRecovery(record, {
        sealed,
        requestID,
        requestKey,
        epochFloor: null,
      })
      expect(result).toMatchObject({
        kind: 'accepted',
        epoch: Number(advanced.epoch),
        leafDigest: expect.any(String),
      })
      if (result.kind !== 'accepted') throw new Error('X acceptance was not authenticated')
      await options.settleAcceptedRecovery(
        record,
        record.epochAfter,
        result.leafDigest,
        result.epoch,
      )
      const snapshot = await s.f.device.groups.ports(source).control.load()
      expect(snapshot.rejoin).toBeNull()
      expect(snapshot.recoveryEpochFloor).toBe(Number(advanced.epoch))
      expect(snapshot.settledRejoins).toEqual([
        expect.objectContaining({
          kind: 'accepted-unadoptable',
          id: record.id,
          acceptedEpoch: record.epochAfter,
          ledgerBefore: ['owed-X'],
        }),
      ])
      expect(snapshot.welcomes.map((row) => row.opID)).toEqual(['owed'])
      expect(snapshot.outcomes).toContainEqual({ id: 'prior', opID: null, at: 1, kind: 'unknown' })
      const yRequest = await options.mls.createRecoveryRequest({ requestID: 'fresh-Y' })
      const yReply = await mlsAPI.sealCapturedGroupInfo({
        group: advanced,
        identity: s.responderIdentity,
        request: new TextDecoder().decode(yRequest.request),
        captureHead: null,
      })
      const y = await options.mls.capturedRecovery?.applyRecovery(
        yReply,
        'fresh-Y',
        yRequest.requestKey,
      )
      if (y === null || y === undefined || 'renewalRequired' in y) throw new Error('Missing Y')
      await advanced.processMessage({ message: y.commit })
      expect(Number(advanced.epoch)).toBe(result.epoch + 1)
      expect(advanced.listMembers().filter((member) => member.id === s.f.identity.id)).toHaveLength(
        1,
      )
    } finally {
      owner?.dispose()
      await owner?.drained().catch(() => {})
      await s.f.close()
    }
  })

  test.each([
    'destination-row',
    'initial-identity',
    'spent-candidate',
    'missing-trust',
    'adopted-uninstalled',
    'adopted-unspent',
  ] as const)(
    'inconsistent switch evidence %s cannot authorise replay or release',
    async (kind) => {
      const s = await setup()
      const safety = registrySafety(s.f.registry)
      if (safety === null) throw new Error('Missing capability')
      const read = safety.entry.read.bind(safety.entry)
      try {
        const adopted = kind.startsWith('adopted-')
        if (adopted) {
          const owner = await s.start()
          await owner.ready
          await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
          owner.dispose()
          await owner.drained()
        }
        const metadata = await read(groupID, (reads) => reads.metadata(adopted ? 2 : 1))
        if (metadata === null) throw new Error('Missing metadata')
        expect(metadata.terminal).toBe(false)
        const authenticator = s.recovery.candidate.state.keySchedule.epochAuthenticator
        const override = (reads: EntryReads): EntryReads =>
          copyEntryReads(reads, {
            metadata: async (incarnation) => {
              if (incarnation !== 2) return reads.metadata(incarnation)
              if (kind === 'destination-row')
                return { ...metadata, ...destination, initialIdentity: null }
              if (kind === 'initial-identity')
                return {
                  ...metadata,
                  ...destination,
                  initialIdentity: {
                    ...destination,
                    epoch: s.recovery.record.epochAfter,
                    authenticator,
                  },
                }
              if (kind === 'adopted-uninstalled') return null
              return reads.metadata(incarnation)
            },
            trust: async () => {
              const trust = await reads.trust()
              if (trust === null) throw new Error('Missing trust')
              if (kind === 'missing-trust') return null
              if (kind === 'spent-candidate')
                return {
                  ...trust,
                  spentEpochAuthenticators: [...trust.spentEpochAuthenticators, authenticator],
                }
              if (kind === 'adopted-unspent')
                return {
                  ...trust,
                  spentEpochAuthenticators: trust.spentEpochAuthenticators.filter(
                    (value) => !value.every((byte, index) => byte === authenticator[index]),
                  ),
                }
              return trust
            },
          })
        vi.spyOn(safety.entry, 'read').mockImplementation((id, fn) =>
          read(id, (reads) => fn(override(reads))),
        )
        const resolving = registryRecoveryCoordinator(s.f.registry).resolveRecoverySwitch(
          s.recovery.record,
        )
        if (kind === 'missing-trust')
          await expect(resolving).rejects.toMatchObject({ reason: 'recovery-unavailable' })
        else await expect(resolving).resolves.toEqual({ kind: 'pending' })
      } finally {
        vi.restoreAllMocks()
        await s.f.close()
      }
    },
  )

  test('concurrent switch ID assignment preserves the first committed ID', async () => {
    const s = await setup(false)
    try {
      const record = { ...s.recovery.record, switchMutationID: null }
      await s.f.installRows({ key: source, control: { putRejoin: record } })
      const coordinator = registryRecoveryCoordinator(s.f.registry)
      const results = await Promise.allSettled([
        coordinator.assignSwitchID(record),
        coordinator.assignSwitchID(record),
      ])
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
      const saved = await coordinator.readRecoveryRecord(source)
      expect(saved).toMatchObject({ ...record, switchMutationID: expect.any(String) })
      await expect(coordinator.assignSwitchID(record)).rejects.toBeInstanceOf(
        api.GroupStateConflictError,
      )
      if (saved === null || !('format' in saved)) throw new Error('Missing captured record')
      await expect(coordinator.assignSwitchID(saved)).rejects.toBeInstanceOf(
        api.GroupStateConflictError,
      )
      expect(await coordinator.readRecoveryRecord(source)).toEqual(saved)
    } finally {
      await s.f.close()
    }
  })

  test('rereads a record removed after proof resolution before accepting', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      const coordinator = registryRecoveryCoordinator(s.f.registry)
      const resolve = coordinator.resolveRecoverySwitch.bind(coordinator)
      vi.spyOn(coordinator, 'resolveRecoverySwitch').mockImplementation(async (record) => {
        const result = await resolve(record)
        await s.f.installRows({ key: source, control: { deleteRejoin: true } })
        return result
      })
      const write = vi.spyOn(s.f.registry, 'switchIncarnation')
      owner = await s.start()
      const error = await owner.ready.then(
        () => null,
        (error: unknown) => error,
      )
      expect(write).not.toHaveBeenCalled()
      expect(error).toBeInstanceOf(api.GroupStateConflictError)
      expect(error).toMatchObject({ message: 'Confirmed recovery moved after drainage' })
      expect(await coordinator.readRecoveryRecord(source)).toBeNull()
    } finally {
      owner?.dispose()
      await owner?.drained().catch(() => {})
      await s.f.close()
    }
  })

  test.each([
    ['MLS', 'retirement'],
    ['continuation', 'retirement'],
    ['peer', 'retirement'],
    ['MLS', 'dispose'],
    ['continuation', 'dispose'],
    ['peer', 'dispose'],
  ] as const)(
    'a %s factory completion after %s cannot install a stale peer',
    async (stage, invalidation) => {
      const s = await setup(false)
      const entered = defer<void>()
      const release = defer<void>()
      let owner: api.RegistryPeer | undefined
      let releasedMLS = false
      let releasedPeer = false
      let madePeer = false
      let loadedContinuation = false
      try {
        const load = s.continuation.loadRecoveryContinuation.bind(s.continuation)
        vi.spyOn(s.continuation, 'loadRecoveryContinuation').mockImplementation(async (key) => {
          loadedContinuation = true
          if (stage === 'continuation') {
            entered.resolve()
            await release.promise
          }
          return load(key)
        })
        owner = await s.start({
          createMLS: async (key) => {
            const mls = await api.createRegistryGroupMLS({
              registry: s.f.registry,
              key,
              recovery: s.f.environment,
              target,
              identity: s.f.identity,
              entrySlot: api.createLedgerEntrySlot(),
            })
            if (stage === 'MLS') {
              entered.resolve()
              await release.promise
            }
            return {
              ...mls,
              dispose: async () => {
                releasedMLS = true
              },
            }
          },
          createPeer: async () => {
            madePeer = true
            if (stage === 'peer') {
              entered.resolve()
              await release.promise
            }
            return peerDouble(async () => {
              releasedPeer = true
            })
          },
        })
        await entered.promise
        let retiring: Promise<void> | undefined
        let attempt:
          | ReturnType<ReturnType<typeof registryRetirement>['beginRetirement']>
          | undefined
        if (invalidation === 'dispose') owner.dispose()
        else {
          const hook = defer<void>()
          registrySafety(s.f.registry)?.onRetire(source, async () => {
            hook.resolve()
          })
          attempt = registryRetirement(s.f.registry).beginRetirement(source)
          retiring = attempt.drain()
          await hook.promise
        }
        release.resolve()
        await retiring
        attempt?.settle('rolled-back')
        await owner.ready
        expect(owner.peer()).toBeNull()
        expect(releasedMLS).toBe(true)
        expect(loadedContinuation).toBe(stage !== 'MLS')
        expect(madePeer).toBe(stage === 'peer')
        expect(releasedPeer).toBe(stage === 'peer')
      } finally {
        release.resolve()
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )

  test.each(['wrong-key', 'duplicate', 'disposed'] as const)(
    'ignores a %s handoff without switching',
    async (kind) => {
      const s = await setup(false)
      const completion = defer<void>()
      let owner: api.RegistryPeer | undefined
      try {
        owner = await s.start()
        await owner.ready
        await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
        const read = vi.spyOn(registryRecoveryCoordinator(s.f.registry), 'readRecoveryRecord')
        const write = vi.spyOn(s.f.registry, 'switchIncarnation')
        if (kind === 'disposed') owner.dispose()
        if (kind === 'duplicate')
          s.handoff()({ record: s.recovery.record, completion: completion.promise })
        s.handoff()({
          record:
            kind === 'wrong-key'
              ? { ...s.recovery.record, source: { ...s.recovery.record.source, key: destination } }
              : s.recovery.record,
          completion: Promise.resolve(),
        })
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(read).not.toHaveBeenCalled()
        expect(write).not.toHaveBeenCalled()
      } finally {
        owner?.dispose()
        completion.resolve()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )

  test.each(['drain', 'construction'] as const)(
    'a hanging source %s cleanup allows destination installation',
    async (phase) => {
      const s = await setup(false)
      const entered = defer<void>()
      const release = defer<void>()
      let sourceOwner: api.RegistryPeer | undefined
      let switchOwner: api.RegistryPeer | undefined
      try {
        sourceOwner = await s.start({
          createPeer: async () => {
            if (phase === 'construction') {
              entered.resolve()
              await release.promise
            }
            return peerDouble(async () => {
              if (phase === 'drain') {
                entered.resolve()
                await release.promise
              }
            })
          },
        })
        if (phase === 'drain') await sourceOwner.ready
        else await entered.promise
        await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
        const calls = vi.spyOn(s.f.registry, 'switchIncarnation')
        vi.useFakeTimers()
        switchOwner = await s.start()
        await vi.waitFor(() => expect(calls).toHaveBeenCalledTimes(1))
        await entered.promise
        await vi.advanceTimersByTimeAsync(5_000)
        await switchOwner.ready
        await vi.waitFor(() => expect(switchOwner?.installedKey()).toEqual(destination))
        expect((await s.f.registry.access(groupID)).key).toEqual(destination)
        expect(switchOwner.status()).toMatchObject({ kind: 'running' })
        expect(calls).toHaveBeenCalledTimes(1)
        release.resolve()
        await vi.advanceTimersByTimeAsync(100)
        await switchOwner.ready
        expect(switchOwner.installedKey()).toEqual(destination)
        expect(calls).toHaveBeenCalledTimes(1)
        expect(calls.mock.calls.map(([, input]) => input.write.mutationID)).toEqual([
          s.recovery.record.switchMutationID,
        ])
      } finally {
        release.resolve()
        sourceOwner?.dispose()
        switchOwner?.dispose()
        await sourceOwner?.drained().catch(() => {})
        await switchOwner?.drained().catch(() => {})
        vi.useRealTimers()
        await s.f.close()
      }
    },
  )

  test.each(['continuation', 'peer-factory'] as const)(
    'a failed %s start releases its owned MLS adapter',
    async (phase) => {
      const s = await setup(false)
      let owner: api.RegistryPeer | undefined
      let disposed = false
      try {
        const makeMLS = async (key: api.GroupKey) => {
          const mls = await api.createRegistryGroupMLS({
            registry: s.f.registry,
            key,
            recovery: s.f.environment,
            target,
            identity: s.f.identity,
            entrySlot: api.createLedgerEntrySlot(),
          })
          return {
            ...mls,
            dispose: async () => {
              disposed = true
            },
          }
        }
        if (phase === 'continuation')
          vi.spyOn(s.continuation, 'loadRecoveryContinuation').mockRejectedValue(
            new api.GroupStateConflictError('Cannot start'),
          )
        owner = await s.start({
          createMLS: makeMLS,
          ...(phase === 'peer-factory'
            ? {
                createPeer: async () => {
                  throw new api.GroupStateConflictError('Cannot start')
                },
              }
            : {}),
        })
        await expect(owner.ready).rejects.toThrow('Cannot start')
        expect(disposed).toBe(true)
        expect(owner.peer()).toBeNull()
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )

  test.each(['startup', 'handoff'] as const)(
    'a locally invalid bound tag stops %s with a diagnostic and preserves the attempt',
    async (path) => {
      const s = await setup(false)
      let owner: api.RegistryPeer | undefined
      try {
        const snapshot = decodeCapturedRecoveryCandidate(
          s.recovery.record.candidate,
          s.recovery.rawRequestKey,
        )
        if (snapshot.boundCommit === undefined) throw new Error('Missing bound commit')
        const tag = snapshot.boundCommit.tag
        if (tag === undefined) throw new Error('Missing tag')
        const candidate = encodeCapturedRecoveryCandidate(
          {
            ...snapshot,
            boundCommit: {
              ...snapshot.boundCommit,
              tag: `${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`,
            },
          },
          s.recovery.rawRequestKey,
        )
        const record = { ...s.recovery.record, candidate }
        expect(() => validateCapturedRecoveryRecord(record)).not.toThrow()
        const write = vi.spyOn(s.f.registry, 'switchIncarnation')
        const resolve = vi.spyOn(registryRecoveryCoordinator(s.f.registry), 'resolveRecoverySwitch')
        if (path === 'handoff') {
          owner = await s.start()
          await owner.ready
        }
        await s.f.installRows({ key: source, control: { putRejoin: record } })
        const before = await s.f.inspectRows()
        if (path === 'startup') {
          owner = await s.start()
          await expect(owner.ready).rejects.toThrow('confirmation tag mismatch')
        } else {
          s.handoff()({ record, completion: Promise.resolve() })
          await vi.waitFor(() => expect(resolve).toHaveBeenCalled())
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        if (owner === undefined) throw new Error('Missing owner')
        owner.dispose()
        await expect(owner.drained()).rejects.toThrow('confirmation tag mismatch')
        expect(write).not.toHaveBeenCalled()
        expect(resolve).toHaveBeenCalledTimes(1)
        expect(await s.f.inspectRows()).toEqual(before)
      } finally {
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    },
  )

  test('a transient provider TypeError retains the saved attempt and retries through resolution', async () => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      const resolve = vi
        .spyOn(s.f.device.groups, 'resolve')
        .mockRejectedValueOnce(new TypeError('Temporary provider failure'))
      owner = await s.start()
      await owner.ready
      await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), { timeout: 10000 })
      expect(resolve.mock.calls.every(([, id]) => id === s.recovery.record.switchMutationID)).toBe(
        true,
      )
    } finally {
      owner?.dispose()
      await owner?.drained()
      await s.f.close()
    }
  })

  test.each([
    'decode',
    'owner',
    'restore',
    'restore-capability',
    'authentication',
    'authentication-refusal',
    'attestation-tree',
    'authentication-lapse',
    'authentication-revoke',
    'ledger',
    'confirmation-refusal',
  ] as const)('a saved candidate %s failure stops with unchanged persistence', async (fault) => {
    const s = await setup()
    let owner: api.RegistryPeer | undefined
    try {
      const snapshot = decodeCapturedRecoveryCandidate(
        s.recovery.record.candidate,
        s.recovery.rawRequestKey,
      )
      let record = s.recovery.record
      if (fault === 'decode') {
        const candidate = record.candidate.slice()
        candidate[candidate.length - 1] = (candidate[candidate.length - 1] ?? 0) ^ 1
        record = { ...record, candidate }
      }
      if (fault === 'restore') {
        record = {
          ...record,
          candidate: encodeCapturedRecoveryCandidate(
            {
              ...snapshot,
              state: {
                ...snapshot.state,
                groupContext: {
                  ...snapshot.state.groupContext,
                  extensions: snapshot.state.groupContext.extensions.filter(
                    (extension) => extension.extensionType !== mlsAPI.GROUP_ANCHOR_EXTENSION_TYPE,
                  ),
                },
              },
            },
            s.recovery.rawRequestKey,
          ),
        }
      }
      if (fault === 'restore-capability') {
        const controller = 'did:kokuin:invalid-saved-capability'
        const leafIndex = snapshot.state.privatePath.leafIndex * 2
        const tree = [...snapshot.state.ratchetTree]
        const node = tree[leafIndex]
        if (node?.nodeType !== 1 || !('identity' in node.leaf.credential))
          throw new Error('Missing candidate leaf')
        tree[leafIndex] = {
          ...node,
          leaf: {
            ...node.leaf,
            credential: {
              ...node.leaf.credential,
              identity: new TextEncoder().encode(
                JSON.stringify({
                  id: s.f.identity.id,
                  controller: {
                    id: controller,
                    prefix: [],
                    capability: 'invalid-saved-capability',
                  },
                }),
              ),
            },
          },
        }
        record = {
          ...record,
          candidate: encodeCapturedRecoveryCandidate(
            {
              ...snapshot,
              state: {
                ...snapshot.state,
                ratchetTree: tree,
                groupContext: {
                  ...snapshot.state.groupContext,
                  extensions: snapshot.state.groupContext.extensions.map((extension) =>
                    extension.extensionType === mlsAPI.GROUP_ANCHOR_EXTENSION_TYPE
                      ? mlsAPI.buildGroupAnchorExtension({
                          creatorDID: s.f.identity.id,
                          version: 1,
                          controller,
                        })
                      : extension,
                  ),
                },
              },
            },
            s.recovery.rawRequestKey,
          ),
        }
      }
      if (fault === 'authentication') {
        record = {
          ...record,
          candidate: encodeCapturedRecoveryCandidate(
            { ...snapshot, requestID: 'different-authenticated-request' },
            s.recovery.rawRequestKey,
          ),
          requestID: 'different-authenticated-request',
        }
      }
      if (fault === 'authentication-refusal') {
        vi.spyOn(mlsAPI, 'authenticateRecoveryReply').mockRejectedValue(
          new mlsAPI.SealedGroupInfoError({
            reason: 'unauthenticated',
            message: 'Saved attestation refused',
          }),
        )
      }
      if (fault === 'authentication-lapse') {
        vi.spyOn(mlsAPI, 'authenticateRecoveryReply').mockRejectedValue(
          new mlsAPI.LeafLapsedError('lapsed'),
        )
      }
      if (fault === 'authentication-revoke') {
        vi.spyOn(mlsAPI, 'authenticateRecoveryReply').mockRejectedValue(
          new mlsAPI.RevokeProofError('generation-floor'),
        )
      }
      if (fault === 'ledger') {
        vi.spyOn(mlsAPI.GroupHandle.prototype, 'applyLedgerEntries').mockRejectedValue(
          new TypeError('Invalid saved ledger'),
        )
      }
      if (fault === 'confirmation-refusal') {
        vi.spyOn(mlsAPI, 'confirmationKey').mockRejectedValue(
          new mlsAPI.LeafBindingError('confirmation-invalid'),
        )
      }
      if (fault === 'attestation-tree') {
        vi.spyOn(publicRecovery, 'offeredTree').mockImplementation(() => {
          throw new TypeError('Invalid saved attestation tree')
        })
      }
      if (fault === 'authentication')
        await registryFixtureMutateControl(s.f, source, (control) => ({
          ...control,
          rejoin: record,
        }))
      else await s.f.installRows({ key: source, control: { putRejoin: record } })
      const before = await s.f.inspectRows()
      const resolve = vi.spyOn(registryRecoveryCoordinator(s.f.registry), 'resolveRecoverySwitch')
      const write = vi.spyOn(s.f.registry, 'switchIncarnation')
      if (fault === 'decode') {
        await expect(resolve(record)).resolves.toEqual({ kind: 'rolled-back' })
        expect(await s.f.inspectRows()).toEqual(before)
        resolve.mockClear()
      }
      owner = await s.start(
        fault === 'owner' ? { recovery: { ...s.f.environment, identity: randomIdentity() } } : {},
      )
      let failure: unknown
      void owner.ready.catch((error: unknown) => {
        failure = error
      })
      await vi.waitFor(() => expect(failure).toBeInstanceOf(RecoveryCandidateError), {
        timeout: 1_000,
      })
      owner.dispose()
      await expect(owner.drained()).rejects.toBeInstanceOf(RecoveryCandidateError)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(write).not.toHaveBeenCalled()
      expect(await s.f.inspectRows()).toEqual(before)
    } finally {
      owner?.dispose()
      await owner?.drained().catch(() => {})
      vi.restoreAllMocks()
      await s.f.close()
    }
  })

  test('saved verdict binding refuses a different confirmation tuple terminally', async () => {
    const s = await setup()
    try {
      const snapshot = decodeCapturedRecoveryCandidate(
        s.recovery.record.candidate,
        s.recovery.rawRequestKey,
      )
      const judge = createVerdictJudge({
        group: s.recovery.candidate,
        sourceTree: snapshot.sourceTree,
        known: snapshot.knownRegistry,
        requestID: snapshot.requestID,
        boundCommit: snapshot.boundCommit,
      })
      await expect(
        judge.confirmationKey({
          position: 'different-position',
          commitDigest: s.recovery.record.digest,
        }),
      ).rejects.toBeInstanceOf(RecoveryCandidateError)
    } finally {
      await s.f.close()
    }
  })

  test('saved candidate source validation is terminal', async () => {
    const s = await setup()
    try {
      await expect(
        restoreRecoveryCandidate({
          source: { ...s.recovery.source, trustDigest: 'invalid' },
          candidate: s.recovery.record.candidate,
          requestKey: s.recovery.rawRequestKey,
          environment: { ...s.f.environment, accept: async () => {} },
        }),
      ).rejects.toBeInstanceOf(RecoveryCandidateError)
    } finally {
      await s.f.close()
    }
  })

  test.each(['restore', 'authentication', 'confirmation'] as const)(
    'a provider error from saved candidate %s keeps identity and retries',
    async (phase) => {
      const s = await setup()
      let owner: api.RegistryPeer | undefined
      try {
        const error = new TypeError('Restore provider unavailable')
        const restore =
          phase === 'restore'
            ? vi.spyOn(mlsAPI, 'restoreGroup').mockRejectedValueOnce(error)
            : phase === 'authentication'
              ? vi.spyOn(mlsAPI, 'authenticateRecoveryReply').mockRejectedValueOnce(error)
              : vi.spyOn(mlsAPI, 'confirmationKey').mockRejectedValueOnce(error)
        await expect(
          restoreRecoveryCandidate({
            source: s.recovery.source,
            candidate: s.recovery.record.candidate,
            requestKey: s.recovery.rawRequestKey,
            environment: { ...s.f.environment, accept: async () => {} },
          }),
        ).rejects.toBe(error)
        restore.mockRejectedValueOnce(error)
        const resolve = vi.spyOn(registryRecoveryCoordinator(s.f.registry), 'resolveRecoverySwitch')
        owner = await s.start()
        await owner.ready
        await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), {
          timeout: 10000,
        })
        expect(resolve.mock.calls.length).toBeGreaterThanOrEqual(2)
        expect((await s.f.device.groups.ports(source).control.load()).rejoin).toMatchObject({
          stage: 'adopted',
          switchMutationID: s.recovery.record.switchMutationID,
        })
      } finally {
        owner?.dispose()
        await owner?.drained()
        vi.restoreAllMocks()
        await s.f.close()
      }
    },
  )

  test('cleanup retry isolation keeps destination callbacks current while source teardown is held', async () => {
    const s = await setup(false)
    const entered = defer<void>()
    const release = defer<void>()
    const sourcePeer = peerDouble(async () => {
      entered.resolve()
      await release.promise
      if (sourceStop.mock.calls.length === 1) throw new Error('Retry captured peer stop')
    })
    const destinationPeer = peerDouble()
    const sourceStop = vi.spyOn(sourcePeer, 'dispose')
    const destinationStop = vi.spyOn(destinationPeer, 'dispose')
    let owner: api.RegistryPeer | undefined
    const hook = vi.fn(async () => {
      if (hook.mock.calls.length === 1) throw new Error('Retry source cleanup')
    })
    try {
      owner = await s.start({
        createPeer: async (key, options) => {
          s.created.push({ key, options })
          return key.incarnation === 1 ? sourcePeer : destinationPeer
        },
      })
      await owner.ready
      registrySafety(s.f.registry)?.onRetire(source, hook)
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      s.created[0]?.options.onConfirmedRecovery({
        record: s.recovery.record,
        completion: Promise.resolve(),
      })
      await entered.promise
      await expect.poll(() => owner?.installedKey()).toEqual(destination)
      expect(owner.peer()).toBe(destinationPeer)
      expect(owner.status()).toMatchObject({ kind: 'running' })
      expect(destinationStop).not.toHaveBeenCalled()
      release.resolve()
      await expect.poll(() => hook.mock.calls.length).toBe(2)
      expect(sourceStop).toHaveBeenCalledTimes(2)
      expect(destinationStop).not.toHaveBeenCalled()
      expect(owner.peer()).toBe(destinationPeer)
      endReceive(s.created.at(-1)?.options)
      expect(owner.status()).toEqual({ kind: 'receive-ended' })
    } finally {
      release.resolve()
      owner?.dispose()
      await owner?.drained().catch(() => {})
      await s.f.close()
    }
  })
})

test('recovery retains the current ledger when private MLS state is unavailable', async () => {
  const s = await setup(false)
  try {
    const trust = await s.f.device.groups.loadTrust(groupID)
    if (trust === null) throw new Error('Missing retained trust')
    expect(trust.ledger.length).toBeGreaterThan(0)
    const restores = s.f.restoreCount(groupID)
    await s.f.corruptState(source)
    const mls = await api.createRegistryGroupMLS({
      registry: s.f.registry,
      key: source,
      recovery: s.f.environment,
      target,
      identity: s.f.identity,
      entrySlot: api.createLedgerEntrySlot(),
    })
    expect(mls.getRecoveryLedger).toBeTypeOf('function')
    const ledger = await mls.getRecoveryLedger?.()
    expect(ledger).toEqual(trust.ledger)
    ledger?.push('caller mutation')
    expect(await mls.getRecoveryLedger?.()).toEqual(trust.ledger)
    expect(s.f.restoreCount(groupID)).toBe(restores)
  } finally {
    await s.f.close()
  }
})

test('not member retains target behind reason', async () => {
  const f = await createNotMemberFixture()
  let owner: api.RegistryPeer | undefined
  let recovery: ((event: RecoveryEvent) => void | Promise<void>) | undefined
  try {
    await f.diagnose(await f.proof())
    owner = await api.createRegistryPeer({
      registry: f.local().registry,
      key: f.key,
      recovery: f.local().environment,
      target: { targetID: 'diagnostic-hub', topicID: 'diagnostic-commits' },
      continuation: api.createRecoveryContinuationPort({
        registry: f.local().registry,
        persistence: f.local().device.groups,
      }),
      createMLS: async () => f.mls(),
      createPeer: async (_key, options) => {
        recovery = options.onRecovery
        return peerDouble()
      },
    })
    await owner.ready
    expect(owner.status()).toMatchObject({ kind: 'not-member', retrying: true })
    await recovery?.({
      groupID: f.key.groupID,
      attemptID: 'retry',
      trigger: 'automatic',
      phase: 'failed',
      reason: 'target-behind',
      pendingReason: 'target-behind',
    })
    expect(owner.status()).toMatchObject({
      kind: 'not-member',
      retrying: true,
      pendingReason: 'target-behind',
    })
  } finally {
    owner?.dispose()
    await owner?.drained()
    await f.close()
  }
})

test('registry peer forwards the canonical completion for its requested key', async () => {
  const s = await setup()
  const owner = await s.start()
  try {
    await owner.ready
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
    const requested = s.created.at(-1)?.key
    if (requested === undefined) throw new Error('Missing peer creation')
    const options = s.created.at(-1)?.options
    const completion = api.createHandlerCompletion({
      persistence: s.f.device.groups,
      key: requested,
    })
    expect(options?.completion).toBe(completion)
    expect(options?.completion.key).toEqual(requested)
    expect(options?.completion).not.toBe(options?.recoveryCompletion)
    expect(options?.completion).not.toBe(
      api.createHandlerCompletion({
        persistence: s.f.device.groups,
        key: requested.incarnation === 1 ? destination : source,
      }),
    )
  } finally {
    owner.dispose()
    await owner.drained()
  }
})

describe.each(sourceReplayModes)('$mode / $context ownership context', (mode) => {
  for (const lifecycle of ['live', 'removed'] as const) {
    test(`confirmed replay reacquires after released record reads: ${lifecycle}`, async () => {
      const s = await setup(true, undefined, true, mode)
      const coordinator = registryRecoveryCoordinator(s.f.registry)
      const original = coordinator.readRecoveryRecord
      const entered = defer<void>()
      const release = defer<void>()
      let calls = 0
      const read = vi
        .spyOn(coordinator, 'readRecoveryRecord')
        .mockImplementation(async (...args) => {
          const value = await original(...args)
          if (++calls === 2) {
            entered.resolve()
            await release.promise
          }
          return value
        })
      const codec = await import('../src/recovery-codec.js')
      const decode = vi.spyOn(codec, 'decodeCapturedRecoveryCandidate')
      const auth = vi.spyOn(mlsAPI, 'authenticateRecoveryReply')
      const restore = vi.spyOn(mlsAPI, 'restoreGroup')
      let owner: api.RegistryPeer | undefined
      try {
        owner = await s.start()
        await entered.promise
        if (lifecycle === 'removed') {
          const { entryCapability } = await import('../src/entry-capability.js')
          const entry = entryCapability(s.f.device.groups)
          if (entry === null) throw new Error('Missing entry')
          const mutationID = crypto.randomUUID()
          await entry.run(
            { groupID, mutationID },
            async (reads, closing) => {
              const state = await reads.state(1)
              if (state === null || state.deleted) throw new Error('Missing state')
              const terminal = { ...state, version: state.version + 1, terminal: true }
              return closing.freeze({
                source,
                reason: 'terminal',
                prepared: { expected: await reads.lifetime(), value: terminal },
                domain: { states: [terminal], lifetime: null },
              })
            },
            async (stores, terminal) => {
              await stores.incarnation(1).state.save(terminal)
              await stores.incarnation(1).control.apply({ deleteRejoin: true }, mutationID)
            },
          )
        }
        decode.mockClear()
        auth.mockClear()
        restore.mockClear()
        release.resolve()
        const result = await owner.ready.catch((error: unknown) => error)
        if (lifecycle === 'removed') {
          expect(
            decode,
            'released reads grant no candidate decode authority',
          ).not.toHaveBeenCalled()
          expect(auth, 'removed replay authenticates nothing').not.toHaveBeenCalled()
          expect(restore, 'removed replay restores nothing').not.toHaveBeenCalled()
          expect(result).toBeInstanceOf(PeerRemovedError)
          expect(s.created).toEqual([])
        } else {
          expect(decode, 'live replay decodes its real candidate').toHaveBeenCalled()
          expect(auth, 'live replay authenticates its real candidate').toHaveBeenCalled()
          expect(restore, 'live replay restores its real candidate').toHaveBeenCalled()
          await vi.waitFor(() => expect(owner?.installedKey()).toEqual(destination), {
            timeout: 10000,
          })
          expect(s.created.map(({ key }) => key)).toEqual([source, destination])
        }
      } finally {
        release.resolve()
        read.mockRestore()
        decode.mockRestore()
        auth.mockRestore()
        restore.mockRestore()
        owner?.dispose()
        await owner?.drained().catch(() => {})
        await s.f.close()
      }
    })
  }
})

const pendingDrain = {
  kind: 'pending-app-drain' as const,
  key: source,
  transition: 'source:eviction',
  path: 'received' as const,
  fromEpoch: 1,
  toEpoch: 2,
  evicted: [1],
  topics: [
    {
      protocol: 'chat',
      topicID: 'source:chat',
      segmentAnchorEpoch: 1,
      after: null,
      targetHead: null,
      reason: 'observation-lost' as const,
    },
  ],
  attempts: 2,
  nextRetryAt: 100,
  lastError: new Error('observer ended'),
}

function markClosure(options: api.RegistryPeerOptions, transition = 'switch:destination') {
  const mark = registryPeerExpectedClosure.get(options)
  expect(mark).toBeTypeOf('function')
  if (typeof mark === 'function') mark(transition)
}

function readRegistryDrain(owner: api.RegistryPeer): unknown {
  const read: unknown = Reflect.get(owner, 'appDrain')
  return typeof read === 'function' ? read() : undefined
}

describe('registry peer drain status and expected closure', () => {
  test('live manual recovery reports pending when its selected target is unresolved', async () => {
    const s = await setup(false)
    const owner = await s.start({
      resolveTarget: async () => {
        throw new Error('Target unavailable')
      },
    })
    try {
      await owner.ready
      expect(owner.status()).toEqual({ kind: 'running' })
      const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
        mode: 'resync',
        targetID: 'unresolved-target',
        commitTopicID: 'unresolved-commits',
        allowOpenFork: false,
      })
      const recovering = owner.runManualRecovery(saved)
      void recovering.catch(() => {})
      await vi.waitFor(async () =>
        expect((await s.f.safety().status(source)).manualRecovery).toMatchObject({
          kind: 'paused',
          reason: 'target-unresolved',
        }),
      )
      expect(owner.status()).toEqual({
        kind: 'pending',
        reason: 'target-unresolved',
        authorisationID: saved.id,
      })
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test.each(['no-reply', 'no-eligible-responder', 'target-behind'] as const)(
    'onRecovery reports pending before source selection: %s',
    async (pendingReason) => {
      const s = await setup(false)
      const completion = defer<void>()
      const owner = await s.start()
      try {
        await owner.ready
        const options = s.created[0]?.options
        if (options === undefined) throw new Error('Missing source build')
        options.onConfirmedRecovery({ record: s.recovery.record, completion: completion.promise })
        expect(owner.status()).toEqual({ kind: 'running' })
        await options.onRecovery?.({
          groupID,
          attemptID: s.recovery.record.id,
          trigger: 'automatic',
          phase: 'failed',
          reason: 'error',
          pendingReason,
        })
        expect(owner.status()).toEqual({ kind: 'pending', reason: pendingReason })
      } finally {
        owner.dispose()
        completion.resolve()
        await owner.drained()
        await s.f.close()
      }
    },
  )

  test('an unresolved live switch reports pending before source selection', async () => {
    const s = await setup(false)
    const coordinator = registryRecoveryCoordinator(s.f.registry)
    const resolve = vi
      .spyOn(coordinator, 'resolveRecoverySwitch')
      .mockResolvedValue({ kind: 'pending' })
    const owner = await s.start()
    try {
      await owner.ready
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      const options = s.created[0]?.options
      if (options === undefined) throw new Error('Missing source build')
      vi.useFakeTimers()
      options.onConfirmedRecovery({ record: s.recovery.record, completion: Promise.resolve() })
      expect(owner.status()).toEqual({ kind: 'running' })
      await vi.advanceTimersByTimeAsync(0)
      expect(resolve).toHaveBeenCalled()
      expect(owner.status()).toEqual({ kind: 'pending' })
    } finally {
      owner.dispose()
      await owner.drained()
      vi.useRealTimers()
      resolve.mockRestore()
      await s.f.close()
    }
  })

  test('host factory options do not expose expected-closure authority', async () => {
    const s = await setup(false)
    const owner = await s.start()
    try {
      await owner.ready
      expect(s.created[0]?.options).not.toHaveProperty('markExpectedClosure')
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('pending-app-drain ranks below pending', async () => {
    const s = await setup(false)
    const owner = await s.start({
      createPeer: async (key, options) => {
        s.created.push({ key, options })
        return Object.assign(peerDouble(), { appDrain: () => pendingDrain })
      },
    })
    try {
      await owner.ready
      expect(owner.status()).toEqual(pendingDrain)
      await s.created[0]?.options.onRecovery?.({
        groupID,
        attemptID: 'pending:recovery',
        trigger: 'automatic',
        phase: 'failed',
        reason: 'error',
        pendingReason: 'no-reply',
      })
      expect(owner.status()).toEqual({ kind: 'pending', reason: 'no-reply' })
      expect(readRegistryDrain(owner)).toEqual(pendingDrain)
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('stronger status never hides appDrain detail', async () => {
    const s = await setup(false)
    const owner = await s.start({
      createPeer: async (key, options) => {
        s.created.push({ key, options })
        return Object.assign(peerDouble(), { appDrain: () => pendingDrain })
      },
    })
    try {
      await owner.ready
      endReceive(s.created[0]?.options)
      expect(owner.status()).toEqual({ kind: 'receive-ended' })
      expect(readRegistryDrain(owner)).toEqual(pendingDrain)
      owner.dispose()
      expect(owner.status()).toEqual({ kind: 'disposed' })
      expect(readRegistryDrain(owner)).toEqual(pendingDrain)
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('a held coordinator failure keeps appDrain detail after its peer stops', async () => {
    const s = await setup(false)
    const completion = defer<void>()
    const owner = await s.start({
      createPeer: async (key, options) => {
        s.created.push({ key, options })
        return Object.assign(peerDouble(), { appDrain: () => pendingDrain })
      },
    })
    const error = new Error('coordinator failed during drain')
    try {
      await owner.ready
      s.created[0]?.options.onConfirmedRecovery({
        record: s.recovery.record,
        completion: completion.promise,
      })
      completion.reject(error)
      await vi.waitFor(() => expect(owner.peer()).toBeNull())
      expect(owner.status()).toEqual({ kind: 'failed', error })
      expect(owner.appDrain()).toEqual({ ...pendingDrain, nextRetryAt: null })
      const detail = owner.appDrain()
      if (detail === null) throw new Error('Missing stopped drain detail')
      detail.key.incarnation = 99
      detail.evicted.push(99)
      const topic = detail.topics[0]
      if (topic === undefined) throw new Error('Missing stopped drain topic')
      topic.topicID = 'caller mutation'
      detail.topics.push({ ...topic })
      expect(owner.appDrain()).toEqual({ ...pendingDrain, nextRetryAt: null })
      owner.dispose()
      await expect(owner.drained()).rejects.toBe(error)
    } finally {
      owner.dispose()
      await owner.drained().catch(() => {})
      await s.f.close()
    }
  })

  test.each([false, true])(
    '%s marked revocation classifies as switching; unmarked revocation is terminal',
    async (marked) => {
      const s = await setup(false)
      const owner = await s.start()
      try {
        await owner.ready
        const options = s.created[0]?.options
        if (options === undefined) throw new Error('Missing source build')
        if (marked) markClosure(options)
        const error = new Error('source revoked')
        options.onSourceRevoked(error)
        expect(owner.status()).toEqual(
          marked ? { kind: 'switching' } : { kind: 'source-revoked', error },
        )
      } finally {
        owner.dispose()
        await owner.drained()
        await s.f.close()
      }
    },
  )

  test('installing a new build clears the mark', async () => {
    const s = await setup(false)
    const owner = await s.start({
      createPeer: async (key, options) => {
        s.created.push({ key, options })
        if (key.incarnation === 2) markClosure(options, 'destination:construction')
        return peerDouble()
      },
    })
    try {
      await owner.ready
      const old = s.created[0]?.options
      if (old === undefined) throw new Error('Missing source build')
      markClosure(old)
      old.onSourceRevoked(new Error('expected source closure'))
      await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
      old.onConfirmedRecovery({ record: s.recovery.record, completion: Promise.resolve() })
      await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination))
      expect(owner.status()).toEqual({ kind: 'running' })
      const fresh = s.created[1]?.options
      if (fresh === undefined) throw new Error('Missing destination build')
      const error = new Error('external destination closure')
      fresh.onSourceRevoked(error)
      expect(owner.status()).toEqual({ kind: 'source-revoked', error })
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('stale-token revocation cannot poison a replacement build in the same retirement generation', async () => {
    const s = await setup(false)
    const owner = await s.start({
      resolveTarget: async () => ({
        id: target.targetID,
        commitTopicID: target.topicID,
        hub: new FakeHub(),
      }),
      createPeer: async (key, options) => {
        if (s.created.length === 1) {
          const old = s.created[0]?.options
          if (old === undefined) throw new Error('Missing old build')
          // start() already installed the new token, without any retirement generation change.
          old.onSourceRevoked(new Error('late predecessor closure'))
        }
        s.created.push({ key, options })
        return peerDouble()
      },
    })
    try {
      await owner.ready
      const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
        mode: 'resync',
        targetID: target.targetID,
        commitTopicID: target.topicID,
        allowOpenFork: false,
      })
      const recovering = owner.runManualRecovery(saved)
      void recovering.catch(() => {})
      await vi.waitFor(() => expect(s.created).toHaveLength(2))
      expect(owner.status()).toEqual({ kind: 'running' })
      expect(await recovering).toEqual(source)
      // A stale mark must be ignored as well as stale revocation.
      const old = s.created[0]?.options
      const fresh = s.created[1]?.options
      if (old === undefined || fresh === undefined) throw new Error('Missing replacement builds')
      markClosure(old)
      const error = new Error('current external closure')
      fresh.onSourceRevoked(error)
      expect(owner.status()).toEqual({ kind: 'source-revoked', error })
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })

  test('spent-set-corrupt outranks switch-blocked', async () => {
    const s = await setup(false)
    const capability = registrySafety(s.f.registry)
    if (capability === null) throw new Error('Missing safety capability')
    vi.spyOn(capability, 'onSwitchBlocked').mockImplementation((_key, sink) => {
      sink({ key: source, reason: 'opened-records', pending: 1 })
      return () => {}
    })
    await capability.persistGroupCondition(source, 'spent-set-corrupt', null)
    await s.f.corruptTrust(groupID, 'empty-spent')
    const owner = await s.start()
    try {
      await owner.ready
      expect(owner.status()).toMatchObject({ kind: 'spent-set-corrupt' })
    } finally {
      owner.dispose()
      await owner.drained()
      await s.f.close()
    }
  })
})

test('RegistryPeer skip delegates to installed peer', async () => {
  const s = await setup(false)
  const inner = peerDouble()
  const delegated = vi.fn(async () => {})
  Reflect.set(inner, 'skipAppDrain', delegated)
  const owner = await s.start({ createPeer: async () => inner })
  try {
    await owner.ready
    const method = Reflect.get(owner, 'skipAppDrain')
    expect(method).toBeTypeOf('function')
    const params = { topics: ['retained-chat'], unknownExtent: true }
    await Reflect.apply(method, owner, [params])
    expect(delegated).toHaveBeenCalledWith(params)
  } finally {
    owner.dispose()
    await owner.drained()
  }
})

test('RegistryPeer notices use group persistence while no peer is installed and after retirement', async () => {
  const s = await setup(false)
  const entered = defer<void>()
  const release = defer<void>()
  let handoff: ((value: ConfirmedRecoveryHandoff) => void) | undefined
  const row = {
    id: 'owed-drain-notice',
    key: source,
    transition: 'source-transition',
    scope: { kind: 'source' as const, key: source },
    cause: 'skip' as const,
    at: 17,
  }
  const lifetime = await s.f.device.groups.load(groupID)
  if (lifetime === null) throw new Error('Missing lifetime')
  await s.f.device.groups.transition(
    { groupID, mutationID: 'write-drain-notice', expected: lifetime },
    async (stores) => {
      await stores.incarnation(1).pending.abandon({ exemption: row })
    },
  )
  const owner = await s.start({
    createPeer: async (_key, options) => {
      handoff = options.onConfirmedRecovery
      entered.resolve()
      await release.promise
      return peerDouble()
    },
  })
  try {
    await entered.promise
    expect(owner.peer()).toBeNull()
    await expect(owner.skipAppDrain({ unknownExtent: true })).rejects.toMatchObject({
      name: 'GroupStateConflictError',
      message: 'No app drain pending',
    })
    expect(await owner.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
    release.resolve()
    await owner.ready
    await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
    if (handoff === undefined) throw new Error('Missing handoff')
    handoff({ record: s.recovery.record, completion: Promise.resolve() })
    await vi.waitFor(() => expect(owner.installedKey()).toEqual(destination), { timeout: 10000 })
    owner.dispose()
    await owner.drained()
    expect(await owner.listAppDrainNotices()).toEqual([{ id: row.id, exemption: row }])
    await owner.ackAppDrainNotice(row.id)
    expect(await owner.listAppDrainNotices()).toEqual([])
  } finally {
    release.resolve()
    owner.dispose()
    await owner.drained()
  }
})

test('manual recovery fences a parked automatic worker without awaiting it', async () => {
  const s = await setup(false)
  const completion = defer<void>()
  const giveUp = vi.spyOn(rpcAPI, 'giveUpAppDrain')
  let handoff: ((value: ConfirmedRecoveryHandoff) => void) | undefined
  const inner = peerDouble()
  const owner = await s.start({
    resolveTarget: async (id) => ({ id, hub: new FakeHub(), commitTopicID: target.topicID }),
    createPeer: async (_key, options) => {
      handoff = options.onConfirmedRecovery
      return inner
    },
  })
  try {
    await owner.ready
    if (handoff === undefined) throw new Error('Missing handoff')
    handoff({ record: s.recovery.record, completion: completion.promise })
    const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
      mode: 'resync',
      targetID: target.targetID,
      commitTopicID: target.topicID,
      allowOpenFork: false,
    })
    await expect(owner.runManualRecovery(saved)).resolves.toEqual(source)
    expect(
      giveUp.mock.calls.some(([peer, cause]) => peer === inner && cause === 'manual-recovery'),
    ).toBe(true)
    completion.reject(new Error('superseded automatic failure'))
    owner.dispose()
    await expect(owner.drained()).resolves.toBeUndefined()
  } finally {
    completion.resolve()
    owner.dispose()
    await owner.drained().catch(() => {})
    giveUp.mockRestore()
  }
})

test('a failed manual give-up leaves the installed source available for retry', async () => {
  const s = await setup(false)
  const inner = peerDouble()
  const giveUp = vi
    .spyOn(rpcAPI, 'giveUpAppDrain')
    .mockRejectedValueOnce(new Error('exemption write failed'))
  const owner = await s.start({ createPeer: async () => inner })
  try {
    await owner.ready
    const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
      mode: 'resync',
      targetID: target.targetID,
      commitTopicID: target.topicID,
      allowOpenFork: false,
    })
    await expect(owner.runManualRecovery(saved)).rejects.toThrow('exemption write failed')
    expect(owner.peer() === inner).toBe(true)
    expect(inner.status()).toEqual({ kind: 'running' })
  } finally {
    owner.dispose()
    await owner.drained().catch(() => {})
    giveUp.mockRestore()
  }
})

test('failed successor retirement releases the fence and reports later worker failure', async () => {
  const s = await setup(false)
  const owner = await s.start()
  await owner.ready
  const capability = registrySafety(s.f.registry)
  if (capability === null) throw new Error('Missing safety capability')
  const retire = vi.spyOn(capability, 'retire').mockRejectedValueOnce(new Error('retire rejected'))
  const later = new Error('later worker failed')
  try {
    const successor = await s.f.registry.seed(await s.f.makeHandle(0, 'failed-retire-successor'), {
      packageUse: null,
    })
    await expect(s.f.safety().recover(source, { mode: 'successor', successor })).rejects.toThrow(
      'retire rejected',
    )
    expect(owner.peer()).not.toBeNull()
    const options = s.created[0]?.options
    if (options === undefined) throw new Error('Missing source options')
    const completion = Promise.reject(later)
    void completion.catch(() => {})
    options.onConfirmedRecovery({ record: s.recovery.record, completion })
    await vi.waitFor(() => expect(owner.status()).toEqual({ kind: 'failed', error: later }))
  } finally {
    retire.mockRestore()
    owner.dispose()
    await owner.drained().catch((error: unknown) => {
      expect(error).toBe(later)
    })
  }
})

test('failed successor retirement keeps a backing-off recovery retry alive', async () => {
  const s = await setup(false)
  const owner = await s.start({
    resolveTarget: async () => {
      throw new Error('Target unavailable')
    },
  })
  const capability = registrySafety(s.f.registry)
  if (capability === null) throw new Error('Missing safety capability')
  const later = {
    name: 'GroupStateConflictError',
    message: 'Manual resync superseded by a successor choice',
  }
  const retire = vi.spyOn(capability, 'retire')
  try {
    await owner.ready
    const successor = await s.f.registry.seed(await s.f.makeHandle(0, 'backoff-retire-successor'), {
      packageUse: null,
    })
    const saved = await s.f.manualRecovery().authoriseManualRecovery(source, {
      mode: 'resync',
      targetID: 'unresolved-target',
      commitTopicID: 'unresolved-commits',
      allowOpenFork: false,
    })
    const recovering = owner.runManualRecovery(saved)
    void recovering.catch(() => {})
    await vi.waitFor(() =>
      expect(owner.status()).toEqual({
        kind: 'pending',
        reason: 'target-unresolved',
        authorisationID: saved.id,
      }),
    )
    retire.mockRejectedValueOnce(new Error('retire rejected'))
    await expect(s.f.safety().recover(source, { mode: 'successor', successor })).rejects.toThrow(
      'retire rejected',
    )
    await vi.waitFor(() => expect(owner.status()).toMatchObject({ kind: 'failed', error: later }), {
      timeout: 3000,
    })
    await expect(recovering).rejects.toMatchObject(later)
  } finally {
    retire.mockRestore()
    owner.dispose()
    await owner.drained().catch((error: unknown) => {
      expect(error).toMatchObject(later)
    })
    await s.f.close()
  }
})

test.each([false, true])(
  'registry source cancellation captures its lifecycle before awaiting the source drain (cold=%s)',
  async (cold) => {
    const s = await setup(cold, undefined, true, { mode: 'double', context: 'absent' })
    const entered = defer<void>()
    const release = defer<void>()
    const oldCleanup = vi.fn()
    const newCleanup = vi.fn()
    let cleanup = oldCleanup
    const capture = vi.fn(() => cleanup)
    const inner = peerDouble()
    const admission: rpcAPI.AdmissionContext = { admit: () => null, validate: () => false }
    rpcAPI.bindSourceDrainAdmission(inner, admission)
    const lifecycle = rpcAPI.bindRemovalLifecycle(admission, {
      captureCancel: capture,
      prepare: async () => ({ remaining: 0 }),
      close() {},
      settled() {},
      retry() {},
    })
    vi.spyOn(inner, 'drainSource').mockImplementation(async () => {
      entered.resolve()
      await release.promise
      return { kind: 'aborted', reason: 'fenced' }
    })
    let handoff: ((value: ConfirmedRecoveryHandoff) => void) | undefined
    const owner = await s.start({
      createPeer: async (_key, options) => {
        handoff = options.onConfirmedRecovery
        return inner
      },
    })
    try {
      if (!cold) {
        await owner.ready
        await s.f.installRows({ key: source, control: { putRejoin: s.recovery.record } })
        if (handoff === undefined) throw new Error('Missing recovery handoff')
        handoff({ record: s.recovery.record, completion: Promise.resolve() })
      }
      await entered.promise
      expect(capture, 'capture precedes the source await').toHaveBeenCalledTimes(1)
      cleanup = newCleanup
      release.resolve()
      await vi.waitFor(() => expect(oldCleanup).toHaveBeenCalledTimes(1))
      expect(newCleanup).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      owner.dispose()
      await owner.drained().catch(() => {})
      lifecycle.dispose()
      await s.f.close()
    }
  },
)
