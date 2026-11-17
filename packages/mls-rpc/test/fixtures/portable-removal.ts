import { encodeEventFrame } from '@kumiai/broadcast'
import {
  commitKeyRotation,
  decodeClientState,
  encodeClientState,
  removeMember,
  restoreGroup,
} from '@kumiai/mls'
import {
  type AdoptionWrite,
  asLogPosition,
  bindDurableClock,
  closeControlBuild,
  commitTopic,
  decodeCommitFrame,
  decodeHandshakeFrame,
  digestAppliedCommit,
  encodeAppAAD,
  encodeCommitFrame,
  encodeHandshakeFrame,
  frameID,
  type GroupTransaction,
  HANDSHAKE_KIND,
  type LogHub,
  type Operation,
  OperationRejectedError,
  type PendingAppFrame,
  protocolTopic,
} from '@kumiai/rpc'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'

import { simpleHandleAccess } from '../../src/access.js'
import { createRegistryAppPublication } from '../../src/app-publication.js'
import { createRegistryCheckpointService } from '../../src/checkpoint.js'
import { createControlAdoptionPort } from '../../src/control-adoption.js'
import { createControlBuildPort } from '../../src/control-build.js'
import { createControlValidationPort } from '../../src/control-validation.js'
import { controlBuildContexts } from '../../src/control-write-context.js'
import { createGroupCrypto } from '../../src/crypto.js'
import { groupDurableVersion } from '../../src/durable-clock.js'
import { entryCapability } from '../../src/entry-capability.js'
import { createHandlerCompletion } from '../../src/handler-completion.js'
import { createGroupMLS } from '../../src/mls.js'
import { recoveryTrustFor } from '../../src/registry/trust.js'
import { createRegistryGroupMLS } from '../../src/registry-group-mls.js'
import { testAdmission } from './admission.js'
import { openedDeliveryContext } from './ownership-context.js'
import { testGroupMLSDependencies } from './real-group.js'
import { createRegistryCryptoGroup } from './registry-crypto.js'
import { createVersionedGroupPeerWithControlWalk } from './versioned-peer.js'

const { FakeHub } = (await import(
  new URL('../../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
)) as { FakeHub: new () => LogHub }

/** A portable peer over a real root provider; none of its MLS access is batch-bound. */
export async function portableRemoval() {
  const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
  })
  const fixture = group.fixture()
  const member = group.group.members[0]
  if (member === undefined) throw new Error('Missing member')
  const key = group.key
  const entry = entryCapability(fixture.device.groups)
  if (entry === null) throw new Error('Missing entry')
  const clock = groupDurableVersion(fixture.device.groups, key.groupID)
  const raw = group.access()
  const ports = fixture.device.groups.ports(key)
  const completionPort = createHandlerCompletion({ persistence: fixture.device.groups, key })
  const completion: typeof completionPort = bindDurableClock(clock, {
    ...completionPort,
    async transact(...args) {
      await completionPort.transact(...args)
      await hooks.afterComplete?.()
    },
  })
  const rawPending = group.receiver().pending
  if (rawPending === undefined) throw new Error('Missing pending storage')
  const pending = bindDurableClock(clock, {
    ...rawPending,
    async persistOpened(state: Uint8Array, record: PendingAppFrame) {
      await entry.run(
        { groupID: key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => {
          const previous = await reads.state(key.incarnation)
          if (previous === null || previous.deleted) throw new Error('Missing state')
          return {
            expected: await reads.lifetime(),
            value: { ...previous, state, version: previous.version + 1 },
          }
        },
        async (stores, saved) => {
          await stores.incarnation(key.incarnation).state.save(saved)
          await stores.incarnation(key.incarnation).pending.put([record])
        },
      )
    },
  })
  const transactions: Array<GroupTransaction> = []
  const hooks: {
    beforePersist?: (write: AdoptionWrite | undefined) => Promise<void>
    laterValidate?: () => void
    allowBuild?: boolean
    afterComplete?: () => Promise<void>
  } = {}
  let live = member.handle
  const refresh = async () => {
    const record = await fixture.device.groups.loadState(key)
    if (record === null || record.deleted || record.state === null) throw new Error('Missing state')
    const state = decodeClientState(record.state)
    if (state === undefined) throw new Error('Invalid state')
    live = await restoreGroup({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options: { resolveLedgerEntries: member.slot.resolve },
    })
  }
  await refresh()
  const access: ReturnType<typeof simpleHandleAccess> = bindDurableClock(
    clock,
    simpleHandleAccess({
      key,
      handle: () => live,
      adopt: (next) => {
        live = next
      },
      stateVersion: async () => (await fixture.device.groups.loadState(key))?.version ?? 0,
      async persist(handle, write, context) {
        const admittedVersion = clock.current()
        await hooks.beforePersist?.(write)
        const sourceMoved = clock.current() !== admittedVersion
        const bytes = encodeClientState(handle.state)
        const terminal = handle.state.groupActiveState.kind === 'removedFromGroup'
        await entry.run(
          { groupID: key.groupID, mutationID: write?.mutationID ?? crypto.randomUUID() },
          async (reads, closing) => {
            const old = await reads.state(key.incarnation)
            const trust = await reads.trust()
            if (old === null || old.deleted || trust === null) throw new Error('Missing source')
            const state = {
              ...old,
              state: bytes,
              epoch: Number(handle.epoch),
              epochAuthenticator: handle.state.keySchedule.epochAuthenticator.slice(),
              terminal,
              version: old.version + 1,
            }
            const prepared = {
              expected: await reads.lifetime(),
              value: { state, trust: await recoveryTrustFor(handle, key, trust) },
            }
            if (terminal && !sourceMoved)
              return closing.freeze({
                source: key,
                reason: 'terminal',
                prepared,
                domain: { states: [state], lifetime: null },
              })
            return prepared
          },
          async (stores, saved) => {
            transactions.push(stores.tx)
            // Every root validation precedes either closure producer.
            const submit = context.submit
            stores.tx.onSubmit(submit)
            stores.tx.onSubmit({
              validate() {
                hooks.laterValidate?.()
                if (sourceMoved) throw new Error('Portable source moved before persistence')
              },
            })
            // A stale candidate is rejected by the root validators, before domain comparison.
            if (sourceMoved) return
            const target = stores.incarnation(key.incarnation)
            const trust = await stores.trust.load()
            if (trust === null) throw new Error('Missing trust')
            controlBuildContexts.set(stores.tx, {
              kind: 'adoption',
              before: trust.installed,
              after: saved.trust.installed,
              ...(terminal ? { removed: true as const } : {}),
            })
            try {
              await target.state.save(saved.state)
              await stores.trust.save(saved.trust)
              if (write !== undefined) {
                const current = await target.control.load()
                await target.control.apply(
                  {
                    ...(terminal
                      ? closeControlBuild(
                          current,
                          { kind: 'unknown' },
                          Date.now(),
                          crypto.randomUUID(),
                        )
                      : {}),
                    ...write.changes,
                    ...(terminal
                      ? {
                          commitOnce: null,
                          deleteRejoin: true,
                          deleteOperations: current.operations.map((op) => op.id),
                        }
                      : {}),
                  },
                  write.mutationID,
                )
              }
              if (context.appDrainTransition !== undefined)
                await target.pending.adoptTransition(context.appDrainTransition)
            } finally {
              controlBuildContexts.delete(stores.tx)
            }
          },
        )
      },
    }),
  )
  const cryptoPort = createGroupCrypto({ access, pending })
  const mls = createGroupMLS({
    ...testGroupMLSDependencies(access, ports.control),
    identity: fixture.identity,
    entrySlot: member.slot,
  })
  const build = createControlBuildPort({
    access: raw,
    control: ports.control,
    resolveBuild: async () => {
      if (!hooks.allowBuild) throw new OperationRejectedError('Host has not supplied build input')
      return { kind: 'rotation' }
    },
    now: Date.now,
    newID: () => crypto.randomUUID(),
  })
  const hub = new FakeHub()
  const controlTopicID = commitTopic(await mls.exportRecoverySecret())
  const seen: Array<string> = []
  // This host services control operations explicitly in the test. Keep the live worker
  // parked before its host build/adopt callback so it cannot also consume that same slot.
  const operationGate = defer<void>()
  const heldOperation = bindDurableClock(clock, async (): Promise<never> => {
    await operationGate.promise
    throw new OperationRejectedError('Fixture host closed its control queue')
  })
  const runtime = createVersionedGroupPeerWithControlWalk({
    crypto: cryptoPort,
    mls,
    hub: {
      publish: (frame) => (frame.topicID === controlTopicID ? heldOperation() : hub.publish(frame)),
      fetchTopic: (...args) => hub.fetchTopic(...args),
      receive: (...args) => hub.receive(...args),
      subscribe: (...args) => hub.subscribe?.(...args),
      unsubscribe: (...args) => hub.unsubscribe?.(...args),
    },
    sourceWire: createMemorySourceWire(),
    localDID: fixture.identity.id,
    protocols: { chat: { posted: { type: 'event', retain: 'log', data: { type: 'object' } } } },
    handlers: {
      chat: {
        posted: async (event) => {
          seen.push(event.idempotencyKey ?? 'missing')
        },
      },
    },
    openedDeliveryContext,
    completion,
    control: ports.control,
    anchorStore: ports.anchor,
    appCursorStore: ports.cursor,
    appOutbox: ports.outbox,
    appOutboxLimit: 8,
    appPublication: createRegistryAppPublication(raw),
    checkpoints: createRegistryCheckpointService(fixture.registry, key),
    prepareBuild: heldOperation,
    validation: createControlValidationPort({
      access: raw,
      identity: fixture.identity,
      options: fixture.environment.options,
    }),
    adopt: heldOperation,
    readEvidence: () => fixture.device.groups.readEvidence(key),
    deliverWelcome: async () => {},
  })
  await runtime.peer.replay()
  const secret = await cryptoPort.exportSecret({ label: 'kumiai/app-topic/v1' })
  const topicID = protocolTopic({ ...secret, protocol: 'chat' })
  const aad = encodeAppAAD({ topicID, intent: 'log' })
  const payload = encodeEventFrame({ prc: 'posted', data: { text: 'before removal' } })
  const bytes = await group.sender.handle.encrypt({ plaintext: payload, aad })
  const frame = {
    ...key,
    id: frameID(topicID, bytes),
    topicID,
    segment: secret.epoch,
    position: '1',
    protocol: 'chat',
  }
  const plant = async (id = 'held-plaintext') => {
    const record: PendingAppFrame = {
      frame: { ...frame, id, position: '000000000001', procedure: 'posted' },
      payload,
      senderDID: group.sender.identity.id,
      epoch: secret.epoch,
      idempotencyKey: id,
    }
    await entry.run(
      { groupID: key.groupID, mutationID: crypto.randomUUID() },
      async (reads) => ({ expected: await reads.lifetime(), value: record }),
      async (stores, value) => {
        await stores.incarnation(key.incarnation).pending.put([value])
      },
    )
    return record
  }
  const unwrap = async () => {
    const record = await fixture.device.groups.loadState(key)
    if (record === null || record.deleted || record.state === null)
      throw new Error('Missing source')
    const state = decodeClientState(record.state)
    if (state === undefined) throw new Error('Invalid source')
    let receiving = await restoreGroup({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options: { resolveLedgerEntries: member.slot.resolve },
    })
    const otherAccess = bindDurableClock(
      clock,
      simpleHandleAccess({
        key,
        handle: () => receiving,
        adopt: (next) => {
          receiving = next
        },
        stateVersion: () => record.version,
        persist: async () => {
          throw new Error('Durable unwrap must use captured persistOpened')
        },
      }),
    )
    const other = createGroupCrypto({ access: otherAccess, pending })
    return other.unwrap({ bytes, expectedAAD: aad, frame })
  }
  const publication = createRegistryAppPublication(raw)
  const checkpoints = createRegistryCheckpointService(fixture.registry, key)
  const author = group.group.committer
  const fork = await restoreGroup({
    state: structuredClone(author.handle.state),
    credential: author.handle.credential,
    ledgerEntries: author.handle.ledgerTokens,
    options: { resolveLedgerEntries: author.slot.resolve },
  })
  let commit = await group.prepareCommit(0)
  const queueOwn = async () => {
    const now = Date.now()
    const op: Operation & { stage: 'intent' } = {
      id: crypto.randomUUID(),
      kind: 'rotation',
      revokes: false,
      body: new Uint8Array(),
      seq: 1,
      enqueuedAt: now,
      deadline: now + 30000,
      stage: 'intent',
    }
    await ports.control.apply({ putOperations: [op] }, crypto.randomUUID())
    return op
  }
  const saveOwn = async (op: Operation) => {
    hooks.allowBuild = true
    const result = await build.prepareBuild(op, async (built, entries) => ({
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: built.commit, sealedEntries: entries.sealed }),
      }),
      publishID: crypto.randomUUID(),
      expectedHead: null,
    }))
    if (result.kind !== 'saved') throw new Error('Own build was not saved')
    const slot = (await ports.control.load()).commitOnce
    if (slot === null) throw new Error('Missing saved slot')
    return slot
  }
  const foreignMLS = async () => {
    const rotated = await commitKeyRotation(fork)
    const other = await createRegistryGroupMLS({
      registry: fixture.registry,
      key,
      identity: fixture.identity,
      recovery: fixture.environment,
      entrySlot: member.slot,
      target: { targetID: 'host', topicID: 'host-commits' },
    })
    const applied = await other.processCommit({
      commit: rotated.commitMessage,
      admission: testAdmission,
      context: {
        adoption: (staged) => ({
          mutationID: crypto.randomUUID(),
          changes: {
            cursor: { position: asLogPosition('0'), epoch: staged.epochAfter },
            putApplied: [
              {
                epoch: Number(fork.epoch),
                digest: digestAppliedCommit(rotated.commitMessage),
                payloadDigest: digestAppliedCommit(rotated.commitMessage),
                sequenceID: asLogPosition('0'),
                opID: null,
                removed: false,
              },
            ],
          },
        }),
      },
    })
    if (!applied.applied) throw new Error('Foreign MLS adoption refused')
    commit = (
      await removeMember({
        group: rotated.newGroup,
        leafIndex: member.handle.state.privatePath.leafIndex,
      })
    ).commitMessage
  }
  const adoptOwn = async () => {
    const snapshot = await ports.control.load()
    const slot = snapshot.commitOnce
    if (slot === null) throw new Error('Missing own slot')
    const source = (await raw.read()).source
    const position = asLogPosition('1')
    const result = await createControlAdoptionPort({ access: raw, control: ports.control }).adopt(
      slot.journal,
      {
        ...source,
        occurrence: { source, position, payloadDigest: slot.payloadDigest, coverage: 'complete' },
      },
      {
        mutationID: crypto.randomUUID(),
        changes: {
          ...closeControlBuild(
            snapshot,
            { kind: 'landed', position },
            Date.now(),
            crypto.randomUUID(),
          ),
          spentSource: null,
          cursor: { position, epoch: slot.epoch + 1 },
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
        },
      },
      testAdmission,
    )
    if (result !== 'installed') throw new Error('Own adoption refused')
    await fork.processMessage({
      message: decodeCommitFrame(decodeHandshakeFrame(slot.payload).payload).commit,
      persist: async () => {},
    })
    commit = (
      await removeMember({ group: fork, leafIndex: member.handle.state.privatePath.leafIndex })
    ).commitMessage
  }
  const adopt = (admission: Parameters<typeof mls.processCommit>[0]['admission']) =>
    mls.processCommit({
      commit,
      admission,
      context: {
        adoption: (staged) => ({
          mutationID: crypto.randomUUID(),
          changes: {
            commitOnce: null,
            deleteRejoin: true,
            cursor: { position: asLogPosition('1'), epoch: staged.epochAfter },
            putApplied: [
              {
                epoch: staged.removed ? staged.epochAfter : staged.epochAfter - 1,
                digest: digestAppliedCommit(commit),
                payloadDigest: digestAppliedCommit(commit),
                sequenceID: asLogPosition('1'),
                opID: null,
                removed: staged.removed,
              },
            ],
          },
        }),
      },
    })
  return {
    group,
    fixture,
    key,
    entry,
    access,
    crypto: cryptoPort,
    mls,
    ports,
    completion,
    hooks,
    queueOwn,
    saveOwn,
    hub,
    bytes,
    topicID,
    foreignMLS,
    adoptOwn,
    transactions,
    plant,
    unwrap,
    build,
    publication,
    checkpoints,
    runtime,
    seen,
    clock,
    refresh,
    adopt,
    async close() {
      operationGate.resolve()
      await runtime.peer.dispose()
      await runtime.peer.drained()
      await group.close()
    },
  }
}
