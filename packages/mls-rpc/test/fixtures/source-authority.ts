import { nobleCrypto } from '@kokuin/crypto'
import * as Mls from '@kumiai/mls'
import {
  checkpointKeyHash,
  checkpointSignatureInput,
  commitInvite,
  commitKeyRotation,
  createInvite,
  createKeyPackageBundle,
  createNobleCryptoProvider,
  decodeEpochRosterFact,
  encodeClientState,
  encodeEpochCheckpoint,
  type GroupHandle,
  processWelcome,
  removeMember,
} from '@kumiai/mls'
import type { LogHub } from '@kumiai/rpc'
import {
  APP_TOPIC_LABEL,
  appBatch,
  asLogPosition,
  bindAppCompletionCoverage,
  type CapturedPendingRecovery,
  createGroupPeer,
  createOpenedAppHandler,
  digestAppliedCommit,
  encodeAppAAD,
  frameID,
} from '@kumiai/rpc'
import type {
  ConformanceSourceAuthorityFixture,
  ConformanceSourceBoundary,
  ConformanceSourceCounts,
} from '@kumiai/rpc-conformance'
import { vi } from 'vitest'

import { createRegistryAppPublication } from '../../src/app-publication.js'
import { createCheckpointService } from '../../src/checkpoint.js'
import { createControlAdoptionPort } from '../../src/control-adoption.js'
import { createControlBuildPort } from '../../src/control-build.js'
import { createControlValidationPort } from '../../src/control-validation.js'
import { createGroupCrypto } from '../../src/crypto.js'
import { createHandlerCompletion } from '../../src/handler-completion.js'
import { createManualRecoveryStore, type ManualRecoveryStore } from '../../src/manual-recovery.js'
import { createLedgerEntrySlot } from '../../src/mls.js'
import { decodeStoredValue, physicalRecordKey, recordAAD } from '../../src/persistence-codec.js'
import type {
  GroupStateRecord,
  ManualRecoveryRecord,
  PendingAppFrame,
} from '../../src/persistence-types.js'
import { createRecoveryContinuationPort } from '../../src/registry/continuation.js'
import { registryReceiveSlots } from '../../src/registry/live-receive.js'
import { registryRecoveryCoordinator } from '../../src/registry/recovery-coordinator.js'
import { createRecoverySwitchFactory } from '../../src/registry/switch-write.js'
import { createRegistryGroupMLS } from '../../src/registry-group-mls.js'
import {
  createRegistryPeer,
  type RegistryPeer,
  type RegistryPeerOptions,
} from '../../src/registry-peer.js'
import { deferred } from '../../src/runtime.js'
import {
  drainRegistryMaintenance,
  dropRegistryOwner,
  gateRegistryMaintenance,
  registryLeaseSnapshot,
} from '../../src/testing.js'
import { createDeterministicAtRestCodec } from './at-rest.js'
import { createCapturedFormerMember, createForkRecoveryRealFixture } from './captured-recovery.js'
import { provisionDevicePackage } from './device-packages.js'
import { orderedCoverage } from './handler-completion.js'
import { createAsyncLocalOwnershipContext } from './ownership-context.js'
import { buildRealRotation } from './real-group.js'
import {
  createRegistryFixture,
  type RegistryFixture,
  registryFixtureCapturedRecovery,
  registryFixtureForceOwnerMarker,
  registryFixtureRemoveMetadata,
  registryFixtureSourceDiagnostics,
} from './registry.js'
import { createRegistryCryptoGroup } from './registry-crypto.js'
import { registryHandle } from './registry-welcome.js'
import { MemoryControlHandle, memoryModel } from './sealed-memory-mls.js'
import { flushReady } from './source-executor.js'
import { writeSideRow } from './storage-persistence.js'

// Load ordinary rpc adapters without adding fixture-only exports to the package.
const { createHubMux } = (await import(
  new URL('../../../rpc/src/hub-mux.ts', import.meta.url).href
)) as {
  createHubMux(params: {
    hub: LogHub
    localDID: string
    sourceWire: Awaited<ReturnType<RegistryFixture['registry']['sourceWire']>>
  }): {
    publish(params: { topicID: string; payload: Uint8Array }): Promise<unknown>
    fetchTopic(params: { topicID: string }): Promise<unknown>
    retainTopic(topicID: string): void
    dispose(): Promise<void>
  }
}
const { FakeHub } = (await import(
  new URL('../../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as {
  FakeHub: new () => LogHub
}
const boundaries: Array<ConformanceSourceBoundary> = [
  'private-restore',
  'open',
  'seal',
  'sign',
  'export',
  'derive',
  'fetch',
  'publish',
]
function counter(): ConformanceSourceCounts {
  return Object.fromEntries(boundaries.map((key) => [key, 0])) as ConformanceSourceCounts
}
function latch() {
  const entered = deferred<void>()
  const released = deferred<void>()
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    arrive: () => entered.resolve(),
    wait: released.promise,
  }
}

type Options = { mode: 'real-mls' | 'double'; groupID: string; ownershipContext: boolean }

export async function createSourceAuthorityFixture(
  options: Options,
): Promise<ConformanceSourceAuthorityFixture<GroupHandle>> {
  let counts = counter()
  const pauses = new Map<ConformanceSourceBoundary, ReturnType<typeof latch>>()
  const releases = new Set<() => void>()
  const faults = new Map<ConformanceSourceBoundary, Error>()
  let enabled = false
  let suspendedHandle: GroupHandle | undefined
  let exported: Uint8Array | undefined
  const restorations: Array<() => void> = []
  const before = async (boundary: ConformanceSourceBoundary) => {
    const pause = pauses.get(boundary)
    if (pause === undefined) return
    pauses.delete(boundary)
    pause.arrive()
    await pause.wait
  }
  const enter = async (boundary: ConformanceSourceBoundary) => {
    if (!enabled) return
    counts[boundary]++
    const root = deviceRoot
    deviceRoot = undefined
    root?.()
    await before(boundary)
    const fault = faults.get(boundary)
    if (fault !== undefined) {
      faults.delete(boundary)
      throw fault
    }
  }
  let deviceRoot: (() => void) | undefined
  const originalProvider = createNobleCryptoProvider()
  const provider = {
    async getCiphersuiteImpl(...args: Parameters<typeof originalProvider.getCiphersuiteImpl>) {
      const suite = await originalProvider.getCiphersuiteImpl(...args)
      return {
        ...suite,
        kdf: {
          ...suite.kdf,
          async expand(...input: Parameters<typeof suite.kdf.expand>) {
            await enter('derive')
            return suite.kdf.expand(...input)
          },
          async extract(...input: Parameters<typeof suite.kdf.extract>) {
            await enter('derive')
            return suite.kdf.extract(...input)
          },
        },
        signature: {
          ...suite.signature,
          async sign(...input: Parameters<typeof suite.signature.sign>) {
            return suite.signature.sign(...input)
          },
        },
        hpke: {
          ...suite.hpke,
          async open(...input: Parameters<typeof suite.hpke.open>) {
            await enter('open')
            return suite.hpke.open(...input)
          },
          async seal(...input: Parameters<typeof suite.hpke.seal>) {
            await enter('seal')
            return suite.hpke.seal(...input)
          },
          async deriveKeyPair(...input: Parameters<typeof suite.hpke.deriveKeyPair>) {
            await enter('derive')
            return suite.hpke.deriveKeyPair(...input)
          },
          async encryptAead(...input: Parameters<typeof suite.hpke.encryptAead>) {
            await enter('seal')
            return suite.hpke.encryptAead(...input)
          },
          async decryptAead(...input: Parameters<typeof suite.hpke.decryptAead>) {
            await enter('open')
            return suite.hpke.decryptAead(...input)
          },
        },
      }
    },
  }
  let realResponder: { identity: RegistryFixture['identity']; group: GroupHandle } | undefined
  const group = await createRegistryCryptoGroup(options.mode, options.groupID, 2, {
    options: { cryptoProvider: provider },
    observeRealGroup: (initial) => {
      realResponder = { identity: initial.committer.identity, group: initial.committer.handle }
    },
    ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
    backgroundMaintenance: 'gated',
  })
  let f = group.fixture()
  let access = group.access()
  let key = group.key
  let closed = false
  let failStopError: unknown
  const sourceGroupID = key.groupID
  const instrument = (
    base: typeof MemoryControlHandle.prototype,
    method: 'encryptApplication' | 'decrypt' | 'decryptStaged' | 'readSenderData' | 'exportSecret',
    boundary: ConformanceSourceBoundary,
  ) => {
    const original = base[method]
    // These methods are the independent double's actual crypto implementation, including throws.
    const spy = vi.spyOn(base, method).mockImplementation(async function (
      this: MemoryControlHandle,
      ...args: Array<unknown>
    ) {
      if (this.groupID === sourceGroupID && enabled) {
        suspendedHandle = this
        const root = deviceRoot
        deviceRoot = undefined
        root?.()
        await enter(boundary)
        // Pause a completed non-cancellable primitive; its continuation still needs authority.
        const value: unknown = await Reflect.apply(original, this, args)
        await enter('derive')
        return value
      }
      return Reflect.apply(original, this, args)
    } as (typeof base)[typeof method])
    restorations.push(() => spy.mockRestore())
  }
  if (options.mode === 'double') {
    instrument(MemoryControlHandle.prototype, 'encryptApplication', 'seal')
    instrument(MemoryControlHandle.prototype, 'decrypt', 'open')
    instrument(MemoryControlHandle.prototype, 'readSenderData', 'open')
    instrument(MemoryControlHandle.prototype, 'decryptStaged', 'open')
    instrument(MemoryControlHandle.prototype, 'exportSecret', 'export')
  }
  // Export initiation is distinct from the provider's internal derivations.
  const { GroupHandle: Handle } = await import('@kumiai/mls')
  const originalExport = Handle.prototype.exportSecret
  const exportSpy = vi.spyOn(Handle.prototype, 'exportSecret').mockImplementation(async function (
    this: GroupHandle,
    ...args
  ) {
    if (this.groupID === sourceGroupID) await enter('export')
    return Reflect.apply(originalExport, this, args)
  })
  restorations.push(() => exportSpy.mockRestore())
  const originalEncrypt = Handle.prototype.encryptApplication
  const encryptSpy = vi.spyOn(Handle.prototype, 'encryptApplication').mockImplementation(function (
    this: GroupHandle,
    ...args
  ) {
    if (this.groupID === sourceGroupID && enabled) suspendedHandle = this
    return Reflect.apply(originalEncrypt, this, args)
  })
  restorations.push(() => encryptSpy.mockRestore())
  const originalSign = nobleCrypto.sign.bind(nobleCrypto)
  const signSpy = vi.spyOn(nobleCrypto, 'sign').mockImplementation(async (params) => {
    await enter('sign')
    return originalSign(params)
  })
  restorations.push(() => signSpy.mockRestore())
  const originalRestore = Mls.restoreGroup
  const restoreSpy = vi.spyOn(Mls, 'restoreGroup').mockImplementation(async (params) => {
    await enter('private-restore')
    return originalRestore(params)
  })
  restorations.push(() => restoreSpy.mockRestore())
  const warm = async () => {
    gateRegistryMaintenance(f.registry).release()
    await drainRegistryMaintenance(access)
  }
  await warm()
  let mls = await createRegistryGroupMLS({
    registry: f.registry,
    key,
    recovery: f.environment,
    identity: f.identity,
    entrySlot: createLedgerEntrySlot(),
    target: { targetID: 'authority-hub', topicID: 'authority-control' },
  })
  const checkpoint = createCheckpointService({ registry: f.registry, key, identity: f.identity })
  const fact = (await checkpoint.readRecords()).find((row) => row.kind === 'fact')
  if (fact === undefined) throw new Error('Missing installed checkpoint fact')
  const installedFact = fact
  const rosterFact = decodeEpochRosterFact(installedFact.canonical)
  const signer = rosterFact.members.find(
    (member) => member.keyHash === checkpointKeyHash(f.identity.publicKey),
  )
  if (signer === undefined) throw new Error('Missing checkpoint signer')
  const checkpointBody = {
    v: 1 as const,
    type: 'kumiai/checkpoint/v1' as const,
    groupID: key.groupID,
    genesisHash: rosterFact.genesisHash,
    ciphersuite: rosterFact.ciphersuite,
    epoch: rosterFact.epoch,
    authHash: rosterFact.authHash,
    parentAuthHash: rosterFact.parentAuthHash,
    keyHash: signer.keyHash,
    leafIndex: signer.leafIndex,
  }
  const checkpointSuite = await provider.getCiphersuiteImpl(rosterFact.ciphersuite)
  const publicCheckpoint = encodeEpochCheckpoint(
    checkpointBody,
    await checkpointSuite.signature.sign(
      f.identity.privateKey,
      checkpointSignatureInput(checkpointBody),
    ),
  )
  const ephemeral: Array<Uint8Array> = []
  const durable: Array<{
    ciphertext: Uint8Array
    frame: {
      groupID: string
      incarnation: number
      id: string
      topicID: string
      protocol: string
      segment: number
      position: string
    }
    expectedAAD: Uint8Array
  }> = []
  // Prepare sender data outside the measured call, so host crypto cannot satisfy calibration.
  const { encodeEventFrame } = await import('@kumiai/broadcast')
  for (let index = 0; index < 20; index++) {
    ephemeral.push(await group.sender.handle.encrypt({ plaintext: new Uint8Array([1, 2, 3]) }))
    const aad = encodeAppAAD({ topicID: 'authority-saved', intent: 'log' })
    const ciphertext = await group.sender.handle.encrypt({
      plaintext: encodeEventFrame({ prc: 'posted', data: { saved: true } }),
      aad,
    })
    durable.push({
      ciphertext,
      expectedAAD: aad,
      frame: {
        ...key,
        id: frameID('authority-saved', ciphertext),
        topicID: 'authority-saved',
        protocol: 'chat',
        segment: access.epoch(),
        position: String(index + 1).padStart(4, '0'),
      },
    })
  }
  if (realResponder === undefined) throw new Error('Missing real recovery responder')
  const recoveryResponder = {
    identity: realResponder.identity,
    group: (await commitKeyRotation(realResponder.group)).newGroup,
  }
  const controlCommit =
    options.mode === 'real-mls'
      ? await buildRealRotation(realResponder.group)
      : memoryModel(group.group.committer.handle).buildCommit([])
  const removalCommit = await group.prepareCommit(0)
  await mls.readCommitHeader(controlCommit)
  const body = new Uint8Array([1, 2, 3])
  let cryptoPort = createGroupCrypto({ access })
  const entries = await cryptoPort.sealEntries(body)
  const hub = new FakeHub()
  let transportSettlement: ReturnType<typeof latch> | undefined
  const originalPublish = hub.publish.bind(hub)
  hub.publish = async (...args) => {
    counts.publish++
    const result = await originalPublish(...args)
    const pause = transportSettlement
    if (pause !== undefined) {
      transportSettlement = undefined
      pause.arrive()
      await pause.wait
    }
    return result
  }
  const originalFetch = hub.fetchTopic.bind(hub)
  hub.fetchTopic = async (...args) => {
    counts.fetch++
    return originalFetch(...args)
  }
  const muxes: Array<ReturnType<typeof createHubMux>> = []
  const makeMux = async () => {
    const mux = createHubMux({
      hub,
      localDID: f.identity.id,
      sourceWire: await f.registry.sourceWire(key),
    })
    mux.retainTopic('authority-wire')
    muxes.push(mux)
    return mux
  }
  let mux = await makeMux()
  async function process(commit: Uint8Array) {
    const epoch = access.epoch()
    await mls.processCommit({
      commit,
      context: {
        adoption: (staged) => ({
          mutationID: crypto.randomUUID(),
          changes: {
            commitOnce: null,
            cursor: { position: asLogPosition('0001'), epoch: staged.epochAfter },
            putApplied: [
              {
                epoch,
                digest: digestAppliedCommit(commit),
                payloadDigest: digestAppliedCommit(commit),
                sequenceID: asLogPosition('0001'),
                opID: null,
                removed: staged.removed,
              },
            ],
          },
        }),
      },
    })
  }
  async function remove() {
    await process(removalCommit)
  }
  const saved: Array<PendingAppFrame> = []
  async function completeSavedPlaintext() {
    const completion = createHandlerCompletion({ persistence: f.device.groups, key: group.key })
    const coverage =
      saved.length === 0
        ? undefined
        : bindAppCompletionCoverage(completion, orderedCoverage(saved).source)
    const handler = createOpenedAppHandler({
      localDID: f.identity.id,
      protocols: { chat: { posted: { type: 'event', retain: 'log' } } },
      completion,
      openedDeliveryContext: createAsyncLocalOwnershipContext(),
      handlers: {
        chat: {
          posted: {
            mode: 'transactional',
            handle: async ({ tx }) => {
              await writeSideRow(tx, 'source-authority-completed', new Uint8Array([1]))
            },
          },
        },
      },
    })
    try {
      for (const record of saved) await handler.deliver(record)
    } finally {
      coverage?.unbind()
    }
  }
  let preparedWelcome:
    | { handle: GroupHandle; packageUse: Awaited<ReturnType<RegistryFixture['packageUse']>> }
    | undefined
  async function prepareWelcome() {
    if (preparedWelcome !== undefined) return
    if (realResponder === undefined) throw new Error('Missing Welcome author')
    const leafIndex = realResponder.group.findMemberLeafIndex(f.identity.id)
    if (leafIndex === undefined) throw new Error('Missing original receiver')
    const removed = await removeMember({ group: realResponder.group, leafIndex })
    const bundle = await createKeyPackageBundle({ identity: f.identity, ...f.environment.options })
    const { invite } = await createInvite({
      group: removed.newGroup,
      identity: realResponder.identity,
      recipientDID: f.identity.id,
      permission: 'member',
    })
    const added = await commitInvite({
      group: removed.newGroup,
      keyPackage: bundle.publicPackage,
      invite,
    })
    const joined = await processWelcome({
      identity: f.identity,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundle,
      ratchetTree: added.newGroup.state.ratchetTree,
      options: f.environment.options,
    })
    preparedWelcome = {
      handle: await registryHandle({
        mode: options.mode,
        handle: joined.group,
        options: f.environment.options,
      }),
      packageUse: await provisionDevicePackage({
        device: f.device,
        identity: f.identity,
        options: f.environment.options,
        sourceID: 'registry-welcome-last-resort',
        kind: 'last-resort',
        bundle,
      }),
    }
  }
  let preparedRecovery: Awaited<ReturnType<typeof registryFixtureCapturedRecovery>> | undefined
  const prepareSwitch = async () => {
    preparedRecovery ??= await registryFixtureCapturedRecovery(f, key, {
      confirm: true,
      responder: recoveryResponder,
    })
  }
  const switchWith = async (change: 'valid' | 'mutation' | 'version') => {
    await prepareSwitch()
    const recovery = preparedRecovery
    if (recovery === undefined) throw new Error('Missing prepared recovery')
    const record = recovery.record
    const pending = await mls.capturedRecovery?.restoreRecovery(record.candidate, record.requestKey)
    if (pending === undefined) throw new Error('Missing captured recovery adapter')
    const factory = createRecoverySwitchFactory(record)
    await pending.onAccepted(
      change === 'version'
        ? { ...recovery.source, stateVersion: recovery.source.stateVersion + 1 }
        : recovery.source,
      recovery.proof,
      (staged) => {
        const write = factory(staged)
        return change === 'mutation' ? { ...write, mutationID: crypto.randomUUID() } : write
      },
    )
    key = { groupID: sourceGroupID, incarnation: key.incarnation + 1 }
    return key
  }
  const peerOwners: Array<RegistryPeer> = []
  let peerOptions: RegistryPeerOptions | undefined
  let confirmedCallback: RegistryPeerOptions['onConfirmedRecovery'] | undefined
  async function startPeer() {
    const target = preparedRecovery?.record.target ?? {
      targetID: 'registry-recovery-hub',
      topicID: `commits/${key.groupID}`,
    }
    const owner = await createRegistryPeer({
      registry: f.registry,
      key: group.key,
      recovery: f.environment,
      target,
      resolveTarget: async (id) => ({ id, commitTopicID: 'authority-manual-control', hub }),
      continuation: createRecoveryContinuationPort({
        registry: f.registry,
        persistence: f.device.groups,
      }),
      createMLS: (current, _confirmed, options) =>
        createRegistryGroupMLS({
          registry: f.registry,
          key: current,
          recovery: f.environment,
          identity: f.identity,
          entrySlot: createLedgerEntrySlot(),
          target: options.target,
          manualRecovery: options.manualRecovery,
        }),
      createPeer: async (current, options) => {
        peerOptions = options
        const currentAccess = await f.registry.access(current.groupID)
        const ports = f.device.groups.ports(current)
        const build = createControlBuildPort({
          access: currentAccess,
          control: ports.control,
          resolveBuild: async () => ({ kind: 'rotation' }),
          now: Date.now,
          newID: () => crypto.randomUUID(),
        })
        return createGroupPeer({
          ...options,
          hub,
          crypto: createGroupCrypto({ access: currentAccess }),
          control: ports.control,
          anchorStore: ports.anchor,
          appCursorStore: ports.cursor,
          appOutbox: ports.outbox,
          appPublication: createRegistryAppPublication(currentAccess),
          appOutboxLimit: 16,
          localDID: f.identity.id,
          protocols: {},
          handlers: {},
          prepareBuild: build.prepareBuild,
          validation: createControlValidationPort({
            access: currentAccess,
            identity: f.identity,
            options: f.environment.options,
          }),
          adopt: createControlAdoptionPort({ access: currentAccess, control: ports.control }).adopt,
          readEvidence: () => f.device.groups.readEvidence(current),
          deliverWelcome: async () => {
            throw new Error('Unexpected Welcome delivery in source witness')
          },
        })
      },
    })
    peerOwners.push(owner)
    await owner.ready
    return owner
  }
  let switchArgs: Parameters<RegistryFixture['registry']['switchIncarnation']> | undefined
  const ordinarySwitch = f.registry.switchIncarnation.bind(f.registry)
  const switchObserver = vi.spyOn(f.registry, 'switchIncarnation').mockImplementation((...args) => {
    switchArgs = args
    return ordinarySwitch(...args)
  })
  restorations.push(() => switchObserver.mockRestore())
  let manualStore: ManualRecoveryStore | undefined
  let manualRecord: ManualRecoveryRecord | undefined
  let lastResult: unknown
  let maintenanceGate: ReturnType<typeof gateRegistryMaintenance> | undefined
  let adoption: Awaited<ReturnType<RegistryFixture['acceptedOrdinary']>> | undefined
  let timerFixture: Awaited<ReturnType<typeof createForkRecoveryRealFixture>> | undefined
  let timerService: ReturnType<typeof createCheckpointService> | undefined
  let emittedNotices = 0
  let timerFrame: Uint8Array | undefined
  let renewalFixture: RegistryFixture | undefined
  let renewalInvoke: (() => Promise<unknown>) | undefined
  let absentHandle: Parameters<RegistryFixture['registry']['seed']>[0] | undefined
  let openedCandidateVerdict: Awaited<ReturnType<typeof mls.openRecoveryVerdict>> | undefined
  let candidate: CapturedPendingRecovery | undefined
  let heldRequest:
    | { requestID: string; request: Uint8Array; requestKey: Uint8Array; sealed: Uint8Array }
    | undefined
  let absence: Uint8Array | undefined
  const publication = {
    seq: 5151,
    protocol: 'chat',
    prc: 'posted',
    data: encodeEventFrame({ prc: 'posted', data: { saved: true } }),
    status: 'accepted' as const,
    lastAttempt: null,
  }
  async function prepareHeldRequest() {
    if (heldRequest !== undefined) return
    const requestID = crypto.randomUUID()
    const held = await mls.createRecoveryRequest({ requestID, comparisonEpoch: access.epoch() })
    const sealed = await Mls.sealCapturedGroupInfo({
      group: recoveryResponder.group,
      identity: recoveryResponder.identity,
      request: new TextDecoder().decode(held.request),
      captureHead: null,
    })
    heldRequest = { ...held, requestID, sealed }
  }
  async function prepareAlias(alias: string) {
    if (alias === 'checkpointRetry') {
      timerFixture = await createForkRecoveryRealFixture(false, {
        mode: options.mode,
        ownership: options.ownershipContext ? 'supplied' : 'absent',
        backgroundMaintenance: 'gated',
      })
      const local = timerFixture.local()
      const remote = timerFixture.remote()
      const remoteService = createCheckpointService({
        registry: remote.registry,
        key: timerFixture.key,
        identity: remote.identity,
      })
      const frame = (await remoteService.exportCheckpoints(timerFixture.key, [10]))[0]
      const canonical = await timerFixture.service().checkpointFact(timerFixture.key, 10)
      if (frame === undefined || canonical === null)
        throw new Error('Missing genuine fork checkpoint')
      const roster = decodeEpochRosterFact(canonical)
      const member = roster.members.find(
        (member) => member.keyHash === checkpointKeyHash(local.identity.publicKey),
      )
      if (member === undefined) throw new Error('Missing authentic fork signer')
      const body = {
        ...Mls.decodeEpochCheckpoint(frame).body,
        keyHash: member.keyHash,
        leafIndex: member.leafIndex,
      }
      const suite = await provider.getCiphersuiteImpl(roster.ciphersuite)
      timerFrame = encodeEpochCheckpoint(
        body,
        await suite.signature.sign(local.identity.privateKey, checkpointSignatureInput(body)),
      )
      timerService = createCheckpointService({
        registry: local.registry,
        key: timerFixture.key,
        identity: local.identity,
        onForkNotice: () => {
          emittedNotices++
        },
      })
    }
    if (alias === 'bindingRenewal') {
      const former = await createCapturedFormerMember(true)
      const source = former.requester.handle
      const renewed = await createRegistryFixture({
        mode: options.mode,
        setup: 'empty',
        groupID: source.groupID,
        identity: former.requester.identity,
        options: { cryptoProvider: provider },
        ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        backgroundMaintenance: 'gated',
      })
      renewalFixture = renewed
      const installed = await renewed.registry.seed(
        await registryHandle({
          mode: options.mode,
          handle: source,
          options: renewed.environment.options,
        }),
        { packageUse: await renewed.packageUse() },
      )
      const port = await createRegistryGroupMLS({
        registry: renewed.registry,
        key: installed,
        recovery: {
          ...renewed.environment,
          recoveryBinding: async () => {
            await renewed.device.load()
            return null
          },
        },
        identity: renewed.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'renewal-hub', topicID: 'renewal-control' },
      })
      const requestID = crypto.randomUUID()
      const held = await port.createRecoveryRequest({ requestID })
      const sealed = await Mls.sealCapturedGroupInfo({
        group: former.responder.handle,
        identity: former.responder.identity,
        request: new TextDecoder().decode(held.request),
        captureHead: null,
      })
      const pending = await port.capturedRecovery?.applyRecovery(sealed, requestID, held.requestKey)
      if (pending == null || 'renewalRequired' in pending)
        throw new Error('Genuine controller candidate refused')
      pending.markBindingUnusable()
      renewalInvoke = async () =>
        port.capturedRecovery?.applyRecovery(sealed, requestID, held.requestKey)
    }
    if (['manualRunner', 'manualTarget'].includes(alias)) {
      await startPeer()
      manualStore = createManualRecoveryStore({
        registry: f.registry,
        persistence: f.device.groups,
        key,
        resolveTarget: async (id) => ({ id, commitTopicID: 'authority-manual-control', hub }),
      })
      manualRecord = await manualStore.authoriseManualRecovery(key, {
        mode: 'resync',
        targetID: 'authority-manual',
        commitTopicID: 'authority-manual-control',
        allowOpenFork: false,
      })
    }
    if (alias === 'seed') await prepareWelcome()
    if (alias === 'seedAbsent') absentHandle = await f.makeHandle(0, `${sourceGroupID}-absent`)
    if (alias === 'switchReplay') await switchWith('valid')
    if (['peerReplay', 'resolveSwitch', 'reconcile'].includes(alias)) await prepareSwitch()
    if (alias === 'reconcile') {
      await prepareHeldRequest()
      if (preparedRecovery === undefined) throw new Error('Missing reconciliation record')
      mls = await createRegistryGroupMLS({
        registry: f.registry,
        key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: preparedRecovery.record.target,
      })
    }
    if (alias === 'confirmedCallback') {
      await startPeer()
      confirmedCallback = peerOptions?.onConfirmedRecovery
      await prepareSwitch()
    }
    if (alias === 'access') {
      enabled = false
      f = await f.reopen()
      enabled = true
    }
    if (alias === 'adopt') adoption = await f.acceptedOrdinary(access)
    if (['publication', 'publicationSnapshot'].includes(alias)) {
      await f.device.groups.ports(key).anchor.save({
        anchor: {
          epoch: access.epoch(),
          secret: (await cryptoPort.exportSecret({ label: APP_TOPIC_LABEL })).secret,
        },
      })
      await f.device.groups.ports(key).outbox.put(publication)
    }
    if (alias === 'maintenance') {
      maintenanceGate = gateRegistryMaintenance(f.registry)
      releases.add(maintenanceGate.release)
    }
    if (['maintenance', 'handoff'].includes(alias)) {
      dropRegistryOwner(access)
      access = await f.registry.access(key.groupID)
    }
    if (
      [
        'switch',
        'candidateAccept',
        'candidateSerialize',
        'candidateMark',
        'candidateJudge',
        'candidateKey',
        'restoreCandidate',
        'openVerdict',
      ].includes(alias)
    )
      await prepareSwitch()
    if (
      [
        'candidateAccept',
        'candidateSerialize',
        'candidateKey',
        'candidateMark',
        'candidateJudge',
      ].includes(alias)
    ) {
      if (preparedRecovery === undefined) throw new Error('Missing prepared candidate')
      candidate = await mls.capturedRecovery?.restoreRecovery(
        preparedRecovery.record.candidate,
        preparedRecovery.record.requestKey,
      )
      if (candidate === undefined) throw new Error('Missing captured candidate')
    }
    if (alias === 'candidateJudge') {
      if (preparedRecovery === undefined || candidate === undefined)
        throw new Error('Missing candidate verdict')
      const record = preparedRecovery.record
      if (record.verdict == null) throw new Error('Missing genuine verdict')
      await candidate.confirmationKey({
        position: record.position as string,
        commitDigest: digestAppliedCommit(candidate.commit),
      })
      openedCandidateVerdict = await mls.openRecoveryVerdict({
        requestKey: record.requestKey,
        requestID: record.requestID,
        sealed: record.verdict,
      })
      if (openedCandidateVerdict === null) throw new Error('Genuine verdict refused')
    }
    if (['buildCandidate', 'inspectCapture', 'rosterAbsence'].includes(alias))
      await prepareHeldRequest()
    if (alias === 'rosterAbsence') {
      if (realResponder === undefined || heldRequest === undefined)
        throw new Error('Missing absence request')
      const responder = realResponder
      const leafIndex = responder.group.findMemberLeafIndex(f.identity.id)
      if (leafIndex === undefined) throw new Error('Missing removal target')
      const removed = await removeMember({ group: responder.group, leafIndex })
      const sourceBody = {
        ...checkpointBody,
        keyHash: checkpointKeyHash(responder.identity.publicKey),
        leafIndex: responder.group.state.privatePath.leafIndex,
      }
      const nextBody = {
        ...sourceBody,
        epoch: Number(removed.newGroup.epoch),
        authHash: Mls.checkpointAuthHash({
          groupID: sourceGroupID,
          genesisHash: rosterFact.genesisHash,
          epoch: Number(removed.newGroup.epoch),
          epochAuthenticator: removed.newGroup.state.keySchedule.epochAuthenticator,
        }),
        parentAuthHash: sourceBody.authHash,
      }
      const lineage = await Promise.all(
        [sourceBody, nextBody].map(async (body) =>
          encodeEpochCheckpoint(
            body,
            await checkpointSuite.signature.sign(
              responder.identity.privateKey,
              checkpointSignatureInput(body),
            ),
          ),
        ),
      )
      const sealed = await Mls.sealRosterAbsenceReply({
        group: removed.newGroup,
        identity: responder.identity,
        request: new TextDecoder().decode(heldRequest.request),
        captureHead: null,
        retainedRosterFacts: [installedFact.canonical],
        lineage,
      })
      if (sealed === null) throw new Error('Roster fixture could not seal genuine absence')
      absence = sealed
    }
    if (alias === 'checkpointExport') await checkpoint.signInstalled(installedFact.id)
  }
  let pendingFault: ReturnType<RegistryFixture['armNextWorkFault']> | undefined
  const witness: ConformanceSourceAuthorityFixture<GroupHandle>['witness'] = {
    pauseNext(boundary) {
      if (pauses.has(boundary)) throw new Error(`Already paused ${boundary}`)
      const pause = latch()
      pauses.set(boundary, pause)
      releases.add(pause.release)
      return pause
    },
    counts: () => ({ ...counts }),
    resetCounts: () => {
      counts = counter()
    },
    flushReady,
    async invoke(alias) {
      switch (alias) {
        case 'peerStart':
        case 'peerReplay': {
          const owner = await startPeer()
          lastResult = owner.status()
          await flushReady()
          break
        }
        case 'manualRunner': {
          if (manualRecord === undefined) throw new Error('Missing real manual authorisation')
          lastResult = await peerOwners[0]?.runManualRecovery(manualRecord)
          break
        }
        case 'manualTarget': {
          if (manualRecord === undefined || manualStore === undefined)
            throw new Error('Missing real manual authorisation')
          lastResult = await manualStore.resolveManualRecoveryTarget(manualRecord.id)
          break
        }
        case 'confirmedCallback': {
          if (confirmedCallback === undefined || preparedRecovery === undefined)
            throw new Error('Missing real peer callback')
          const record = preparedRecovery.record
          const completion = f.device.groups
            .ports(group.key)
            .control.load()
            .then((control) => {
              if (control.rejoin?.id !== record.id)
                throw new Error('Confirmed publication record moved')
            })
          confirmedCallback({ record, completion })
          for (
            let turn = 0;
            turn < 1000 && peerOwners.at(-1)?.status().kind === 'switching';
            turn++
          ) {
            await flushReady()
            await new Promise((resolve) => setTimeout(resolve, 1))
          }
          lastResult = peerOwners.at(-1)?.status()
          break
        }
        case 'switchReplay': {
          if (switchArgs === undefined) throw new Error('Missing genuinely committed switch')
          lastResult = await f.registry.switchIncarnation(...switchArgs)
          break
        }
        case 'resolveSwitch': {
          if (preparedRecovery === undefined) throw new Error('Missing confirmed switch')
          lastResult = await registryRecoveryCoordinator(f.registry).resolveRecoverySwitch(
            preparedRecovery.record,
          )
          break
        }
        case 'reconcile': {
          if (preparedRecovery === undefined || heldRequest === undefined)
            throw new Error('Missing recapture')
          lastResult = await mls.capturedRecovery?.reconcileCapture(preparedRecovery.record, {
            ...heldRequest,
            epochFloor: null,
          })
          break
        }
        case 'checkpointRetry': {
          if (timerService === undefined || timerFrame === undefined || timerFixture === undefined)
            throw new Error('Missing genuine fork timer')
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
          try {
            await timerService.importCheckpoint(timerFixture.key, timerFrame)
            await timerService.readRecords()
            const scheduled = vi.getTimerCount()
            await vi.runOnlyPendingTimersAsync()
            lastResult = { scheduled, emitted: emittedNotices }
          } finally {
            vi.useRealTimers()
          }
          break
        }
        case 'bindingRenewal':
          if (renewalInvoke === undefined) throw new Error('Missing controller renewal')
          lastResult = await renewalInvoke()
          break
        case 'seedAbsent': {
          if (absentHandle === undefined) throw new Error('Missing absent group handle')
          lastResult = await f.registry.seed(absentHandle, { packageUse: null })
          break
        }
        case 'accounting': {
          await f.device.groups
            .ports(key)
            .cursor.save({ topicID: 'authority-accounting', position: '01' })
          await flushReady()
          lastResult = await access.seal(body, { aad: new Uint8Array(), intent: 'ephemeral' })
          break
        }
        case 'seed':
          lastResult = await witness.readmitWelcome()
          break
        case 'switch':
          lastResult =
            switchArgs === undefined
              ? await switchWith('valid')
              : await f.registry.switchIncarnation(...switchArgs)
          break
        case 'adopt': {
          if (adoption === undefined) throw new Error('Missing prepared adoption')
          lastResult = await access.adopt(adoption.candidate, adoption.expected, adoption.write)
          break
        }
        case 'publication':
          lastResult = await createRegistryAppPublication(access).prepare(publication, null)
          break
        case 'publicationSnapshot':
          lastResult = await createRegistryAppPublication(access).snapshot('chat')
          break
        case 'maintenance':
          maintenanceGate?.release()
          await drainRegistryMaintenance(access)
          lastResult = {
            workerPrimitives: Object.values(counts).reduce((sum, count) => sum + count, 0),
          }
          await access.seal(body, {
            aad: encodeAppAAD({ topicID: 'authority-maintenance', intent: 'log' }),
            intent: 'log',
          })
          break
        case 'handoff':
          lastResult = await access.seal(body, {
            aad: encodeAppAAD({ topicID: 'authority-maintenance', intent: 'log' }),
            intent: 'log',
          })
          break
        case 'streamingOpen': {
          const input = durable.shift()
          const binding = appBatch(cryptoPort)
          if (input === undefined || binding === undefined)
            throw new Error('Missing streaming input')
          lastResult = await binding.scheduler.schedule({
            source: 'authority-streaming',
            kind: 'open',
            run: (budget) => binding.openReady([input], budget),
          })
          break
        }
        case 'recoverySign':
          lastResult = await mls.signRecoveryConfirmation({
            groupID: sourceGroupID,
            requestID: 'source-authority-confirmation',
            position: '0001',
            commitDigest: digestAppliedCommit(controlCommit),
          })
          break
        case 'recoveryExport':
          lastResult = await mls.exportRecoverySecret()
          break
        case 'inspectCapture': {
          if (heldRequest === undefined) throw new Error('Missing signed capture')
          lastResult = await mls.capturedRecovery?.inspectCapture({
            ...heldRequest,
            epochFloor: null,
          })
          break
        }
        case 'rosterAbsence': {
          if (heldRequest === undefined || absence === undefined)
            throw new Error('Missing roster absence')
          lastResult = await mls.capturedRecovery?.checkRosterAbsence?.(
            absence,
            heldRequest.requestID,
            heldRequest.requestKey,
          )
          if (lastResult == null) throw new Error('Valid roster absence refused')
          break
        }
        case 'openVerdict': {
          if (preparedRecovery === undefined) throw new Error('Missing confirmed verdict')
          const record = preparedRecovery.record
          if (record.verdict == null) throw new Error('Missing confirmed verdict bytes')
          lastResult = await mls.openRecoveryVerdict({
            requestKey: record.requestKey,
            requestID: record.requestID,
            sealed: record.verdict,
          })
          if (lastResult === null) throw new Error('Valid verdict refused')
          break
        }
        case 'buildCandidate': {
          if (heldRequest === undefined) throw new Error('Missing recovery reply')
          lastResult = await mls.capturedRecovery?.applyRecovery(
            heldRequest.sealed,
            heldRequest.requestID,
            heldRequest.requestKey,
          )
          if (lastResult == null || 'renewalRequired' in (lastResult as object))
            throw new Error('Valid candidate refused')
          break
        }
        case 'candidateMark':
          if (candidate === undefined) throw new Error('Missing candidate')
          candidate.markBindingUnusable()
          lastResult = candidate.epoch
          break
        case 'candidateJudge': {
          if (candidate === undefined || openedCandidateVerdict == null)
            throw new Error('Missing prepared candidate verdict')
          lastResult = await candidate.judgeVerdict(openedCandidateVerdict)
          break
        }
        case 'candidateKey': {
          if (candidate === undefined || preparedRecovery === undefined)
            throw new Error('Missing retained candidate')
          lastResult = await candidate.confirmationKey({
            position: preparedRecovery.record.position as string,
            commitDigest: digestAppliedCommit(candidate.commit),
          })
          break
        }
        case 'candidateSerialize': {
          if (candidate === undefined) throw new Error('Missing retained candidate')
          lastResult = candidate.serialize()
          break
        }
        case 'candidateAccept': {
          if (candidate === undefined || preparedRecovery === undefined)
            throw new Error('Missing retained candidate')
          await candidate.onAccepted(
            preparedRecovery.source,
            preparedRecovery.proof,
            createRecoverySwitchFactory(preparedRecovery.record),
          )
          break
        }
        case 'checkpointFact':
          lastResult = await checkpoint.checkpointFact(group.key, rosterFact.epoch)
          break
        case 'checkpointCoverage':
          lastResult = await checkpoint.checkpointCoverage(sourceGroupID)
          break
        case 'checkpointExport':
          lastResult = await checkpoint.exportCheckpoints(group.key)
          break
        case 'checkpointEvents':
          lastResult = await checkpoint.events(sourceGroupID)
          break
        case 'checkpointRefresh':
          lastResult = await checkpoint.forkNotices(sourceGroupID)
          break
        case 'accessThenSeal':
          access = await f.registry.access(key.groupID)
          await warm()
          await access.seal(body, { aad: new Uint8Array(), intent: 'ephemeral' })
          break
        case 'processCommit':
          await process(controlCommit)
          break
        case 'access':
          await f.registry.access(key.groupID)
          break
        case 'cachedRead':
          await access.read()
          break
        case 'cachedControl':
          await access.readControl()
          break
        case 'seal':
          await access.seal(body, { aad: new Uint8Array(), intent: 'ephemeral' })
          break
        case 'wrap':
          await cryptoPort.wrap({ bytes: body })
          break
        case 'receive': {
          const ciphertext = ephemeral.shift()
          if (ciphertext === undefined) throw new Error('Exhausted calibrated inputs')
          await access.receive([{ ciphertext, expectedAAD: new Uint8Array() }])
          break
        }
        case 'unwrap': {
          const ciphertext = ephemeral.shift()
          if (ciphertext === undefined) throw new Error('Exhausted calibrated inputs')
          await cryptoPort.unwrap({ bytes: ciphertext })
          break
        }
        case 'openBatch':
        case 'unwrapBatch': {
          const input = durable.shift()
          if (input === undefined) throw new Error('Exhausted calibrated durable inputs')
          const results =
            alias === 'openBatch'
              ? await access.openBatch([input])
              : await cryptoPort.unwrapBatch([input])
          for (const result of results) if (result.kind === 'opened') saved.push(result.record)
          break
        }
        case 'sealEntries':
          await cryptoPort.sealEntries(body)
          break
        case 'openEntries':
          await cryptoPort.openEntries(entries.sealed)
          break
        case 'exportSecret': {
          const value = await cryptoPort.exportSecret({ label: 'authority-export' })
          exported = value.secret
          break
        }
        case 'checkpointSign':
          await checkpoint.signInstalled(installedFact.id)
          break
        case 'checkpointCompare':
          await checkpoint.compare(key, publicCheckpoint)
          break
        case 'checkpointIntake':
          await checkpoint.importCheckpoint(key, publicCheckpoint)
          break
        case 'checkpointInspect':
          await checkpoint.readRecords()
          break
        case 'checkpointAck':
          await checkpoint.ackForkNotice(key.groupID, 'absent-notice', 1)
          break
        case 'readEpoch':
          await mls.readEpoch()
          break
        case 'roster':
          await mls.rosterEntries()
          break
        case 'ledger':
          await access.read()
          break
        case 'readCommitHeader':
          await mls.readCommitHeader(removalCommit)
          break
        case 'restoreCandidate': {
          if (preparedRecovery === undefined) throw new Error('Missing prepared captured recovery')
          const candidate = await mls.capturedRecovery?.restoreRecovery(
            preparedRecovery.record.candidate,
            preparedRecovery.record.requestKey,
          )
          if (candidate === undefined) throw new Error('Missing captured candidate')
          candidate.serialize()
          break
        }
        case 'recoveryRequest':
          await mls.createRecoveryRequest({ requestID: crypto.randomUUID() })
          break
        case 'recoveryConstruction':
          lastResult = await createRegistryGroupMLS({
            registry: f.registry,
            key,
            recovery: f.environment,
            identity: f.identity,
            entrySlot: createLedgerEntrySlot(),
            target: { targetID: 'authority-hub', topicID: 'authority-control' },
          })
          break
        case 'prepareRecovery':
          lastResult = await mls.prepareRecovery()
          break
        case 'recoverySource':
          await f.registry.recoverySource(key.groupID)
          break
        case 'fetch':
          await before('fetch')
          await mux.fetchTopic({ topicID: 'authority-wire' })
          break
        case 'publish':
          await before('publish')
          await mux.publish({ topicID: 'authority-wire', payload: body })
          break
        case 'start':
          await f.registry.start()
          break
        case 'drainOpened':
          await f.registry.drainOpened(key)
          break
        case 'complete':
          await completeSavedPlaintext()
          break
        case 'status':
          await f.device.groups.ports(group.key).outbox.events()
          break
        case 'ack': {
          const outbox = f.device.groups.ports(group.key).outbox
          for (const event of await outbox.events()) await outbox.ackEvent(event.id)
          break
        }
        default:
          throw new TypeError(`Unknown source authority alias: ${alias}`)
      }
    },
    async retain(kind) {
      const heldAccess = access
      const heldCrypto = cryptoPort
      const heldMux = mux
      const epochBytes = await heldCrypto.sealEntries(body)
      switch (kind) {
        case 'access':
          return {
            invoke: async () => {
              await heldAccess.read()
            },
          }
        case 'clone': {
          const clone = { ...heldAccess }
          return {
            invoke: async () => {
              await clone.read()
            },
          }
        }
        case 'prepared':
          return {
            invoke: async () => {
              await heldCrypto.openEntries(epochBytes.sealed)
            },
          }
        case 'wire':
          return {
            invoke: async () => {
              await heldMux.publish({ topicID: 'authority-wire', payload: body })
            },
          }
        case 'callback': {
          const callback = () => heldCrypto.exportSecret({ label: 'retained-callback' })
          return {
            invoke: async () => {
              await callback()
            },
          }
        }
        case 'exporter': {
          const exporter = heldCrypto.exportSecret.bind(heldCrypto)
          return {
            invoke: async () => {
              await exporter({ label: 'retained-exporter' })
            },
          }
        }
      }
    },
    remove,
    async failStop() {
      const conflictID = `${sourceGroupID}-conflict`
      const mutationID = crypto.randomUUID()
      const fault = f.armWorkFault(mutationID, 'pending')
      const lifetime = await f.device.groups.load(conflictID)
      const conflict = f.device.groups
        .transition({ groupID: conflictID, mutationID, expected: lifetime }, async (stores) => {
          await stores.incarnation(1).cursor.save('conflict', '01')
        })
        .catch((error: unknown) => error)
      await fault.rejected
      await registryFixtureForceOwnerMarker(
        f,
        { groupID: conflictID },
        { mutationID: 'external-writer', revision: 99 },
      )
      await fault.finish('rollback')
      failStopError = await conflict
    },
    switchIncarnation: () => switchWith('valid'),
    async readmitWelcome() {
      await prepareWelcome()
      const welcome = preparedWelcome
      if (welcome === undefined) throw new Error('Missing prepared Welcome')
      key = await f.registry.seed(welcome.handle, { replace: true, packageUse: welcome.packageUse })
      return key
    },
    damageState: () => f.corruptState(key),
    completeSavedPlaintext,
  }
  const metadataLocation = {
    ...key,
    namespace: 'meta',
    recordID: JSON.stringify(['state-version']),
  }
  const originalRawMetadata = (await f.inspectRows()).meta?.get(physicalRecordKey(metadataLocation))
  if (!(originalRawMetadata instanceof Uint8Array)) throw new Error('Missing metadata calibration')
  const originalMetadata = decodeStoredValue(
    await createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) }).open(
      originalRawMetadata,
      recordAAD(metadataLocation),
    ),
  ) as object
  const authority: ConformanceSourceAuthorityFixture<GroupHandle>['authority'] = {
    prepareAlias,
    aliasResult: () => lastResult,
    deviceRead: () => f.device.load(),
    failNext(boundary, error) {
      faults.set(boundary, error)
    },
    async restartStartup() {
      enabled = false
      f = await f.reopen()
      const pause = registryFixtureSourceDiagnostics(f).pauseBarrier()
      releases.add(pause.release)
      enabled = true
      counts = counter()
      return { entered: pause.started, release: pause.release }
    },
    prepareWelcome,
    probeDeviceRoot() {
      const result = deferred<unknown>()
      deviceRoot = () => {
        void f.device.load().then(result.resolve, result.resolve)
      }
      return result.promise
    },
    prepareSwitch,
    switchWith,
    cancel: async () => {
      await timerFixture?.local().registry.dispose()
      await renewalFixture?.registry.dispose()
      await f.registry.dispose()
    },
    holdTransportSettlement() {
      const pause = latch()
      transportSettlement = pause
      releases.add(pause.release)
      return pause
    },
    async enqueueUnpublished() {
      await f.device.groups.ports(key).outbox.put({
        seq: 4242,
        protocol: 'chat',
        prc: 'posted',
        data: body,
        status: 'accepted',
        lastAttempt: null,
      })
    },
    async abandoned() {
      return (await f.device.groups.ports(group.key).outbox.events()).some(
        (event) =>
          event.kind === 'failed' &&
          event.reason === 'incarnation-abandoned' &&
          event.entry.seq === 4242,
      )
    },
    async damageMetadata(damage) {
      if (damage === 'missing') await registryFixtureRemoveMetadata(f, key)
      else if (damage === 'unreadable')
        await f.mutateMetadata(key, () => 'invalid admission metadata')
      else await f.mutateMetadata(key, () => ({ ...originalMetadata, terminal: true }))
    },
    async declare() {
      enabled = false
      f = await f.reopen()
      enabled = true
      await f.registry.declareRestoredFromBackup()
    },
    groupID: () => sourceGroupID,
    restoreWork: async () => (await f.device.load()).restoreWork,
    transactions: () => registryFixtureSourceDiagnostics(f).transactionCount(),
    lease: () => registryLeaseSnapshot(access),
    progress: () => ({
      state: suspendedHandle === undefined ? null : encodeClientState(suspendedHandle.state),
      consumed: structuredClone(registryReceiveSlots.get(access)?.consumed),
    }),
    holdTerminalProof() {
      const pause = latch()
      releases.add(pause.release)
      const fault = f.armNextWorkFault('commit-then-reject')
      f.onPhase('proof', async () => {
        pause.arrive()
        await pause.wait
      })
      pendingFault = fault
      return pause
    },
    async terminalCommitted() {
      const location = { ...key, namespace: 'state', recordID: 'current' }
      const rows = await f.inspectRows()
      const raw = rows.state?.get(physicalRecordKey(location))
      if (!(raw instanceof Uint8Array)) return false
      const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
      const value = decodeStoredValue(
        await codec.open(raw, recordAAD(location)),
      ) as GroupStateRecord
      return !value.deleted && value.terminal
    },
    rollbackNext() {
      const fault = f.armNextWorkFault('pending')
      pendingFault = fault
      const pause = {
        entered: fault.rejected,
        release: () => {
          void fault.finish('rollback')
        },
      }
      releases.add(pause.release)
      return pause
    },
    async freshRecovery() {
      mls = await createRegistryGroupMLS({
        registry: f.registry,
        key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'authority-hub', topicID: 'authority-control' },
      })
    },
    async fresh() {
      access = await f.registry.access(key.groupID)
      cryptoPort = createGroupCrypto({ access })
      mux = await makeMux()
      await warm()
      mls = await createRegistryGroupMLS({
        registry: f.registry,
        key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'authority-hub', topicID: 'authority-control' },
      })
    },
    async readResults() {
      let callbackCalls = 0
      const capture = () => {
        callbackCalls++
        throw new Error('Private callback executed')
      }
      return {
        read: await Reflect.apply(access.read, access, [capture]),
        control: await Reflect.apply(access.readControl, access, [capture]),
        callbackCalls,
        diagnostic: registryLeaseSnapshot(access),
      }
    },
    exported() {
      if (exported === undefined) throw new Error('Export was not invoked')
      return exported
    },
    pending: async () => (await access.pending.list()).length,
    completionEffect: async () =>
      (await f.inspectRows())['host-side']?.has('source-authority-completed') ?? false,
    verifyPublic: async () => ({
      checkpoint: (await checkpoint.compare(key, publicCheckpoint)).kind === 'agreement',
    }),
  }
  await f.registry.seed(await f.makeHandle(0, `${sourceGroupID}-conflict`), { packageUse: null })
  enabled = true
  counts = counter()
  const result: ConformanceSourceAuthorityFixture<GroupHandle> = {
    ...f,
    witness,
    authority,
    get registry() {
      return f.registry
    },
    async reopen() {
      // Reconstruct the owning registry over the committed database, retaining the same probes.
      enabled = false
      for (const mux of muxes) await mux.dispose()
      await timerFixture?.close()
      await renewalFixture?.close()
      f = await f.reopen()
      enabled = true
      return {
        ...f,
        witness,
        authority,
        get registry() {
          return f.registry
        },
        reopen: result.reopen,
        close: result.close,
      }
    },
    async close() {
      if (closed) return
      closed = true
      for (const release of releases) release()
      pendingFault?.disarm()
      for (const owner of peerOwners) {
        owner.dispose()
        await owner.drained().catch(() => {})
      }
      for (const mux of muxes) await mux.dispose()
      await timerFixture?.close()
      await renewalFixture?.close()
      try {
        await f.close()
      } catch (error) {
        if (
          error !== failStopError &&
          !(
            error instanceof AggregateError &&
            error.errors.length > 0 &&
            error.errors.every((item: unknown) => item === failStopError)
          )
        )
          throw error
      } finally {
        for (const restore of restorations.reverse()) restore()
      }
    },
  }
  return result
}
