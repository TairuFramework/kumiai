import { encodeEventFrame } from '@kumiai/broadcast'
import { confirmationTag, decodeClientState, encodeClientState } from '@kumiai/mls'
import {
  type AuthenticatedRosterAbsence,
  asLogPosition,
  bindDurableClock,
  bindRemovalLifecycle,
  type CapturedRecoveryPort,
  digestAppliedCommit,
  durableClockOf,
  type GroupMLS,
  isAppFrameStorageError,
  type LogPosition,
  type PendingAppFrame,
} from '@kumiai/rpc'
import {
  type ConformanceAuthenticatedRosterAbsence,
  type ConformanceCapturedRecoveryPort,
  type ConformanceGroupMLS,
  testForkRecoveryConformance,
  testGroupCryptoConformance,
  testGroupMLSConformance,
  testPendingGroupCryptoConformance,
} from '@kumiai/rpc-conformance'
import { nodeTypes } from 'ts-mls'
import { expect } from 'vitest'

import type { UnmanagedHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { createGroupMLS } from '../src/mls.js'
import { bindAdmissionAccess } from '../src/registry/admission-configuration.js'
import {
  createCapturedRealRecovery,
  createForkRecoveryRealFixture,
} from './fixtures/captured-recovery.js'
import { sealDeliveredEntries } from './fixtures/delivered-entries.js'
import { ownAdmissionFixture } from './fixtures/own-admission.js'
import {
  buildPortCommit,
  buildPortExternalCommit,
  buildPortRotation,
  buildPortUnavailableCommit,
  createPortGroup,
  portMode,
} from './fixtures/port-group.js'
import {
  buildRealCommit,
  createRealBoundRecovery,
  createRealGroup,
  sealRealRecoveryVerdict,
  testGroupMLSDependencies,
  testHandleAccess,
} from './fixtures/real-group.js'
import { registryHandle } from './fixtures/registry-welcome.js'
import { replacement } from './fixtures/replacement-admission.js'
import { MemoryControlHandle } from './fixtures/sealed-memory-mls.js'
import {
  createTransactionalAccess,
  createTransactionalStore,
  type TransactionalAccess,
} from './fixtures/transactional-access.js'

/**
 * The same contracts as `ports-conformance.test.ts`, over a host that restores a fresh handle for
 * every mutation and open and publishes only after its conditional write commits.
 */

const _mlsIsAPort = (mls: GroupMLS): ConformanceGroupMLS<LogPosition> => mls
const _mlsCoversPort = (mls: ConformanceGroupMLS<LogPosition>): GroupMLS => mls
const _absenceIsAPort = (
  proof: AuthenticatedRosterAbsence,
): ConformanceAuthenticatedRosterAbsence => proof
const _absenceCoversPort = (
  proof: ConformanceAuthenticatedRosterAbsence,
): AuthenticatedRosterAbsence => proof
const _capturedIsAPort = (
  port: CapturedRecoveryPort,
): ConformanceCapturedRecoveryPort<LogPosition> => port
const _capturedCoversPort = (
  port: ConformanceCapturedRecoveryPort<LogPosition>,
): CapturedRecoveryPort => port

function hinted(access: UnmanagedHandleAccess, offset: () => number): UnmanagedHandleAccess {
  return { ...access, epoch: () => access.epoch() + offset() }
}

testGroupCryptoConformance({
  label: 'createGroupCrypto over a transactional UnmanagedHandleAccess',
  createGroup: async ({ size, id }) => {
    const group = await createRealGroup(size, `tx-crypto-conformance-${id}`)
    let hintOffset = 0
    const hosts = await Promise.all(
      group.members.map((member) =>
        createTransactionalAccess(member, createTransactionalStore(member.handle)),
      ),
    )
    const accesses = hosts.map((host) => hinted(host.access, () => hintOffset))
    return {
      setEpochHintOffset: (offset) => {
        hintOffset = offset
      },
      members: accesses.map((access, index) => {
        const member = group.members[index]
        if (member == null) throw new Error('missing member')
        return { did: member.identity.id, crypto: createGroupCrypto({ access }) }
      }),
      advance: async () => {
        const commit = await buildRealCommit(group, {})
        for (const access of accesses)
          await access.mutate((handle, persist) =>
            handle.processMessage({ message: commit, persist }),
          )
      },
      removeMember: async (index) => {
        const commit = await buildRealCommit(group, { removes: index })
        for (const [at, access] of accesses.entries()) {
          if (at === index) continue
          await access.mutate((handle, persist) =>
            handle.processMessage({ message: commit, persist }),
          )
        }
      },
    }
  },
})

testPendingGroupCryptoConformance({
  label: 'createGroupCrypto over a transactional UnmanagedHandleAccess',
  isStorageError: isAppFrameStorageError,
  createFixture: async (id) => {
    const group = await createRealGroup(1, `tx-pending-${id}`)
    const member = group.members[0]
    if (member == null) throw new Error('missing real group member')
    const store = createTransactionalStore(member.handle)
    let persistCalls = 0
    const counted = (host: TransactionalAccess) =>
      bindDurableClock(Reflect.get(host.pending, durableClockOf), {
        ...host.pending,
        persistOpened: async (state: Uint8Array, record: PendingAppFrame) => {
          persistCalls++
          await host.pending.persistOpened(state, record)
        },
      })
    const host = await createTransactionalAccess(member, store)
    let latestStore = store
    let latestHost = host
    const receiver = createGroupCrypto({ access: host.access, pending: counted(host) })
    const saveLive = async () => {
      const live = latestHost.live()
      await latestStore.save(
        latestStore.snapshot().revision,
        encodeClientState(live.state),
        live.ledgerTokens,
      )
    }
    return {
      frame: (_ciphertext, ref) => ({ ...ref, groupID: member.handle.groupID }),
      encode: (text: string) => encodeEventFrame({ prc: 'posted', data: { text } }),
      senderDID: group.committer.identity.id,
      sender: createGroupCrypto({
        access: testHandleAccess({
          handle: () => group.committer.handle,
          adopt: (next) => {
            group.committer.handle = next
          },
        }),
      }),
      receiver,
      restore: async () => {
        latestStore = await store.fork()
        latestHost = await createTransactionalAccess(member, latestStore)
        return createGroupCrypto({ access: latestHost.access, pending: counted(latestHost) })
      },
      prepareAppDrainAdoption: async () => {
        const commit = await buildRealCommit(group, {})
        const transition = digestAppliedCommit(commit)
        return {
          transition,
          adopt: async () => {
            const epoch = latestHost.access.epoch()
            await latestHost.access.mutate(
              (handle, persist) =>
                handle.processMessage({
                  message: commit,
                  persist: (current) => persist(current, { appDrainTransition: transition }),
                }),
              () => ({
                mutationID: crypto.randomUUID(),
                changes: {
                  putApplied: [
                    {
                      epoch,
                      digest: transition,
                      payloadDigest: transition,
                      sequenceID: asLogPosition(String(epoch)),
                      opID: null,
                      removed: false,
                    },
                  ],
                },
              }),
            )
          },
        }
      },
      failAbandonAfterFirstWrite: store.drain.failAfterFirstWrite,
      appDrainAdoptedCount: async () => store.drain.adoptedTransitionCount(),
      appDrainCursor: store.drain.cursor,
      failPersist: (yes: boolean) => {
        store.beforeWrite = yes
          ? () => {
              throw new Error('database unavailable')
            }
          : undefined
      },
      saveHandle: saveLive,
      // Every handle this host publishes is the one its stored row holds.
      liveContextOwned: () => {
        const stored = decodeClientState(store.snapshot().state)
        return (
          stored != null &&
          encodeClientState(stored).every(
            (byte, index) => byte === encodeClientState(host.live().state)[index],
          )
        )
      },
      liveState: () => encodeClientState(host.live().state),
      persistCalls: () => persistCalls,
      unnamedSender: () => {
        const live = host.live()
        const leafIndex = live
          .listMembers()
          .find((entry) => entry.id === group.committer.identity.id)?.leafIndex
        if (leafIndex == null) throw new Error('missing sender leaf')
        const node = live.state.ratchetTree[leafIndex * 2]
        if (
          node == null ||
          node.nodeType !== nodeTypes.leaf ||
          !('identity' in node.leaf.credential)
        )
          throw new Error('missing credential')
        const credential = node.leaf.credential
        const original = credential.identity
        // The working handle is restored from the row, so the row carries the damage too.
        credential.identity = new TextEncoder().encode('not-json-garbage')
        void saveLive()
        return () => {
          credential.identity = original
          void saveLive()
        }
      },
      advance: async () => {
        const commit = await buildRealCommit(group, {})
        await host.access.mutate((handle, persist) =>
          handle.processMessage({ message: commit, persist }),
        )
      },
    }
  },
})

for (const mode of ['real-mls', 'double'] as const)
  for (const obligated of [false, true]) {
    testGroupMLSConformance({
      obligated,
      createOwnAdmission: () => ownAdmissionFixture('transactional'),
      createReplacementAdmission: () => replacement(mode, true),
      createCapturedRecovery: () => createCapturedRealRecovery(true, mode),
      createBoundRecovery: async (binding, subject) => {
        const boundMode = mode
        const configured = new Set<UnmanagedHandleAccess>()
        const fixture = await createRealBoundRecovery(
          async (member) => {
            member.handle = await registryHandle({
              mode: boundMode,
              handle: member.handle,
              options: { resolveLedgerEntries: member.slot.resolve },
            })
            const store = createTransactionalStore(member.handle)
            const host = await createTransactionalAccess(member, store, {}, boundMode)
            configured.add(host.access)
            return { access: host.access, control: store.control }
          },
          { mode: boundMode, responderMode: subject === 'responder' ? boundMode : undefined },
          binding,
        )
        if (subject === 'responder') {
          expect(configured.has(fixture.responderAccess)).toBe(true)
          if (boundMode === 'double')
            expect(await fixture.responderHandle()).toBeInstanceOf(MemoryControlHandle)
        }
        return fixture
      },
      label: `createGroupMLS over ${mode} / transactional / obligated ${obligated}`,
      createGroup: async ({ size, id, obligated: requestedObligated }) => {
        const groupMode = portMode(mode, id)
        const group = await createPortGroup(groupMode, size, `tx-mls-conformance-${id}`)
        const configure = (access: UnmanagedHandleAccess) => {
          if (requestedObligated)
            bindAdmissionAccess(access, { mode: 'portable-obligated', lifecycleGeneration: 0 })
          return access
        }
        let hintOffset = 0
        const stores = group.members.map((member) => createTransactionalStore(member.handle))
        const hosts = await Promise.all(
          group.members.map((member, index) => {
            const store = stores[index]
            if (store == null) throw new Error('missing store')
            return createTransactionalAccess(member, store, {}, groupMode)
          }),
        )
        for (const host of hosts) configure(host.access)
        return {
          observeSubmission: (admission, close) => {
            bindRemovalLifecycle(admission, {
              captureCancel: () => () => {},
              close,
              prepare: async () => ({ remaining: 0 }),
              settled: () => {},
              retry: () => {},
            })
          },
          buildUnavailableCommit: () => buildPortUnavailableCommit(groupMode, group),
          readEvidence: (index) => {
            const store = stores[index]
            if (store === undefined) throw new Error('missing store')
            return store.readEvidence()
          },
          groupID: group.committer.handle.groupID,
          restartMember: async (index) => {
            const member = group.members[index]
            const store = stores[index]
            if (member == null || store == null) throw new Error('missing member')
            const restartedStore = await store.fork()
            const host = await createTransactionalAccess(member, restartedStore, {}, groupMode)
            configure(host.access)
            return {
              did: member.identity.id,
              mls: createGroupMLS({
                ...testGroupMLSDependencies(host.access, restartedStore.control),
                identity: member.identity,
                entrySlot: member.slot,
              }),
            }
          },
          otherGroupMember: async (index) => {
            const member = group.members[index]
            if (member == null) throw new Error('missing member')
            const other = await createPortGroup(groupMode, 1, `other-${id}`, [member.identity])
            const joined = other.members[0]
            if (joined == null) throw new Error('missing other member')
            const store = createTransactionalStore(joined.handle)
            const host = await createTransactionalAccess(joined, store, {}, groupMode)
            configure(host.access)
            if (groupMode === 'double') {
              expect(host.live()).toBeInstanceOf(MemoryControlHandle)
              await host.access.readControl(async ({ handle }) => {
                expect(handle).toBeInstanceOf(MemoryControlHandle)
              })
            }
            return {
              did: joined.identity.id,
              mls: createGroupMLS({
                ...testGroupMLSDependencies(host.access, store.control),
                identity: joined.identity,
                entrySlot: joined.slot,
              }),
            }
          },
          confirmationTag,
          buildRotation: async (index) => {
            const host = hosts[index]
            if (host == null) throw new Error('missing host')
            return await host.access.read((handle) => buildPortRotation(groupMode, handle))
          },
          pauseNextSave: (index, pause) => {
            const store = stores[index]
            if (store == null) throw new Error('missing store')
            store.beforeWrite = async () => {
              store.beforeWrite = undefined
              await pause()
            }
          },
          sealVerdictPayload: async ({ member: index, request, verdict }) => {
            const member = group.members[index]
            if (member == null) throw new Error('missing member')
            return await sealRealRecoveryVerdict(member, request, verdict)
          },
          setEpochHintOffset: (offset) => {
            hintOffset = offset
          },
          committerDID: group.committer.identity.id,
          members: group.members.map((member, index) => {
            const host = hosts[index]
            if (host == null) throw new Error('missing host')
            return {
              did: member.identity.id,
              mls: createGroupMLS({
                ...testGroupMLSDependencies(
                  configure(hinted(host.access, () => hintOffset)),
                  stores[index]?.control,
                ),
                identity: member.identity,
                entrySlot: member.slot,
              }),
            }
          }),
          buildCommit: async (options) => {
            const source = group.committer.handle
            const commit = await buildPortCommit(groupMode, group, options ?? {})
            return {
              commit,
              context: {
                senderDID: group.committer.identity.id,
                sealedEntries: await sealDeliveredEntries(source, [...group.bodies.values()]),
              },
            }
          },
          buildExternalCommit: async (params) =>
            await buildPortExternalCommit(groupMode, group, params),
        }
      },
    })
  }

for (const ownership of ['supplied', 'absent'] as const) {
  testForkRecoveryConformance({
    label: `real MLS / transactional / ownership ${ownership}`,
    createFixture: () =>
      createForkRecoveryRealFixture(true, { ownership, backgroundMaintenance: 'gated' }),
  })
}
