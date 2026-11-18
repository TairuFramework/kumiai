import { nobleCrypto } from '@kokuin/crypto'
import { randomIdentity } from '@kokuin/token'
import { encodeEnvelope, encodeFrame } from '@kumiai/hub-tunnel'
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
import type { LogHub, RecoveryContinuation } from '@kumiai/rpc'
import {
  APP_TOPIC_LABEL,
  appBatch,
  asLogPosition,
  type BuiltCommit,
  bindAppCompletionCoverage,
  type CapturedPendingRecovery,
  type CapturedRejoinRecord,
  type ControlValidation,
  createOpenedAppHandler,
  digestAppliedCommit,
  encodeAppAAD,
  encodeCommitFrame,
  encodeHandshakeFrame,
  frameID,
  HANDSHAKE_KIND,
  type Operation,
  type WelcomeObligation,
} from '@kumiai/rpc'
import type {
  ConformanceSourceAuthorityFixture,
  ConformanceSourceBoundary,
  ConformanceSourceCounts,
} from '@kumiai/rpc-conformance'
import { toB64 } from '@sozai/codec'
import { decode, mlsMessageDecoder } from 'ts-mls'
import { expect, vi } from 'vitest'

import { simpleHandleAccess } from '../../src/access.js'
import { createRegistryAppPublication } from '../../src/app-publication.js'
import { finaliseAppSettlements } from '../../src/app-settlement.js'
import { createAutoRotationScheduler } from '../../src/auto-rotation.js'
import { createCheckpointService } from '../../src/checkpoint.js'
import { createControlAdoptionPort } from '../../src/control-adoption.js'
import { createControlBuildPort } from '../../src/control-build.js'
import { createControlValidationPort } from '../../src/control-validation.js'
import { createGroupCrypto } from '../../src/crypto.js'
import { createDeviceCleanup } from '../../src/device-cleanup.js'
import { validateDevicePackages } from '../../src/device-packages.js'
import { createHandlerCompletion } from '../../src/handler-completion.js'
import { createManualRecoveryStore, type ManualRecoveryStore } from '../../src/manual-recovery.js'
import { createLedgerEntrySlot } from '../../src/mls.js'
import { MLSEncryptor } from '../../src/mls-encryptor.js'
import { decodeStoredValue, physicalRecordKey, recordAAD } from '../../src/persistence-codec.js'
import type {
  GroupStateRecord,
  ManualRecoveryRecord,
  PendingAppFrame,
} from '../../src/persistence-types.js'
import { deriveRecoverySecretFromTrust } from '../../src/recovery.js'
import { createRecoveryContinuationPort } from '../../src/registry/continuation.js'
import { registryReceiveSlots } from '../../src/registry/live-receive.js'
import { registryRecoveryCoordinator } from '../../src/registry/recovery-coordinator.js'
import { serveRetiredObligations } from '../../src/registry/retired.js'
import type { ManagedBuildInput } from '../../src/registry/source-control-commands.js'
import { registrySourceExecutor } from '../../src/registry/source-executor.js'
import { createRecoverySwitchFactory } from '../../src/registry/switch-write.js'
import { createRegistryGroupMLS } from '../../src/registry-group-mls.js'
import {
  createRegistryPeer,
  type RegistryPeer,
  type RegistryPeerOptions,
} from '../../src/registry-peer.js'
import { quarantineRestoredGroup } from '../../src/restore-quarantine.js'
import { buildRevokeProofOperation } from '../../src/revoke.js'
import { deferred } from '../../src/runtime.js'
import { createGroupSafety } from '../../src/safety.js'
import { retireToSuccessor } from '../../src/successor.js'
import {
  drainRegistryMaintenance,
  dropRegistryOwner,
  gateRegistryMaintenance,
  registryLeaseSnapshot,
} from '../../src/testing.js'
import { testAdmission } from './admission.js'
import { createDeterministicAtRestCodec } from './at-rest.js'
import { createCapturedFormerMember, createForkRecoveryRealFixture } from './captured-recovery.js'
import { provisionDevicePackage } from './device-packages.js'
import { orderedCoverage } from './handler-completion.js'
import { createAsyncLocalOwnershipContext } from './ownership-context.js'
import { buildRealRotation, loadLifecyclePipelineFixture, testHandleAccess } from './real-group.js'
import {
  createNotMemberFixture,
  createRegistryFixture,
  type RegistryFixture,
  registryFixtureCapturedRecovery,
  registryFixtureForceOwnerMarker,
  registryFixtureRemoveMetadata,
  registryFixtureSourceDiagnostics,
} from './registry.js'
import { createRegistryCryptoGroup } from './registry-crypto.js'
import { createRegistryLeaseFixture } from './registry-lease.js'
import { fixtureDeviceCleanup } from './registry-restoration.js'
import { registryHandle } from './registry-welcome.js'
import { MemoryControlHandle, memoryModel } from './sealed-memory-mls.js'
import { flushReady } from './source-executor.js'
import { writeSideRow } from './storage-persistence.js'
import { createVersionedGroupPeer as createGroupPeer } from './versioned-peer.js'

// Load ordinary rpc adapters without adding fixture-only exports to the package.
const { createHubMux } = (await import(
  new URL('../../../rpc/src/hub-mux.ts', import.meta.url).href
)) as {
  createHubMux(params: {
    hub: LogHub
    localDID: string
    sourceWire: Awaited<ReturnType<RegistryFixture['registry']['sourceWire']>>
  }): {
    publish(params: {
      topicID: string
      payload: Uint8Array
      publishID?: string
      retain?: 'log' | 'mailbox'
      expectedHead?: string | null
    }): Promise<{ sequenceID: string }>
    fetchTopic(params: { topicID: string }): Promise<Awaited<ReturnType<LogHub['fetchTopic']>>>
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

function requiredFixtureValue<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Missing source authority fixture value')
  return value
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
  let settlement: ReturnType<typeof latch> | undefined
  let postAwaitRoot: (() => Promise<void>) | undefined
  let reconstructAdapters = false
  const afterPrivateAwait = async () => {
    const probe = postAwaitRoot
    postAwaitRoot = undefined
    await probe?.()
  }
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
    await afterPrivateAwait()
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
        signature: {
          ...suite.signature,
          async sign(...input: Parameters<typeof suite.signature.sign>) {
            await enter('sign')
            return await suite.signature.sign(...input)
          },
        },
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
  const initialEpoch = access.epoch()
  let adapterEpoch = initialEpoch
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
        const pause = settlement
        settlement = undefined
        if (pause !== undefined) {
          pause.arrive()
          await pause.wait
          await afterPrivateAwait()
        }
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
  const tunnelPlain = encodeFrame({
    v: 1,
    sessionID: crypto.randomUUID(),
    seq: 0,
    kind: 'message',
    body: {
      header: {},
      payload: { typ: 'request', rid: crypto.randomUUID(), prc: 'authority/check' },
    },
  })
  const tunnelCipher = await group.sender.handle.encrypt({ plaintext: tunnelPlain })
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
  let controlCommit =
    options.mode === 'real-mls'
      ? await buildRealRotation(realResponder.group)
      : memoryModel(group.group.committer.handle).buildCommit([])
  let removalCommit = await group.prepareCommit(0)
  await mls.readCommitHeader(controlCommit)
  const body = new Uint8Array([1, 2, 3])
  let cryptoPort = createGroupCrypto({ access })
  const entries = await cryptoPort.sealEntries(body)
  const hostSource = group.group.members[0]?.handle
  if (hostSource === undefined) throw new Error('Missing independent source reference')
  const referenceSecrets = new Map<string, Uint8Array>()
  for (const label of ['authority-export', 'retained-exporter', 'retained-callback'])
    referenceSecrets.set(
      label,
      await hostSource.exportSecret({ label, context: new Uint8Array(), length: 32 }),
    )
  const nativeReference = await Mls.restoreGroup({
    state: requiredFixtureValue(Mls.decodeClientState(encodeClientState(hostSource.state))),
    credential: hostSource.credential,
    ledgerEntries: hostSource.ledgerTokens,
    options: f.environment.options,
  })
  const referenceConfirmationKey = await Mls.confirmationKey({
    group: nativeReference,
    position: '0001',
    commitDigest: digestAppliedCommit(controlCommit),
  })
  const referenceRecoverySecret = await deriveRecoverySecretFromTrust(
    (await f.registry.recoverySource(key.groupID)).trust,
    f.environment.options,
  )

  const hub = new FakeHub()
  let transportSettlement: ReturnType<typeof latch> | undefined
  const originalPublish = hub.publish.bind(hub)
  hub.publish = async (...args) => {
    counts.publish++
    const fault = faults.get('publish')
    if (fault !== undefined) {
      faults.delete('publish')
      throw fault
    }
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
    return await mls.processCommit({
      admission: testAdmission,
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
  const referenceRawSecret = await group.sender.handle.exportSecret({
    label: 'authority-raw',
    context: new Uint8Array(),
    length: 32,
  })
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
  let manualSafety: ReturnType<typeof createGroupSafety> | undefined
  let safetyTargetCalls = 0
  let manualCommitTopic = 'authority-manual-control'
  let peerOptions: RegistryPeerOptions | undefined
  let confirmedCallback: RegistryPeerOptions['onConfirmedRecovery'] | undefined
  async function startPeer(
    peerFixture = f,
    peerKey = group.key,
    buildInput: ManagedBuildInput = { kind: 'rotation' },
    deliverWelcome?: (obligation: WelcomeObligation) => Promise<void>,
  ) {
    const target = preparedRecovery?.record.target ?? {
      targetID: 'registry-recovery-hub',
      topicID: `commits/${key.groupID}`,
    }
    const owner = await createRegistryPeer({
      registry: peerFixture.registry,
      key: peerKey,
      recovery: peerFixture.environment,
      target,
      resolveTarget: async (id) => ({ id, commitTopicID: manualCommitTopic, hub }),
      continuation: createRecoveryContinuationPort({
        registry: peerFixture.registry,
        persistence: peerFixture.device.groups,
      }),
      createMLS: (current, _confirmed, options) =>
        createRegistryGroupMLS({
          registry: peerFixture.registry,
          key: current,
          recovery: peerFixture.environment,
          identity: peerFixture.identity,
          entrySlot: createLedgerEntrySlot(),
          target: options.target,
          manualRecovery: options.manualRecovery,
        }),
      createPeer: async (current, options) => {
        peerOptions = options
        const currentAccess = await peerFixture.registry.access(current.groupID)
        const ports = peerFixture.device.groups.ports(current)
        const build = createControlBuildPort({
          access: currentAccess,
          control: ports.control,
          resolveBuild: async () => buildInput,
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
          localDID: peerFixture.identity.id,
          protocols: {},
          handlers: {},
          prepareBuild: build.prepareBuild,
          validation: createControlValidationPort({
            access: currentAccess,
            identity: peerFixture.identity,
            options: peerFixture.environment.options,
          }),
          adopt: createControlAdoptionPort({ access: currentAccess, control: ports.control }).adopt,
          readEvidence: () => peerFixture.device.groups.readEvidence(current),
          deliverWelcome:
            deliverWelcome ??
            (async () => {
              throw new Error('Unexpected Welcome delivery in source witness')
            }),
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
  let controlAdoption: Parameters<ReturnType<typeof createControlAdoptionPort>['adopt']> | undefined
  let adoption: Awaited<ReturnType<RegistryFixture['acceptedOrdinary']>> | undefined
  const auxiliaries: Array<RegistryFixture> = []
  let inviteAccess: typeof access | undefined
  const controlIntent = {
    id: crypto.randomUUID(),
    kind: 'rotation' as const,
    revokes: false,
    body: new Uint8Array(),
    seq: 9,
    enqueuedAt: Date.now(),
    deadline: Date.now() + 60_000,
    stage: 'intent' as const,
  }
  const controlBuilder = createControlBuildPort({
    access,
    control: f.device.groups.ports(key).control,
    resolveBuild: async () => ({ kind: 'rotation' }),
    now: Date.now,
    newID: () => crypto.randomUUID(),
  })
  const frameControl: Parameters<typeof controlBuilder.prepareBuild>[1] = async (
    built,
    entries,
  ) => ({
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit: built.commit, sealedEntries: entries.sealed }),
    }),
    publishID: crypto.randomUUID(),
    expectedHead: null,
  })
  let validationBuilt: BuiltCommit | undefined
  let validationFacade: ControlValidation | undefined
  let tunnel: MLSEncryptor | undefined
  let tunnelInput: Uint8Array | undefined
  let completionContinuation: RecoveryContinuation | undefined
  let safetyAckID: string | undefined
  let legacyReply: Uint8Array | undefined
  let legacyCandidate: Uint8Array | undefined
  let ledgerReply: Uint8Array | undefined
  let publicInfo: Parameters<typeof Mls.verifyRecoveryPublicGroupInfo>[0] | undefined
  const confirmation = {
    groupID: sourceGroupID,
    requestID: crypto.randomUUID(),
    position: '0001',
    commitDigest: digestAppliedCommit(controlCommit),
  }
  let verdictInput: Parameters<typeof mls.sealRecoveryVerdict>[0] | undefined
  let recoveryValidationCommit: Uint8Array | undefined
  let signedConfirmation: Uint8Array | undefined
  const inviteRecipient = randomIdentity()
  let notMember: Awaited<ReturnType<typeof createNotMemberFixture>> | undefined
  let notMemberProof:
    | Awaited<ReturnType<Awaited<ReturnType<typeof createNotMemberFixture>>['proof']>>
    | undefined
  let rotationLease: Awaited<ReturnType<typeof createRegistryLeaseFixture>> | undefined
  let rotationScheduler: ReturnType<typeof createAutoRotationScheduler> | undefined
  const rotationRequests: Array<unknown> = []
  let retiredFixture: RegistryFixture | undefined
  let retiredKey: typeof key | undefined
  let revokeOperation: Operation | undefined
  let revokeAuthor: string | undefined
  let revokeMLS: typeof mls | undefined
  let revokeInput: Mls.RevokeProofInput | undefined
  let forkFixture: Awaited<ReturnType<typeof createForkRecoveryRealFixture>> | undefined
  let forkCapture:
    | Awaited<ReturnType<Awaited<ReturnType<typeof createForkRecoveryRealFixture>>['reply']>>
    | undefined
  let forkAuthority:
    | Awaited<
        ReturnType<NonNullable<NonNullable<typeof mls.capturedRecovery>['authoriseForkRecovery']>>
      >
    | undefined
  let branchRecord: CapturedRejoinRecord | undefined
  let forkBuilt:
    | Awaited<ReturnType<Awaited<ReturnType<typeof createForkRecoveryRealFixture>>['build']>>
    | undefined
  let cleanup: ReturnType<typeof createDeviceCleanup> | undefined
  const cleanupStop = new AbortController()
  let cleanupCalls = 0
  let successorKey: typeof key | undefined
  let timerFixture: Awaited<ReturnType<typeof createForkRecoveryRealFixture>> | undefined
  let timerService: ReturnType<typeof createCheckpointService> | undefined
  let emittedNotices = 0
  let timerFrame: Uint8Array | undefined
  let renewalFixture: RegistryFixture | undefined
  let renewalInvoke: (() => Promise<unknown>) | undefined
  let renewalMark: (() => void) | undefined
  let absentHandle: Parameters<RegistryFixture['registry']['seed']>[0] | undefined
  let openedCandidateVerdict: Awaited<ReturnType<typeof mls.openRecoveryVerdict>> | undefined
  let candidate: CapturedPendingRecovery | undefined
  let expectedCandidateBytes: Uint8Array | undefined
  let heldRequest:
    | { requestID: string; request: Uint8Array; requestKey: Uint8Array; sealed: Uint8Array }
    | undefined
  const releaseReferences: Array<Uint8Array> = []
  let checkpointAckTarget: { id: string; revision: number } | undefined
  let outboxAckIDs: Array<string> = []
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
    if (alias === 'ack') {
      await prepareAlias('finalise')
      await witness.invoke('finalise')
      outboxAckIDs = (await f.device.groups.ports(key).outbox.events()).map((event) => event.id)
      if (outboxAckIDs.length === 0) throw new Error('Missing genuine published outbox event')
    }
    if (alias === 'checkpointAck') {
      if (realResponder === undefined) throw new Error('Missing real fork source')
      let admin: GroupHandle
      if (options.mode === 'real-mls') {
        const rotated = await commitKeyRotation(realResponder.group)
        admin = rotated.newGroup
        controlCommit = rotated.commitMessage
      } else {
        admin = await registryHandle({
          mode: options.mode,
          handle: realResponder.group,
          options: f.environment.options,
        })
        controlCommit = memoryModel(admin).buildCommit([])
        await memoryModel(admin).adopt(controlCommit)
      }
      await process(controlCommit)
      if (options.mode === 'double')
        removalCommit = memoryModel(admin).buildCommit([], { removes: [f.identity.id] })
      else {
        const leafIndex = admin.findMemberLeafIndex(f.identity.id)
        if (leafIndex === undefined) throw new Error('Missing actual terminal removal target')
        removalCommit = (await removeMember({ group: admin, leafIndex })).commitMessage
      }
      const branch = (await commitKeyRotation(realResponder.group)).newGroup
      const remote = await createRegistryFixture({
        mode: options.mode,
        setup: 'empty',
        groupID: sourceGroupID,
        identity: realResponder.identity,
        options: { cryptoProvider: provider },
        ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        backgroundMaintenance: 'gated',
      })
      auxiliaries.push(remote)
      const remoteKey = await remote.registry.seed(
        await registryHandle({
          mode: options.mode,
          handle: branch,
          options: remote.environment.options,
        }),
        { packageUse: await remote.packageUse() },
      )
      const service = createCheckpointService({
        registry: remote.registry,
        key: remoteKey,
        identity: remote.identity,
      })
      const fact = (await service.readRecords()).find(
        (row) => row.kind === 'fact' && row.epoch === Number(branch.epoch),
      )
      if (fact === undefined) throw new Error('Missing installed genuine branch fact')
      await service.signInstalled(fact.id)
      const frame = (await service.exportCheckpoints(remoteKey, [Number(branch.epoch)]))[0]
      if (frame === undefined) throw new Error('Missing genuine branch checkpoint')
      await checkpoint.importCheckpoint(key, frame)
      const notice = (await checkpoint.forkNotices(key.groupID))[0]
      if (notice === undefined) throw new Error('Genuine conflicting branch produced no notice')
      checkpointAckTarget = { id: notice.id, revision: notice.revision }
    }
    if (alias === 'releaseRecoveryRequest') {
      for (let index = 0; index < 2; index++) {
        const request = await mls.createRecoveryRequest({
          requestID: crypto.randomUUID(),
          comparisonEpoch: access.epoch(),
        })
        releaseReferences.push(request.requestKey)
      }
    }
    if (
      ['prepareBuild', 'validationHeader', 'validationVerifyOwn', 'validationFrame'].includes(alias)
    ) {
      await f.device.groups
        .ports(key)
        .control.apply({ putOperations: [controlIntent] }, crypto.randomUUID())
      if (alias !== 'prepareBuild') {
        const result = await controlBuilder.prepareBuild(controlIntent, frameControl)
        if (result.kind !== 'saved') throw new Error('Genuine ordinary build not saved')
        const built = (await f.device.groups.ports(key).control.load()).commitOnce
        if (built == null) throw new Error('Missing actual saved build')
        validationBuilt = built
        const restored = await createControlValidationPort({
          access,
          identity: f.identity,
          options: f.environment.options,
        }).restoreValidation(built)
        if (restored === null) throw new Error('Valid ordinary validation refused')
        validationFacade = restored
      }
    }
    if (alias === 'retiredWelcome') {
      const id = `${sourceGroupID}-retired`
      const aux = await createRegistryFixture({
        mode: options.mode,
        setup: 'empty',
        groupID: id,
        identity: f.identity,
        options: { cryptoProvider: provider },
        ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        backgroundMaintenance: 'gated',
      })
      auxiliaries.push(aux)
      retiredFixture = aux
      retiredKey = await aux.registry.seed(await aux.makeHandle(0, id), { packageUse: null })
      const admin = await aux.registry.access(id)
      const recipient = randomIdentity()
      const bundle = await createKeyPackageBundle({ identity: recipient, cryptoProvider: provider })
      const invitation = await admin.createInvite({
        recipientDID: recipient.id,
        permission: 'member',
      })
      const backendFailure = new Error('retained Welcome backend failure')
      const owner = await startPeer(
        aux,
        retiredKey,
        { kind: 'invite', invite: invitation.invite, keyPackage: bundle.publicPackage },
        async (obligation) => {
          faults.set('publish', backendFailure)
          await hub.publish({
            senderDID: aux.identity.id,
            topicID: 'authority-welcome',
            payload: obligation.welcome,
          })
        },
      )
      const peer = owner.peer()
      if (peer === null) throw new Error('Missing real invitation peer')
      await peer.enqueue({
        id: crypto.randomUUID(),
        kind: 'invite',
        revokes: false,
        body: new Uint8Array(),
      })
      for (let turn = 0; turn < 1000; turn++) {
        if ((await aux.device.groups.ports(retiredKey).control.load()).welcomes.length > 0) break
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      if ((await aux.device.groups.ports(retiredKey).control.load()).welcomes.length === 0)
        throw new Error('Real peer did not persist its accepted Welcome')
      owner.dispose()
      await owner.drained()
      const successor = await aux.registry.seed(await aux.makeHandle(0, `${id}-successor`), {
        packageUse: null,
      })
      await retireToSuccessor({
        registry: aux.registry,
        persistence: aux.device.groups,
        source: retiredKey,
        successor,
      })
    }
    if (alias === 'quarantine') {
      await f.device.groups.ports(key).outbox.put(publication)
      await authority.declare()
    }
    if (alias === 'drainOpened') await witness.invoke('openBatch')
    if (alias === 'finalise') {
      const ports = f.device.groups.ports(key)
      await ports.anchor.save({
        anchor: {
          epoch: access.epoch(),
          secret: (await cryptoPort.exportSecret({ label: APP_TOPIC_LABEL })).secret,
        },
      })
      const attemptID = crypto.randomUUID()
      const snapshot = await createRegistryAppPublication(access).snapshot('chat')
      if (snapshot === null) throw new Error('Missing genuine publication snapshot')
      const entry = {
        ...publication,
        lastAttempt: {
          incarnation: key.incarnation,
          epoch: access.epoch(),
          floor: null,
          attempts: 1,
          publishID: attemptID,
          segment: snapshot.segment,
          topicID: snapshot.topicID,
        },
      }
      await ports.outbox.put(entry)
      const prepared = await createRegistryAppPublication(access).prepare(entry, null)
      const attempt = prepared.entry.lastAttempt
      if (attempt === null) throw new Error('Missing actual prepared attempt')
      const accepted = await mux.publish({
        topicID: prepared.snapshot.topicID,
        payload: prepared.payload,
        publishID: attempt.publishID,
      })
      const recorded = await ports.outbox.recordSettlement(
        entry.seq,
        {
          sequenceID: accepted.sequenceID,
          attemptID: attempt.publishID,
          topicID: attempt.topicID,
          outcome: 'published',
        },
        {
          identity: prepared.snapshot.identity,
          stateVersion: prepared.snapshot.stateVersion,
          attemptID: attempt.publishID,
        },
      )
      if (!recorded.recorded) throw new Error(`Real publication not recorded: ${recorded.reason}`)
    }
    if (['notMemberHandler', 'sealRosterAbsence'].includes(alias)) {
      notMember = await createNotMemberFixture({
        mode: options.mode,
        options: { cryptoProvider: provider },
        ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        backgroundMaintenance: 'gated',
      })
      notMemberProof = await notMember.proof()
    }
    if (['rotation', 'lazyRotation'].includes(alias)) {
      rotationLease = await createRegistryLeaseFixture(
        options.mode,
        'seed',
        500,
        options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        { cryptoProvider: provider },
      )
      if (alias === 'rotation')
        rotationScheduler = createAutoRotationScheduler({ access: rotationLease.access() })
    }
    if (['revoke', 'revokeInvalid'].includes(alias)) {
      const lifecycle = await loadLifecyclePipelineFixture()
      const proof = await lifecycle.managementFixture('root')
      revokeAuthor = proof.alice.id
      const native = (
        await Mls.createGroup({
          identity: proof.alice,
          groupID: `${sourceGroupID}-revoke`,
          controllerLog: proof.log,
          controller: proof.creatorBinding,
          cryptoProvider: provider,
        })
      ).group
      const aux = await createRegistryFixture({
        mode: options.mode,
        setup: 'empty',
        groupID: native.groupID,
        identity: proof.alice,
        options: { cryptoProvider: provider },
        ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        backgroundMaintenance: 'gated',
      })
      auxiliaries.push(aux)
      const installed = await aux.registry.seed(
        await registryHandle({
          mode: options.mode,
          handle: native,
          options: aux.environment.options,
        }),
        { packageUse: null },
      )
      revokeMLS = await createRegistryGroupMLS({
        registry: aux.registry,
        key: installed,
        identity: proof.alice,
        recovery: aux.environment,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'authority-revoke', topicID: 'revoke-control' },
      })
      revokeInput = { log: await proof.nextLog('deny'), deny: [proof.deniedDID] }
      if (alias === 'revokeInvalid') {
        const first = revokeInput.log.chain[0]
        if (first === undefined) throw new Error('Missing signed log prefix')
        revokeInput = {
          ...revokeInput,
          log: {
            ...revokeInput.log,
            chain: [
              {
                ...first,
                sigs: first.sigs.map((signature, index) =>
                  index === 0 ? `${signature}x` : signature,
                ),
              },
              ...revokeInput.log.chain.slice(1),
            ],
          },
        }
      }
      revokeOperation = {
        ...controlIntent,
        kind: 'ledger',
        revokes: true,
        body: new TextEncoder().encode(
          JSON.stringify({ type: 'revoke-proof', input: revokeInput }),
        ),
      }
      await aux.device.groups
        .ports(installed)
        .control.apply({ putOperations: [revokeOperation] }, crypto.randomUUID())
    }
    if (['forkAuthorise', 'forkCheck', 'forkSettle', 'branchAbandonment'].includes(alias)) {
      forkFixture = await createForkRecoveryRealFixture(false, {
        mode: options.mode,
        options: { cryptoProvider: provider },
        ownership: options.ownershipContext ? 'supplied' : 'absent',
        backgroundMaintenance: 'gated',
      })
      forkCapture = await forkFixture.reply()
      if (alias !== 'forkAuthorise') {
        forkAuthority = await forkFixture
          .requester()
          .capturedRecovery?.authoriseForkRecovery?.(forkCapture, forkFixture.noticeID)
        if (forkAuthority == null) throw new Error('Genuine fork authority refused')
        if (['forkSettle', 'branchAbandonment'].includes(alias)) {
          forkBuilt = await forkFixture.build(forkAuthority, forkCapture)
          if (forkBuilt === null) throw new Error('Genuine fork candidate refused')
        }
      }
    }
    if (alias === 'branchAbandonment') {
      if (forkFixture === undefined || forkBuilt == null)
        throw new Error('Missing genuine fork candidate')
      const local = forkFixture.local()
      const remote = forkFixture.remote()
      const bound = createHubMux({
        hub,
        localDID: local.identity.id,
        sourceWire: await local.registry.sourceWire(forkFixture.key),
      })
      muxes.push(bound)
      const record = forkBuilt.record
      const accepted = await bound.publish({
        topicID: record.target.topicID,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({
            commit: forkBuilt.pending.commit,
            sealedEntries: new Uint8Array(),
          }),
        }),
      })
      const responder = await createRegistryGroupMLS({
        registry: remote.registry,
        key: forkFixture.key,
        identity: remote.identity,
        recovery: remote.environment,
        entrySlot: createLedgerEntrySlot(),
        target: forkFixture.target,
      })
      const applied = await responder.processCommit({
        commit: forkBuilt.pending.commit,
        context: { senderDID: local.identity.id },
      })
      if (!applied.advanced) throw new Error('Real responder did not apply fork commit')
      const position = asLogPosition(accepted.sequenceID)
      const secret = await forkBuilt.pending.confirmationKey({
        position,
        commitDigest: record.digest,
      })
      const verdict = await responder.sealRecoveryVerdict({
        request: record.request,
        verdict: {
          groupID: record.source.key.groupID,
          requestID: record.requestID,
          position,
          commitDigest: record.digest,
          verdict: 'confirmed',
          epoch: forkBuilt.pending.epoch,
          tag: Mls.confirmationTag({ key: secret, requestID: record.requestID }),
        },
      })
      branchRecord = {
        ...record,
        stage: 'confirmed',
        position,
        verdict,
        candidate: forkBuilt.pending.serialize(),
        candidateIdentity: forkBuilt.pending.candidateIdentity,
        switchMutationID: crypto.randomUUID(),
      }
      await local.installRows({ key: forkFixture.key, control: { putRejoin: branchRecord } })
    }
    if (alias === 'cleanup') {
      // Isolate the direct-worker probe from lifecycle cleanup's shared unsupported parking.
      await fixtureDeviceCleanup(f.device).stop()
      const packageUse = await provisionDevicePackage({
        device: f.device,
        identity: f.identity,
        options: f.environment.options,
        sourceID: 'source',
        kind: 'ordinary',
      })
      await f.registry.seed(await f.makeHandle(1, `${sourceGroupID}-device-cleanup`), {
        packageUse,
      })
      cleanup = createDeviceCleanup({
        persistence: f.device,
        packages: validateDevicePackages(f.device, {
          ...f.packages,
          cleanup: async (row) => {
            cleanupCalls++
            await enter('publish')
            return await f.packages.cleanup(row)
          },
        }),
        signal: cleanupStop.signal,
        assertDeviceNetwork: () => {},
      })
    }
    if (alias === 'successor')
      successorKey = await f.registry.seed(await f.makeHandle(0, `${sourceGroupID}-successor`), {
        packageUse: null,
      })
    if (alias === 'safetyAck') {
      await process(controlCommit)
      const safety = createGroupSafety({
        registry: f.registry,
        persistence: f.device.groups,
        mls,
        resolveTarget: async (id) => ({ id, commitTopicID: 'authority-safety', hub }),
      })
      const identity = await safety.epochAuthenticator(key)
      if (identity === null) throw new Error('Missing actual safety identity')
      await safety.reportFork(key, {
        kind: 'epoch-authenticator',
        epoch: identity.epoch,
        local: identity.authenticator,
        remote: recoveryResponder.group.state.keySchedule.epochAuthenticator,
      })
      safetyAckID = (await safety.events(key))[0]?.id
      if (safetyAckID === undefined) throw new Error('Missing genuine fork safety event')
    }
    if (alias === 'safetyRecover') {
      manualCommitTopic = 'authority-safety'
      await startPeer()
      manualSafety = createGroupSafety({
        registry: f.registry,
        persistence: f.device.groups,
        mls,
        resolveTarget: async (id) => {
          lastResult = { targetResolutions: ++safetyTargetCalls }
          return { id, commitTopicID: 'authority-safety', hub }
        },
      })
    }
    if (alias === 'createInvite') {
      if (realResponder === undefined) throw new Error('Missing real admin')
      const aux = await createRegistryFixture({
        mode: options.mode,
        setup: 'empty',
        groupID: sourceGroupID,
        identity: realResponder.identity,
        options: { cryptoProvider: provider },
        ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        backgroundMaintenance: 'gated',
      })
      auxiliaries.push(aux)
      await aux.registry.seed(
        await registryHandle({
          mode: options.mode,
          handle: realResponder.group,
          options: aux.environment.options,
        }),
        { packageUse: await aux.packageUse() },
      )
      inviteAccess = await aux.registry.access(sourceGroupID)
    }
    if (
      [
        'sealGroupInfo',
        'sealVerdict',
        'sealLedger',
        'openLedger',
        'verifyRequest',
        'rawRecoveryHelpers',
      ].includes(alias)
    )
      await prepareHeldRequest()
    if (alias === 'sealVerdict') {
      if (heldRequest === undefined) throw new Error('Missing real request')
      const confirmationKey = await mls.confirmationKey({
        position: '0001',
        commitDigest: digestAppliedCommit(controlCommit),
      })
      verdictInput = {
        request: heldRequest.request,
        verdict: {
          groupID: sourceGroupID,
          requestID: heldRequest.requestID,
          position: '0001',
          commitDigest: digestAppliedCommit(controlCommit),
          verdict: 'confirmed',
          epoch: access.epoch(),
          tag: Mls.confirmationTag({ key: confirmationKey.key, requestID: heldRequest.requestID }),
        },
      }
    }
    if (['validateRecoveryCommit', 'validateRecoveryCommitDamaged'].includes(alias)) {
      if (realResponder === undefined) throw new Error('Missing genuine remote member')
      const remote = await createRegistryFixture({
        mode: options.mode,
        setup: 'empty',
        groupID: sourceGroupID,
        identity: realResponder.identity,
        options: { cryptoProvider: provider },
        ownershipContext: options.ownershipContext ? createAsyncLocalOwnershipContext() : undefined,
        backgroundMaintenance: 'gated',
      })
      auxiliaries.push(remote)
      const remoteKey = await remote.registry.seed(
        await registryHandle({
          mode: options.mode,
          handle: realResponder.group,
          options: remote.environment.options,
        }),
        { packageUse: await remote.packageUse() },
      )
      const remoteMLS = await createRegistryGroupMLS({
        registry: remote.registry,
        key: remoteKey,
        recovery: remote.environment,
        identity: remote.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'authority-hub', topicID: 'authority-control' },
      })
      const requestID = crypto.randomUUID()
      const request = await remoteMLS.createRecoveryRequest({ requestID })
      const sealed = await mls.sealGroupInfo(request.request, null)
      const candidate = await remoteMLS.capturedRecovery?.applyRecovery(
        sealed,
        requestID,
        request.requestKey,
      )
      if (candidate == null || 'renewalRequired' in candidate)
        throw new Error('Genuine remote external commit refused')
      recoveryValidationCommit = new Uint8Array(candidate.commit)
      if (alias === 'validateRecoveryCommitDamaged') {
        const index = recoveryValidationCommit.length - 1
        const byte = recoveryValidationCommit[index]
        if (byte === undefined) throw new Error('Genuine external commit has no tag byte')
        recoveryValidationCommit[index] = byte ^ 1
      }
    }
    if (['legacyBuild', 'legacyRestore', 'sealLegacyGroupInfo'].includes(alias)) {
      await prepareHeldRequest()
      if (heldRequest === undefined) throw new Error('Missing genuine legacy request')
      legacyReply = await Mls.sealGroupInfo({
        group: recoveryResponder.group,
        identity: recoveryResponder.identity,
        request: new TextDecoder().decode(heldRequest.request),
      })
      if (alias === 'legacyRestore') {
        const built = await mls.applyRecovery({
          sealed: legacyReply,
          requestID: heldRequest.requestID,
          requestKey: heldRequest.requestKey,
        })
        if (built == null || 'renewalRequired' in built)
          throw new Error('Real legacy build refused')
        legacyCandidate = built.serialize()
      }
    }
    if (alias === 'openLedger') {
      if (heldRequest === undefined) throw new Error('Missing ledger request')
      ledgerReply = await mls.sealLedger(heldRequest.request)
    }
    if (alias === 'verifyConfirmation')
      signedConfirmation = await mls.signRecoveryConfirmation(confirmation)
    if (alias === 'verifyGroupInfo') {
      const encoded = (await Mls.exportGroupInfo({ group: recoveryResponder.group })).groupInfo
      const decoded = decode(mlsMessageDecoder, encoded)
      if (decoded == null || decoded.wireformat !== 4) throw new Error('Missing genuine GroupInfo')
      publicInfo = decoded as Parameters<typeof Mls.verifyRecoveryPublicGroupInfo>[0]
    }
    if (['tunnelEncrypt', 'tunnelDecrypt', 'tunnelPublish'].includes(alias)) {
      tunnel = new MLSEncryptor({
        access,
        sourceWire: await f.registry.sourceWire(key),
        peerDID: group.sender.identity.id,
        role: alias === 'tunnelDecrypt' ? 'listener' : 'dialer',
      })
      tunnelInput =
        alias === 'tunnelDecrypt'
          ? tunnelCipher
          : alias === 'tunnelPublish'
            ? await tunnel.encrypt(tunnelPlain)
            : tunnelPlain
    }
    if (alias === 'controlAdopt') {
      mux.retainTopic('authority-control-adoption')
      const control = f.device.groups.ports(key).control
      await control.apply({ putOperations: [controlIntent] }, crypto.randomUUID())
      const built = await controlBuilder.prepareBuild(controlIntent, frameControl)
      if (built.kind !== 'saved') throw new Error('Real control build not saved')
      const slot = (await control.load()).commitOnce
      if (slot === null) throw new Error('Missing real saved control slot')
      const validation = await createControlValidationPort({
        access,
        identity: f.identity,
        options: f.environment.options,
      }).restoreValidation(slot)
      if (validation === null || !(await validation.verifyOwn(slot)))
        throw new Error('Real own commit failed private validation')
      const accepted = await mux.publish({
        topicID: 'authority-control-adoption',
        payload: slot.payload,
        publishID: slot.publishID,
        retain: 'log',
        expectedHead: null,
      })
      const delivered = await mux.fetchTopic({ topicID: 'authority-control-adoption' })
      const message = delivered.messages.find(
        (message) => message.sequenceID === accepted.sequenceID,
      )
      if (message === undefined) throw new Error('Actual accepted control frame was not delivered')
      const checked = await validation.validateFrame(
        {
          position: asLogPosition(message.sequenceID),
          payload: message.payload,
          senderDID: message.senderDID,
        },
        slot,
      )
      if (checked.kind !== 'valid' || !checked.own)
        throw new Error('Actual delivered own occurrence did not authenticate')
      const position = asLogPosition(accepted.sequenceID)
      await control.apply({ commitOnce: { ...slot, acceptedAs: position } }, crypto.randomUUID())
      const source = (await access.read()).source
      const expected = {
        ...source,
        occurrence: {
          source,
          coverage: 'complete' as const,
          position,
          payloadDigest: slot.payloadDigest,
        },
      }
      controlAdoption = [
        slot.journal,
        expected,
        {
          mutationID: crypto.randomUUID(),
          expected: { ...expected, journal: slot.journal },
          anchorLanded: slot.digest,
          changes: {
            commitOnce: null,
            putApplied: [
              {
                epoch: slot.epoch,
                digest: slot.digest,
                payloadDigest: slot.payloadDigest,
                sequenceID: position,
                opID: slot.opID,
                removed: false,
              },
            ],
            putOutcomes: [
              {
                id: crypto.randomUUID(),
                opID: slot.opID,
                at: Date.now(),
                kind: 'landed',
                position,
              },
            ],
            cursor: { position, epoch: slot.epoch + 1 },
          },
        },
      ]
    }
    if (['readRecoveryRecord'].includes(alias)) await prepareSwitch()
    if (['loadRecoveryContinuation', 'finishRecoveryContinuation'].includes(alias))
      await switchWith('valid')
    if (alias === 'finishRecoveryContinuation') {
      const saved = await createRecoveryContinuationPort({
        registry: f.registry,
        persistence: f.device.groups,
      }).loadRecoveryContinuation(key)
      if (saved === null) throw new Error('Missing real installed continuation')
      completionContinuation = saved
    }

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
    if (alias === 'bindingRenewal' || alias === 'candidateMark') {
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
      renewalMark = () => pending.markBindingUnusable()
      if (alias === 'bindingRenewal') renewalMark()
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
    if (alias === 'candidateJudge' || alias === 'candidateKey') {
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
    if (alias === 'candidateSerialize' && candidate !== undefined)
      expectedCandidateBytes = candidate.serialize()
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
      const originKey = { ...key }
      const originEpoch = adapterEpoch
      let expected: Record<string, unknown> | undefined
      let verify: ((value: unknown) => Promise<unknown>) | undefined
      switch (alias) {
        case 'retiredWelcome': {
          if (retiredFixture === undefined || retiredKey === undefined)
            throw new Error('Missing genuinely retired Welcome')
          const retired = retiredFixture
          lastResult = await serveRetiredObligations({
            persistence: retired.device.groups,
            key: retiredKey,
            deliverWelcome: async (obligation) => {
              await retired.device.load()
              await hub.publish({
                senderDID: retired.identity.id,
                topicID: 'authority-retired-welcome',
                payload: obligation.welcome,
              })
            },
          })
          break
        }
        case 'notMemberHandler':
          if (notMember === undefined || notMemberProof === undefined)
            throw new Error('Missing genuine absence')
          lastResult = await notMember.diagnose(notMemberProof)
          break
        case 'sealRosterAbsence':
          if (notMember === undefined || notMemberProof === undefined)
            throw new Error('Missing genuine absence request')
          lastResult = await notMember.remoteMLS.capturedRecovery?.sealRosterAbsence?.(
            notMemberProof.request,
            null,
          )
          break
        case 'lazyRotation': {
          if (rotationLease === undefined)
            throw new Error('Missing real rotation-required registry')
          const fixture = rotationLease.fixture()
          await startPeer(fixture, rotationLease.key)
          let identity = await fixture.registry.recoverySource(rotationLease.key.groupID)
          for (let turn = 0; turn < 1000 && (identity.identity?.epoch ?? 0) === 0; turn++) {
            await new Promise((resolve) => setTimeout(resolve, 2))
            identity = await fixture.registry.recoverySource(rotationLease.key.groupID)
          }
          if ((identity.identity?.epoch ?? 0) === 0)
            throw new Error('Lazy peer did not apply a real rotation')
          lastResult = identity.identity
          break
        }
        case 'rotation': {
          if (rotationScheduler === undefined)
            throw new Error('Missing genuine rotation-required source')
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
          try {
            rotationScheduler.bind({
              enqueue: async (request) => {
                rotationRequests.push(request)
              },
            })
            await vi.advanceTimersByTimeAsync(0)
            lastResult = [...rotationRequests]
          } finally {
            vi.useRealTimers()
          }
          break
        }
        case 'revoke':
          if (revokeMLS === undefined || revokeOperation === undefined)
            throw new Error('Missing signed revocation log')
          lastResult = await buildRevokeProofOperation({ mls: revokeMLS, op: revokeOperation })
          break
        case 'forkAuthorise':
          if (forkFixture === undefined || forkCapture === undefined)
            throw new Error('Missing genuine fork capture')
          lastResult = await forkFixture
            .requester()
            .capturedRecovery?.authoriseForkRecovery?.(forkCapture, forkFixture.noticeID)
          break
        case 'forkCheck':
          if (forkFixture === undefined || forkCapture === undefined || forkAuthority == null)
            throw new Error('Missing genuine authority')
          lastResult = await registryRecoveryCoordinator(
            forkFixture.local().registry,
          ).checkForkRecoveryCapture(
            {
              attempt: {
                id: forkAuthority.attemptID,
                source: forkFixture.key,
                forkRecovery: forkAuthority,
              },
              reply: forkCapture,
            },
            forkFixture.local().environment,
          )
          break
        case 'forkSettle':
          if (forkFixture === undefined || forkCapture === undefined || forkBuilt == null)
            throw new Error('Missing genuine fork record')
          lastResult = await registryRecoveryCoordinator(
            forkFixture.local().registry,
          ).settleForkRecoveryCapture(
            { record: forkBuilt.record, reply: forkCapture },
            forkFixture.local().environment,
          )
          break
        case 'branchAbandonment':
          if (forkFixture === undefined || branchRecord === undefined)
            throw new Error('Missing actually confirmed fork record')
          lastResult = await registryRecoveryCoordinator(
            forkFixture.local().registry,
          ).prepareBranchAbandonment({
            source: forkFixture.key,
            destination: { ...forkFixture.key, incarnation: forkFixture.key.incarnation + 1 },
            mutationID: branchRecord.switchMutationID as string,
          })
          break
        case 'provisionPackage':
          lastResult = await provisionDevicePackage({
            device: f.device,
            identity: f.identity,
            options: f.environment.options,
            sourceID: 'source',
            kind: 'ordinary',
          })
          break
        case 'cleanup': {
          if (cleanup === undefined) throw new Error('Missing actual cleanup worker')
          const result = await cleanup.runOnce()
          lastResult = { adapterCalls: cleanupCalls, result }
          break
        }
        case 'safetyRecover': {
          if (manualSafety === undefined) throw new Error('Missing precreated safety port')
          const target = await manualSafety.recover(key, {
            mode: 'resync',
            targetID: 'authority-safety',
            allowOpenFork: false,
          })
          lastResult = { targetResolutions: safetyTargetCalls, target }
          break
        }
        case 'successor':
          if (successorKey === undefined) throw new Error('Missing admitted successor')
          lastResult = await retireToSuccessor({
            registry: f.registry,
            persistence: f.device.groups,
            source: key,
            successor: successorKey,
          })
          break
        case 'prepareBuild':
          lastResult = await controlBuilder.prepareBuild(controlIntent, frameControl)
          break
        case 'validationFrame':
          expected = {
            epoch: initialEpoch,
            committerDID: f.identity.id,
            external: false,
          }
          if (validationFacade === undefined || validationBuilt === undefined)
            throw new Error('Missing retained validation inputs')
          lastResult = await validationFacade.validateFrame(
            {
              position: asLogPosition('0001'),
              payload: validationBuilt.payload,
              senderDID: f.identity.id,
            },
            validationBuilt,
          )
          break
        case 'validationHeader':
          expected = {
            epoch: initialEpoch,
            committerDID: group.group.committer.identity.id,
            external: false,
          }
          if (validationFacade === undefined) throw new Error('Missing retained validation facade')
          lastResult = await validationFacade.readCommitHeader(controlCommit)
          break
        case 'validationVerifyOwn':
          if (validationFacade === undefined || validationBuilt === undefined)
            throw new Error('Missing actual own build')
          lastResult = await validationFacade.verifyOwn(validationBuilt)
          break
        case 'finishRecoveryContinuation': {
          if (completionContinuation === undefined)
            throw new Error('Missing retained completion proof')
          lastResult = await createRecoveryContinuationPort({
            registry: f.registry,
            persistence: f.device.groups,
          }).finishRecoveryContinuation({
            continuation: completionContinuation,
            ledger: completionContinuation.record.ledgerBefore,
            mutationID: crypto.randomUUID(),
          })
          break
        }
        case 'releaseRecoveryRequest': {
          const reference = releaseReferences.shift()
          if (reference === undefined) throw new Error('Missing genuine unreleased reference')
          const before = Array.from(reference)
          mls.releaseRecoveryRequest(reference)
          lastResult = { before, after: Array.from(reference) }
          break
        }
        case 'readRecoveryRecord':
          lastResult = await registryRecoveryCoordinator(f.registry).readRecoveryRecord(group.key)
          break
        case 'loadRecoveryContinuation':
          lastResult = await createRecoveryContinuationPort({
            registry: f.registry,
            persistence: f.device.groups,
          }).loadRecoveryContinuation(key)
          break
        case 'tunnelEncrypt':
          if (tunnel === undefined || tunnelInput === undefined)
            throw new Error('Missing real tunnel frame')
          lastResult = await tunnel.encrypt(tunnelInput)
          break
        case 'tunnelDecrypt':
          if (tunnel === undefined || tunnelInput === undefined)
            throw new Error('Missing real encrypted tunnel frame')
          lastResult = await tunnel.decrypt(tunnelInput)
          break
        case 'tunnelPublish':
          if (tunnel === undefined || tunnelInput === undefined)
            throw new Error('Missing tunnel publish frame')
          lastResult = await tunnel.trackPublish(hub).publish({
            senderDID: f.identity.id,
            topicID: 'authority-tunnel',
            payload: encodeEnvelope({
              v: 1,
              groupID: sourceGroupID,
              ciphertext: toB64(tunnelInput),
            }),
          })
          break
        case 'legacyBuild':
          if (legacyReply === undefined || heldRequest === undefined)
            throw new Error('Missing actual legacy reply')
          lastResult = await mls.applyRecovery({
            sealed: legacyReply,
            requestID: heldRequest.requestID,
            requestKey: heldRequest.requestKey,
          })
          break
        case 'legacyRestore':
          if (legacyCandidate === undefined || heldRequest === undefined)
            throw new Error('Missing actual legacy candidate')
          lastResult = await mls.restoreRecovery(legacyCandidate, heldRequest.requestKey)
          break
        case 'sealLegacyGroupInfo':
          if (heldRequest === undefined) throw new Error('Missing legacy signed request')
          lastResult = await mls.sealGroupInfo(heldRequest.request)
          break
        case 'sealGroupInfo':
          if (heldRequest === undefined) throw new Error('Missing genuine request')
          lastResult = await mls.sealGroupInfo(heldRequest.request, null)
          break
        case 'sealVerdict':
          if (verdictInput === undefined) throw new Error('Missing prepared verdict input')
          lastResult = await mls.sealRecoveryVerdict(verdictInput)
          break
        case 'confirmationKey':
          lastResult = await mls.confirmationKey({
            position: '0001',
            commitDigest: digestAppliedCommit(controlCommit),
          })
          break
        case 'sealLedger':
          if (heldRequest === undefined) throw new Error('Missing genuine request')
          lastResult = await mls.sealLedger(heldRequest.request)
          break
        case 'openLedger':
          if (heldRequest === undefined || ledgerReply === undefined)
            throw new Error('Missing real sealed ledger')
          lastResult = await mls.openSealedLedger({
            requestID: heldRequest.requestID,
            requestKey: heldRequest.requestKey,
            sealed: ledgerReply,
          })
          break
        case 'bootstrapLedger':
          lastResult = await mls.bootstrapLedger(group.sender.handle.ledgerTokens)
          break
        case 'validateRecoveryCommit':
          if (recoveryValidationCommit === undefined)
            throw new Error('Missing genuine external commit')
          lastResult = await mls.validateRecoveryCommit(recoveryValidationCommit)
          break
        case 'createInvite':
          if (inviteAccess === undefined) throw new Error('Missing managed admin')
          lastResult = await inviteAccess.createInvite({
            recipientDID: inviteRecipient.id,
            permission: 'member',
          })
          break
        case 'controlAdopt': {
          if (controlAdoption === undefined)
            throw new Error('Missing actually delivered control adoption')
          const result = await createControlAdoptionPort({
            access,
            control: f.device.groups.ports(key).control,
          }).adopt(...controlAdoption)
          lastResult = {
            result,
            epochBefore: controlAdoption[1].identity?.epoch,
            epochAfter: (await f.registry.recoverySource(key.groupID)).identity?.epoch,
          }
          break
        }
        case 'verifyRequest':
          if (heldRequest === undefined) throw new Error('Missing signed public request')
          lastResult = await mls.verifyRecoveryRequest(heldRequest.request)
          break
        case 'verifyConfirmation':
          if (signedConfirmation === undefined) throw new Error('Missing signed confirmation')
          lastResult = await mls.verifyRecoveryConfirmation(
            confirmation,
            signedConfirmation,
            f.identity.id,
          )
          break
        case 'verifyGroupInfo':
          if (publicInfo === undefined) throw new Error('Missing genuine public GroupInfo')
          lastResult = await Mls.verifyRecoveryPublicGroupInfo(
            publicInfo,
            await provider.getCiphersuiteImpl(rosterFact.ciphersuite),
          )
          break
        case 'start':
          lastResult = await f.registry.start()
          break
        case 'drainOpened': {
          const pending = f.registry.drainOpened(key)
          await flushReady()
          await completeSavedPlaintext()
          await pending
          lastResult = await access.pending.list()
          break
        }
        case 'delete':
          lastResult = await f.registry.delete(key)
          break
        case 'dispose':
          lastResult = await f.registry.dispose()
          break
        case 'finalise':
          await finaliseAppSettlements({ persistence: f.device.groups, key })
          lastResult = await f.device.groups.ports(key).outbox.events()
          break
        case 'declare':
          await authority.declare()
          lastResult = await f.device.load()
          break
        case 'quarantine': {
          const work = (await f.device.load()).restoreWork
          if (work === null) throw new Error('Missing durable restore declaration')
          await quarantineRestoredGroup({
            persistence: f.device,
            workID: work.id,
            groupID: sourceGroupID,
          })
          lastResult = {
            lifetime: await f.device.groups.load(sourceGroupID),
            events: await f.device.groups.ports(key).outbox.events(),
          }
          break
        }
        case 'safetyStatus':
          lastResult = await createGroupSafety({
            registry: f.registry,
            persistence: f.device.groups,
            mls,
            resolveTarget: async (id) => ({ id, commitTopicID: 'authority-safety', hub }),
          }).status(key)
          break
        case 'safetyAck': {
          const safety = createGroupSafety({
            registry: f.registry,
            persistence: f.device.groups,
            mls,
            resolveTarget: async (id) => ({ id, commitTopicID: 'authority-safety', hub }),
          })
          if (safetyAckID === undefined) throw new Error('Missing actual safety event ID')
          await safety.ackEvent(key, safetyAckID)
          lastResult = await safety.events(key)
          break
        }
        case 'rawHostHelpers':
          lastResult = await group.sender.handle.encrypt({ plaintext: body })
          break
        case 'rawRecoveryHelpers':
          lastResult = await Mls.createRecoveryRequest({
            group: group.sender.handle,
            identity: group.sender.identity,
            requestID: crypto.randomUUID(),
          })
          break
        case 'rawAccessHelpers':
          lastResult = await simpleHandleAccess({
            key,
            stateVersion: () => 1,
            handle: () => group.sender.handle,
            adopt: () => {
              throw new Error('Raw read must not adopt')
            },
          }).read((group) =>
            group.exportSecret({ label: 'authority-raw', context: new Uint8Array(), length: 32 }),
          )
          break

        case 'peerStart':
        case 'peerReplay': {
          const owner = await startPeer()
          if (alias === 'peerReplay') {
            const source = preparedRecovery?.record.source.key
            if (source === undefined) throw new Error('Missing confirmed replay source')
            await vi.waitFor(
              () =>
                expect(owner.installedKey()).toEqual({
                  ...source,
                  incarnation: source.incarnation + 1,
                }),
              { timeout: 10000 },
            )
          }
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
          await vi.waitFor(
            () => {
              const owner = peerOwners.at(-1)
              const status = owner?.status().kind
              if (status === 'source-revoked' || status === 'disposed' || status === 'failed')
                return
              if (owner?.installedKey().incarnation !== key.incarnation + 1)
                throw new Error('Confirmed switch has not settled')
            },
            { timeout: 5000 },
          )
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
            const result = await timerService.importCheckpoint(timerFixture.key, timerFrame)
            await timerService.readRecords()
            const scheduled = vi.getTimerCount()
            await vi.runOnlyPendingTimersAsync()
            lastResult = { scheduled, emitted: emittedNotices, result }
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
          lastResult = {
            ...(lastResult as { workerPrimitives: number }),
            sealed: await access.seal(body, {
              aad: encodeAppAAD({ topicID: 'authority-maintenance', intent: 'log' }),
              intent: 'log',
            }),
          }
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
          expected = {
            frame: input.frame,
            payload: encodeEventFrame({ prc: 'posted', data: { saved: true } }),
            senderDID: group.sender.identity.id,
            epoch: initialEpoch,
          }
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
          break
        }
        case 'buildCandidate': {
          if (heldRequest === undefined) throw new Error('Missing recovery reply')
          lastResult = await mls.capturedRecovery?.applyRecovery(
            heldRequest.sealed,
            heldRequest.requestID,
            heldRequest.requestKey,
          )
          break
        }
        case 'candidateMark':
          if (renewalMark === undefined || renewalInvoke === undefined)
            throw new Error('Missing genuine controller candidate')
          lastResult = renewalMark()
          verify = async () => {
            const result = await requiredFixtureValue(renewalInvoke)()
            return {
              renewalRequired:
                result !== null &&
                typeof result === 'object' &&
                'renewalRequired' in result &&
                result.renewalRequired === true,
            }
          }
          expected = { renewalRequired: true }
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
          const acceptedIdentity = candidate.candidateIdentity
          await candidate.onAccepted(
            preparedRecovery.source,
            preparedRecovery.proof,
            createRecoverySwitchFactory(preparedRecovery.record),
          )
          lastResult = await f.registry.recoverySource(key.groupID)
          expected = { identity: acceptedIdentity }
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
          lastResult = await access.seal(body, { aad: new Uint8Array(), intent: 'ephemeral' })
          break
        case 'processCommit':
          lastResult = await process(controlCommit)
          break
        case 'access':
          lastResult = await (await f.registry.access(key.groupID)).read()
          break
        case 'cachedRead':
          lastResult = await access.read()
          break
        case 'cachedControl':
          lastResult = await access.readControl()
          break
        case 'seal':
          lastResult = await access.seal(body, { aad: new Uint8Array(), intent: 'ephemeral' })
          break
        case 'wrap':
          lastResult = await cryptoPort.wrap({ bytes: body })
          break
        case 'receive': {
          const ciphertext = ephemeral.shift()
          if (ciphertext === undefined) throw new Error('Exhausted calibrated inputs')
          expected = {
            payload: body,
            senderDID: group.sender.identity.id,
            aad: new Uint8Array(),
            frameEpoch: initialEpoch,
            handleEpoch: initialEpoch,
          }
          lastResult = await access.receive([{ ciphertext, expectedAAD: new Uint8Array() }])
          break
        }
        case 'unwrap': {
          const ciphertext = ephemeral.shift()
          if (ciphertext === undefined) throw new Error('Exhausted calibrated inputs')
          expected = {
            payload: body,
            senderDID: group.sender.identity.id,
            frameEpoch: initialEpoch,
            epoch: initialEpoch,
          }
          lastResult = await cryptoPort.unwrap({ bytes: ciphertext })
          break
        }
        case 'openBatch':
        case 'unwrapBatch': {
          const input = durable.shift()
          if (input === undefined) throw new Error('Exhausted calibrated durable inputs')
          expected = {
            frame: input.frame,
            payload: encodeEventFrame({ prc: 'posted', data: { saved: true } }),
            senderDID: group.sender.identity.id,
            epoch: initialEpoch,
          }
          const results =
            alias === 'openBatch'
              ? await access.openBatch([input])
              : await cryptoPort.unwrapBatch([input])
          lastResult = results
          for (const result of results) if (result.kind === 'opened') saved.push(result.record)
          break
        }
        case 'sealEntries':
          lastResult = await cryptoPort.sealEntries(body)
          break
        case 'openEntries':
          lastResult = await cryptoPort.openEntries(entries.sealed)
          break
        case 'exportSecret': {
          const value = await cryptoPort.exportSecret({ label: 'authority-export' })
          lastResult = value
          exported = value.secret
          break
        }
        case 'checkpointSign':
          lastResult = await checkpoint.signInstalled(installedFact.id)
          break
        case 'checkpointCompare':
          lastResult = await checkpoint.compare(key, publicCheckpoint)
          break
        case 'checkpointIntake':
          lastResult = await checkpoint.importCheckpoint(key, publicCheckpoint)
          break
        case 'checkpointInspect':
          lastResult = await checkpoint.readRecords()
          break
        case 'checkpointAck':
          if (checkpointAckTarget === undefined)
            throw new Error('Missing genuine checkpoint acknowledgement')
          lastResult = await checkpoint.ackForkNotice(
            key.groupID,
            checkpointAckTarget.id,
            checkpointAckTarget.revision,
          )
          break
        case 'readEpoch':
          lastResult = await mls.readEpoch()
          break
        case 'roster':
          lastResult = await mls.rosterEntries()
          break
        case 'ledger':
          lastResult = await mls.getLedger()
          break
        case 'readCommitHeader':
          expected = {
            epoch: initialEpoch,
            committerDID: group.group.committer.identity.id,
            external: false,
          }
          lastResult = await mls.readCommitHeader(removalCommit)
          break
        case 'restoreCandidate': {
          if (preparedRecovery === undefined) throw new Error('Missing prepared captured recovery')
          const candidate = await mls.capturedRecovery?.restoreRecovery(
            preparedRecovery.record.candidate,
            preparedRecovery.record.requestKey,
          )
          if (candidate === undefined) throw new Error('Missing captured candidate')
          lastResult = candidate
          expected = { identity: preparedRecovery.record.candidateIdentity }
          break
        }
        case 'recoveryRequest':
          if (reconstructAdapters)
            mls = await createRegistryGroupMLS({
              registry: f.registry,
              key,
              recovery: f.environment,
              identity: f.identity,
              entrySlot: createLedgerEntrySlot(),
              target: { targetID: 'authority-hub', topicID: 'authority-control' },
            })
          lastResult = await mls.createRecoveryRequest({ requestID: crypto.randomUUID() })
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
          lastResult = await f.registry.recoverySource(key.groupID)
          break
        case 'fetch':
          await before('fetch')
          if (reconstructAdapters) mux = await makeMux()
          lastResult = await mux.fetchTopic({ topicID: 'authority-wire' })
          break
        case 'publish':
          await before('publish')
          if (reconstructAdapters) mux = await makeMux()
          lastResult = await mux.publish({ topicID: 'authority-wire', payload: body })
          break
        case 'complete':
          lastResult = await completeSavedPlaintext()
          break
        case 'status':
          lastResult = await f.device.groups.ports(group.key).outbox.events()
          break
        case 'ack': {
          const outbox = f.device.groups.ports(group.key).outbox
          if (outboxAckIDs.length === 0) throw new Error('Missing genuine outbox acknowledgement')
          for (const id of outboxAckIDs) lastResult = await outbox.ackEvent(id)
          break
        }
        default:
          throw new TypeError(`Unknown source authority alias: ${alias}`)
      }
      switch (alias) {
        case 'seal':
        case 'accessThenSeal':
        case 'accounting':
        case 'handoff': {
          expected = { epoch: originEpoch, payload: body, senderDID: f.identity.id }
          // Independent destinations retain receive keys before managed send reservation advances them.
          const observer =
            originKey.incarnation === 1 && originEpoch === initialEpoch
              ? hostSource
              : (preparedWelcome?.handle ?? preparedRecovery?.candidate)
          verify = async (value) => {
            let handle = requiredFixtureValue(observer)
            const receiver = createGroupCrypto({
              access: testHandleAccess({
                key: originKey,
                handle: () => handle,
                adopt: (next) => {
                  handle = next
                },
              }),
            })
            return receiver.unwrap({
              bytes: (value as { ciphertext: Uint8Array }).ciphertext,
              expectedAAD:
                alias === 'handoff'
                  ? encodeAppAAD({ topicID: 'authority-maintenance', intent: 'log' })
                  : new Uint8Array(),
            })
          }
          break
        }
        case 'wrap':
          expected = { payload: body, senderDID: f.identity.id }
          verify = async (value) => hostSource.decrypt({ message: value as Uint8Array })
          break
        case 'openEntries':
          expected = { plaintext: body }
          break
        case 'sealEntries':
          expected = { epoch: access.epoch(), plaintext: body }
          verify = async (value) => cryptoPort.openEntries((value as { sealed: Uint8Array }).sealed)
          break
        case 'exportSecret':
          expected = { epoch: access.epoch(), secret: referenceSecrets.get('authority-export') }
          break
        case 'checkpointSign':
          expected = { kind: 'agreement' }
          verify = async (value) => checkpoint.compare(key, value as Uint8Array)
          break
        case 'checkpointCompare':
          expected = { kind: 'agreement' }
          break
        case 'checkpointFact':
          expected = { canonical: installedFact.canonical }
          break
        case 'checkpointExport':
          expected = { kind: 'agreement' }
          verify = async (value) =>
            Promise.all((value as Array<Uint8Array>).map((frame) => checkpoint.compare(key, frame)))
          break
        case 'checkpointEvents':
        case 'checkpointRefresh':
          expected = { empty: true }
          break
        case 'access':
        case 'cachedRead':
          expected = { key: { ...key }, epoch: initialEpoch }
          break
        case 'cachedControl':
          expected = { control: { controlHold: null, commitOnce: null } }
          break
        case 'candidateJudge':
          expected = { judgement: 'authoritative' }
          break
        case 'candidateKey':
          if (
            preparedRecovery === undefined ||
            openedCandidateVerdict?.verdict.verdict !== 'confirmed'
          )
            throw new Error('Missing authentic confirmation tag')
          expected = { tag: openedCandidateVerdict.verdict.tag }
          verify = async (value) =>
            Mls.confirmationTag({
              key: value as Uint8Array,
              requestID: requiredFixtureValue(preparedRecovery).record.requestID,
            })
          break
        case 'candidateSerialize':
          if (expectedCandidateBytes === undefined || candidate === undefined)
            throw new Error('Missing validated cached candidate bytes')
          expected = { bytes: expectedCandidateBytes, identity: candidate.candidateIdentity }
          verify = async (value) => {
            const bytes = value as Uint8Array
            const first = bytes[0]
            if (first === undefined) return { copied: false }
            bytes[0] = first ^ 1
            const serialized = requiredFixtureValue(candidate).serialize()
            bytes[0] = first
            return {
              copied: serialized[0] === first,
              identity: requiredFixtureValue(candidate).candidateIdentity,
            }
          }
          break
        case 'buildCandidate':
          if (heldRequest === undefined) throw new Error('Missing genuine capture')
          expected = { epoch: Number(recoveryResponder.group.epoch) + 1 }
          break
        case 'tunnelDecrypt':
          expected = { plaintext: tunnelPlain }
          break
        case 'recoveryRequest':
          expected = { groupID: sourceGroupID, requesterDID: f.identity.id }
          verify = async (value) =>
            mls.verifyRecoveryRequest((value as { request: Uint8Array }).request)
          break
        case 'recoverySign':
          expected = { signatureValid: true }
          verify = async (value) =>
            mls.verifyRecoveryConfirmation(
              {
                groupID: sourceGroupID,
                requestID: 'source-authority-confirmation',
                position: '0001',
                commitDigest: digestAppliedCommit(controlCommit),
              },
              value as Uint8Array,
              f.identity.id,
            )
          break
        case 'sealLedger':
          if (heldRequest === undefined) throw new Error('Missing actual ledger request')
          expected = { ledger: [...hostSource.ledgerTokens] }
          verify = async (value) =>
            mls.openSealedLedger({
              sealed: value as Uint8Array,
              requestID: requiredFixtureValue(heldRequest).requestID,
              requestKey: requiredFixtureValue(heldRequest).requestKey,
            })
          break
        case 'sealGroupInfo':
          if (heldRequest === undefined) throw new Error('Missing actual capture request')
          expected = {
            groupID: sourceGroupID,
            epoch: access.epoch(),
            authenticator: new Uint8Array(hostSource.state.keySchedule.epochAuthenticator),
          }
          verify = async (value) =>
            requiredFixtureValue(mls.capturedRecovery).inspectCapture({
              ...requiredFixtureValue(heldRequest),
              sealed: value as Uint8Array,
              epochFloor: null,
            })
          break
        case 'sealLegacyGroupInfo':
          if (heldRequest === undefined) throw new Error('Missing actual legacy request')
          expected = { groupID: sourceGroupID, epoch: access.epoch() + 1 }
          verify = async (value) => {
            const built = await mls.applyRecovery({
              sealed: value as Uint8Array,
              requestID: requiredFixtureValue(heldRequest).requestID,
              requestKey: requiredFixtureValue(heldRequest).requestKey,
            })
            return built !== null && !('renewalRequired' in built) ? built.candidateIdentity : built
          }
          break
        case 'sealVerdict':
          if (heldRequest === undefined || verdictInput === undefined)
            throw new Error('Missing actual verdict request')
          expected = { signer: f.identity.id, verdict: verdictInput.verdict }
          verify = async (value) =>
            mls.openRecoveryVerdict({
              sealed: value as Uint8Array,
              requestID: requiredFixtureValue(heldRequest).requestID,
              requestKey: requiredFixtureValue(heldRequest).requestKey,
            })
          break
        case 'sealRosterAbsence':
          if (notMember === undefined || notMemberProof === undefined)
            throw new Error('Missing actual absence request')
          expected = {
            requestID: notMemberProof.requestID,
            requesterDID: notMember.local().identity.id,
            responderDID: notMember.remote.identity.id,
          }
          verify = async (value) => {
            const port = requiredFixtureValue(
              requiredFixtureValue(notMember).mls().capturedRecovery,
            )
            const proof = requiredFixtureValue(notMemberProof)
            return await requiredFixtureValue(port.checkRosterAbsence).call(
              port,
              value as Uint8Array,
              proof.requestID,
              proof.requestKey,
            )
          }
          break
        case 'tunnelEncrypt':
          expected = { payload: tunnelPlain, senderDID: f.identity.id }
          verify = async (value) => hostSource.decrypt({ message: value as Uint8Array })
          break
        case 'rawAccessHelpers':
          expected = { secret: referenceRawSecret }
          break
        case 'rawHostHelpers':
          expected = { payload: body, senderDID: group.sender.identity.id }
          verify = async (value) =>
            group.group.committer.handle.decrypt({ message: value as Uint8Array })
          break
        case 'rawRecoveryHelpers':
          expected = { groupID: sourceGroupID, requesterDID: group.sender.identity.id }
          verify = async (value) =>
            mls.verifyRecoveryRequest(
              new TextEncoder().encode((value as { request: string }).request),
            )
          break
        case 'publish':
          expected = { accepted: true }
          break
        case 'fetch':
          expected = { fetched: true }
          break
        case 'checkpointInspect':
          expected = { factID: installedFact.id }
          break
        case 'checkpointCoverage':
          expected = { groupID: sourceGroupID, key: { ...key }, epoch: initialEpoch }
          break
        case 'checkpointIntake':
          expected = { kind: 'agreement' }
          verify = async () => checkpoint.compare(key, publicCheckpoint)
          break
        case 'readRecoveryRecord':
          expected = {
            id: requiredFixtureValue(preparedRecovery).record.id,
            requestID: requiredFixtureValue(preparedRecovery).record.requestID,
          }
          break
        case 'loadRecoveryContinuation':
          expected = { record: { id: requiredFixtureValue(preparedRecovery).record.id } }
          break
        case 'safetyStatus':
          expected = { hold: null, condition: null }
          break
        case 'forkAuthorise':
          expected = {
            source: requiredFixtureValue(forkFixture).key,
            noticeID: requiredFixtureValue(forkFixture).noticeID,
          }
          break
        case 'branchAbandonment':
          expected = {
            ...requiredFixtureValue(forkFixture).key,
            kind: 'branch-abandoned',
            noticeID: requiredFixtureValue(forkFixture).noticeID,
          }
          break
        case 'lazyRotation':
          expected = { ...requiredFixtureValue(rotationLease).key, epoch: 1 }
          break
        case 'recoveryExport':
          expected = { secret: referenceRecoverySecret }
          break
        case 'confirmationKey':
          expected = { key: referenceConfirmationKey, epoch: initialEpoch }
          break
        case 'roster':
          expected = {
            roster: hostSource
              .listMembers()
              .map((member) => ({ did: member.id, leafIndex: member.leafIndex })),
          }
          break
        case 'openVerdict':
          if (preparedRecovery === undefined) throw new Error('Missing genuine confirmed recovery')
          expected = {
            signer: recoveryResponder.identity.id,
            verdict: {
              groupID: sourceGroupID,
              requestID: preparedRecovery.record.requestID,
              position: preparedRecovery.record.position,
              commitDigest: preparedRecovery.record.digest,
              verdict: 'confirmed',
              epoch: preparedRecovery.record.candidateIdentity.epoch,
            },
          }
          break
        case 'rosterAbsence':
          if (heldRequest === undefined || realResponder === undefined)
            throw new Error('Missing genuine absence')
          expected = {
            groupID: sourceGroupID,
            requestID: heldRequest.requestID,
            requesterDID: f.identity.id,
            responderDID: realResponder.identity.id,
          }
          break
        case 'inspectCapture':
          expected = {
            groupID: sourceGroupID,
            epoch: Number(recoveryResponder.group.epoch),
            authenticator: new Uint8Array(
              recoveryResponder.group.state.keySchedule.epochAuthenticator,
            ),
          }
          break
        case 'verifyRequest':
          if (heldRequest === undefined) throw new Error('Missing actual signed request')
          expected = {
            groupID: sourceGroupID,
            requesterDID: f.identity.id,
            requestID: heldRequest.requestID,
          }
          break
        case 'verifyConfirmation':
        case 'verifyGroupInfo':
          expected = { verified: true }
          break
        case 'recoverySource':
          expected = {
            key: { ...key },
            identity: {
              epoch: initialEpoch,
              authenticator: new Uint8Array(hostSource.state.keySchedule.epochAuthenticator),
            },
          }
          break
        case 'recoveryConstruction':
          expected = { port: true }
          break
        case 'manualRunner':
          expected = { groupID: sourceGroupID, incarnation: 1 }
          verify = async () =>
            requiredFixtureValue(manualStore).readManualRecovery(
              requiredFixtureValue(manualRecord).id,
            )
          break
        case 'seed':
        case 'switch':
        case 'switchReplay':
          expected = { groupID: sourceGroupID, incarnation: 2 }
          break
        case 'seedAbsent':
          expected = { groupID: requiredFixtureValue(absentHandle).groupID, incarnation: 1 }
          break
        case 'manualTarget':
          expected = { id: 'authority-manual' }
          break
        case 'resolveSwitch':
          expected = { kind: 'rolled-back' }
          break
        case 'reconcile':
          expected = { kind: 'head-only', head: null }
          break
        case 'adopt':
          if (adoption?.expected.identity == null)
            throw new Error('Missing authenticated adoption source')
          expected = { key: { ...key }, identity: { epoch: adoption.expected.identity.epoch + 1 } }
          verify = async () => f.registry.recoverySource(key.groupID)
          break
        case 'publicationSnapshot':
          expected = {
            identity: {
              ...key,
              epoch: initialEpoch,
              authenticator: new Uint8Array(hostSource.state.keySchedule.epochAuthenticator),
            },
          }
          break
        case 'maintenance':
          expected = { epoch: access.epoch(), payload: body, senderDID: f.identity.id }
          verify = async (value) =>
            hostSource.decrypt({
              message: (value as { sealed: { ciphertext: Uint8Array } }).sealed.ciphertext,
            })
          break
        case 'rotation': {
          const source = requiredFixtureValue(
            requiredFixtureValue(rotationLease).access().runtime.snapshot(),
          )
          expected = {
            identity: {
              groupID: source.groupID,
              incarnation: source.incarnation,
              epoch: source.epoch,
              authenticator: source.authenticator,
            },
          }
          verify = async (value) =>
            (value as Array<{ body: Uint8Array }>).map((request) => decodeStoredValue(request.body))
          break
        }
        case 'safetyRecover':
          expected = { targetResolutions: 1, target: { ...key } }
          break
        case 'successor':
          expected = { ...requiredFixtureValue(successorKey) }
          break
        case 'finishRecoveryContinuation':
          expected = { void: true }
          break
        case 'bootstrapLedger':
          expected = { ledger: [...hostSource.ledgerTokens] }
          verify = async () => mls.getLedger()
          break
        case 'prepareBuild':
          expected = { opID: controlIntent.id, epoch: initialEpoch }
          verify = async () => {
            const saved = (await f.device.groups.ports(key).control.load()).commitOnce
            return saved === null
              ? null
              : { opID: saved.opID, epoch: saved.epoch, payload: saved.payload }
          }
          break
        case 'revoke':
          expected = { committerDID: revokeAuthor, epoch: 0 }
          verify = async (value) =>
            requiredFixtureValue(revokeMLS).readCommitHeader(
              (value as { built: { commit: Uint8Array } }).built.commit,
            )
          break
        case 'createInvite':
          expected = {
            invite: {
              groupID: sourceGroupID,
              recipientDID: inviteRecipient.id,
              inviterID: requiredFixtureValue(realResponder).identity.id,
            },
          }
          verify = async (value) =>
            Promise.all(
              (value as { invite: { ledgerEntries: Array<string> } }).invite.ledgerEntries.map(
                (token) => Mls.verifyLedgerEntry({ token, crypto: hostSource.crypto }),
              ),
            )
          break
        case 'peerStart':
        case 'peerReplay':
        case 'confirmedCallback':
          expected = { running: true }
          break
        case 'start':
        case 'delete':
        case 'dispose':
          expected = { void: true }
          break
        case 'safetyAck':
          expected = { eventID: safetyAckID }
          break
        case 'status':
          expected = { ids: [...outboxAckIDs] }
          break
        case 'prepareRecovery':
          expected = { ready: true }
          break
        case 'publication':
          expected = {
            seq: publication.seq,
            payload: publication.data,
            epoch: initialEpoch,
            senderDID: f.identity.id,
          }
          verify = async (value) =>
            hostSource.decrypt({ message: (value as { payload: Uint8Array }).payload })
          break
        case 'notMemberHandler':
          expected = { condition: 'not-member' }
          verify = async () => requiredFixtureValue(notMember).service().readRecords()
          break
      }
      if (expected !== undefined) {
        const value = lastResult
        const primitiveCounts = { ...counts }
        let observed: unknown
        try {
          observed = await verify?.(value)
        } catch (error) {
          observed = { error }
        }
        lastResult = { calibration: 'source-outcome', value, expected, observed, primitiveCounts }
      }
    },
    async retain(kind) {
      const heldAccess = access
      const heldCrypto = cryptoPort
      const heldMux = mux
      const epochBytes = await heldCrypto.sealEntries(body)
      const heldKey = { ...key }
      const heldEpoch = heldAccess.epoch()
      const recordRetained = (value: unknown, expected: Record<string, unknown>) => {
        lastResult = {
          calibration: 'source-outcome',
          value,
          expected,
          primitiveCounts: { ...counts },
        }
      }
      switch (kind) {
        case 'access':
          return {
            invoke: async () => {
              recordRetained(await heldAccess.read(), { key: heldKey, epoch: heldEpoch })
            },
          }
        case 'clone': {
          const clone = { ...heldAccess }
          return {
            invoke: async () => {
              recordRetained(await clone.read(), { key: heldKey, epoch: heldEpoch })
            },
          }
        }
        case 'prepared':
          return {
            invoke: async () => {
              recordRetained(await heldCrypto.openEntries(epochBytes.sealed), { plaintext: body })
            },
          }
        case 'wire':
          return {
            invoke: async () => {
              recordRetained(
                await heldMux.publish({ topicID: 'authority-wire', payload: body }),
                {},
              )
            },
          }
        case 'callback': {
          const callback = () => heldCrypto.exportSecret({ label: 'retained-callback' })
          return {
            invoke: async () => {
              const value = await callback()
              lastResult = {
                calibration: 'source-outcome',
                value,
                expected: {
                  secret: referenceSecrets.get('retained-callback'),
                  epoch: heldAccess.epoch(),
                },
                primitiveCounts: { ...counts },
              }
            },
          }
        }
        case 'exporter': {
          const exporter = heldCrypto.exportSecret.bind(heldCrypto)
          return {
            invoke: async () => {
              const value = await exporter({ label: 'retained-exporter' })
              lastResult = {
                calibration: 'source-outcome',
                value,
                expected: {
                  secret: referenceSecrets.get('retained-exporter'),
                  epoch: heldAccess.epoch(),
                },
                primitiveCounts: { ...counts },
              }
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
    quiesce: (transition) =>
      registrySourceExecutor(f.registry).executor.quiesce(key, transition, { owner: {} }),
    prepareAlias,
    aliasResult: () => lastResult,
    async acknowledgementState(kind) {
      if (kind === 'checkpoint')
        return {
          targets: checkpointAckTarget === undefined ? [] : [checkpointAckTarget],
          notices: await checkpoint.forkNotices(key.groupID),
          events: await checkpoint.events(key.groupID),
          records: await checkpoint.readRecords(),
        }
      return {
        targets: outboxAckIDs.map((id) => ({ id })),
        events: await f.device.groups.ports(key).outbox.events(),
      }
    },
    expectedLedger: () => [...group.sender.handle.ledgerTokens],
    expectedEpoch: () => initialEpoch,
    expectedCandidateEpoch: () => Number(recoveryResponder.group.epoch) + 1,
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
    pausePrivate() {
      if (options.mode === 'real-mls')
        return { ...witness.pauseNext('derive'), kind: 'derivation' as const }
      const pause = latch()
      settlement = pause
      releases.add(pause.release)
      return { entered: pause.entered, release: pause.release, kind: 'settlement' as const }
    },
    probeAfterAwaitDeviceRoot() {
      const pause = latch()
      const result = deferred<unknown>()
      releases.add(pause.release)
      postAwaitRoot = async () => {
        void f.device.load().then(result.resolve, result.resolve)
        pause.arrive()
        await pause.wait
      }
      return { entered: pause.entered, release: pause.release, result: result.promise }
    },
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
      rotationScheduler?.stop()
      await rotationLease?.fixture().registry.dispose()
      await notMember?.local().registry.dispose()
      await notMember?.remote.registry.dispose()
      cleanupStop.abort()
      await cleanup?.stop()
      await forkFixture?.local().registry.dispose()
      for (const aux of auxiliaries) await aux.registry.dispose()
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
      cleanupStop.abort()
      await cleanup?.stop()
      enabled = false
      f = await f.reopen()
      if (renewalFixture !== undefined) {
        renewalFixture = await renewalFixture.reopen()
        await renewalFixture.registry.declareRestoredFromBackup()
      }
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
      adapterEpoch = access.epoch()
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
    verifyPublic: async () => {
      if (heldRequest === undefined) await prepareAlias('verifyRequest')
      if (signedConfirmation === undefined) await prepareAlias('verifyConfirmation')
      if (publicInfo === undefined) await prepareAlias('verifyGroupInfo')
      if (heldRequest === undefined || signedConfirmation === undefined || publicInfo === undefined)
        throw new Error('Missing prepared public proofs')
      return {
        checkpoint: (await checkpoint.compare(key, publicCheckpoint)).kind === 'agreement',
        request: (await mls.verifyRecoveryRequest(heldRequest.request)) !== null,
        confirmation: await mls.verifyRecoveryConfirmation(
          confirmation,
          signedConfirmation,
          f.identity.id,
        ),
        groupInfo: await Mls.verifyRecoveryPublicGroupInfo(
          publicInfo,
          await provider.getCiphersuiteImpl(rosterFact.ciphersuite),
        ),
      }
    },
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
      for (const aux of auxiliaries) await aux.close()
      cleanupStop.abort()
      await cleanup?.stop()
      rotationScheduler?.stop()
      await rotationLease?.close()
      await notMember?.close()
      await forkFixture?.close()
      await timerFixture?.close()
      await renewalFixture?.close()
      f = await f.reopen()
      reconstructAdapters = true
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
      for (const aux of auxiliaries) await aux.close()
      cleanupStop.abort()
      await cleanup?.stop()
      rotationScheduler?.stop()
      await rotationLease?.close()
      await notMember?.close()
      await forkFixture?.close()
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
