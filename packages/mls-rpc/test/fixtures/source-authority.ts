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
  asLogPosition,
  bindAppCompletionCoverage,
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

import { createCheckpointService } from '../../src/checkpoint.js'
import { createGroupCrypto } from '../../src/crypto.js'
import { createHandlerCompletion } from '../../src/handler-completion.js'
import { createLedgerEntrySlot } from '../../src/mls.js'
import { decodeStoredValue, physicalRecordKey, recordAAD } from '../../src/persistence-codec.js'
import type { GroupStateRecord, PendingAppFrame } from '../../src/persistence-types.js'
import { registryReceiveSlots } from '../../src/registry/live-receive.js'
import { createRecoverySwitchFactory } from '../../src/registry/switch-write.js'
import { createRegistryGroupMLS } from '../../src/registry-group-mls.js'
import { deferred } from '../../src/runtime.js'
import {
  drainRegistryMaintenance,
  gateRegistryMaintenance,
  registryLeaseSnapshot,
} from '../../src/testing.js'
import { createDeterministicAtRestCodec } from './at-rest.js'
import { provisionDevicePackage } from './device-packages.js'
import { orderedCoverage } from './handler-completion.js'
import { createAsyncLocalOwnershipContext } from './ownership-context.js'
import { buildRealRotation } from './real-group.js'
import {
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
    method: 'encryptApplication' | 'decrypt' | 'decryptStaged' | 'exportSecret',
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
  const rosterFact = decodeEpochRosterFact(fact.canonical)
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
          await checkpoint.signInstalled(fact.id)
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
        case 'prepareRecovery':
          await mls.prepareRecovery()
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
    cancel: () => f.registry.dispose(),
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
      for (const mux of muxes) await mux.dispose()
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
