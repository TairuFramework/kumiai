import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  type HubKeyPair,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { InvalidStatementError, StaleEpochError, SupersededError } from '@kumiai/hub-protocol'
import type { HubChainInfo, HubPublishParams } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import type { SecurityNotice } from '../src/adoption-types.js'
import type { CommitJournalOutcome, CommitKind, JournalEntry } from '../src/commit.js'
import type { RecoveryEvent } from '../src/peer.js'
import { createGroupPeer } from '../src/peer.js'
import type { GroupPeerParams } from '../src/peer-types.js'
import type { GroupProtocolDefinition } from '../src/protocol.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import {
  createFakeCrypto,
  fakeEpochSecret,
  withFakeRotationSigner,
} from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { chat } from './fixtures/peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.useRealTimers()
})

type ReplayApp<Protocols extends Record<string, GroupProtocolDefinition>> = Pick<
  GroupPeerParams<Protocols>,
  'protocols' | 'handlers'
>

type HubNodeInfo = NonNullable<HubChainInfo['nodes']>[number]

type ReplayFixtureOptions = {
  kind?: CommitKind
  isFirst?: boolean
}

function replayFixture(options: ReplayFixtureOptions = {}) {
  return appReplayFixture({ protocols: {}, handlers: {} }, options)
}

async function appReplayFixture<Protocols extends Record<string, GroupProtocolDefinition>>(
  app: ReplayApp<Protocols>,
  { kind = 'ledger', isFirst = true }: ReplayFixtureOptions = {},
) {
  const base = isFirst ? 1 : 2
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const recoverySecret = new Uint8Array(32).fill(0x93)
  const hubAnchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice', hubAnchor })
  const mls = createMemoryGroupMLS({
    epoch: 1,
    localDID: 'alice',
    recoverySecret,
    hubAnchor,
    members: ['alice'],
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const stores = createMemoryPeerStores()
  await stores.registrationStore.put(
    encodeSignedHubStatement(
      signHubStatement({
        secretKey: genesis.secretKey,
        statement: {
          kind: 'genesis',
          chainID: deriveChainID(genesis.publicKey),
          rootEpoch: 1,
          rootKey: (await crypto.hubEpochKey()).publicKey,
          rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
          initialControllerKey: null,
          commitTag: commitTopic(recoverySecret),
          rendezvousTag: rendezvousTopic(recoverySecret),
        },
      }),
    ),
  )
  const server = new ScriptedRecoveryHub(genesis.publicKey)
  const hub = server.connection('alice')
  const chain = hub.chain
  if (chain == null) throw new Error('Missing chain')
  const asked: Array<string> = []
  let readmission: 'admitted' | 'refused' = 'admitted'
  const journal = createMemoryCommitJournal({
    readmit: async (entry) => {
      asked.push(entry.publishID)
      return readmission
    },
  })
  const outcomes: Array<CommitJournalOutcome> = []
  const recoveries: Array<RecoveryEvent> = []
  let readNode = (node: HubNodeInfo): HubNodeInfo => node
  const attempts: Array<HubPublishParams> = []
  let refuse: (request: HubPublishParams) => Promise<void> = async () => {}
  let proofs = 0
  const order: Array<string> = []
  let duplicatePage = false
  let echoUnaccepted = false
  let interruptAdoption = false
  let differentChild = false
  const settlement: Array<string> = []
  let failDutyClear = false
  const notices: Array<SecurityNotice> = []
  const forkNoticed = Promise.withResolvers<void>()
  const obligations = createAdoptionStore().port
  const appOutbox = createMemoryAppOutbox()
  const recoveryJournal = createMemoryRecoveryJournal()
  const start = () =>
    createGroupPeer({
      ...stores,
      hub: {
        ...hub,
        chain: {
          ...chain,
          info: async (request) => {
            const info = await chain.info(request)
            return { ...info, ...(info.nodes == null ? {} : { nodes: info.nodes.map(readNode) }) }
          },
          prove: async (request) => {
            proofs++
            order.push('prove')
            return chain.prove(request)
          },
        },
        fetchTopic: async (request) => {
          order.push('walk')
          const result = await hub.fetchTopic(request)
          if (duplicatePage && result.messages.length > 0)
            return { ...result, messages: [...result.messages, ...result.messages] }
          const attempt = attempts.at(-1)
          if (echoUnaccepted && attempt?.transition != null) {
            const rotation = decodeHubStatement(
              decodeSignedHubStatement(attempt.transition.rotation).statement,
            )
            if (rotation.kind !== 'rotation') throw new Error('Missing rotation')
            const sequenceID = '000000000001'
            return {
              ...result,
              head: sequenceID,
              oldest: sequenceID,
              messages: [
                {
                  topicID: attempt.topicID,
                  sequenceID,
                  senderDID: attempt.senderDID,
                  payload: attempt.payload,
                  nodeID: toB64U(rotation.parent),
                  transition: attempt.transition,
                },
              ],
            }
          }
          return result
        },
        publish: async (request) => {
          if (request.transition != null) {
            attempts.push(request)
            order.push('publish')
            await refuse(request)
          }
          return hub.publish(request)
        },
      },
      logSource: 'hub:refresh',
      crypto: {
        ...crypto,
        hubEpochKey: async () => {
          const key = await crypto.hubEpochKey()
          return differentChild
            ? { ...key, publicKey: hubKeyPairFromSeed(new Uint8Array(32).fill(71)).publicKey }
            : key
        },
      },
      mls,
      journal: {
        ...journal,
        clear: async (params) => {
          settlement.push('journal')
          await journal.clear(params)
          outcomes.push(params.outcome)
        },
      },
      recoveryJournal,
      adoptionObligations: {
        ...obligations,
        clear: async (publishID) => {
          settlement.push('duty')
          if (failDutyClear) {
            failDutyClear = false
            throw new Error('Duty clear interrupted')
          }
          await obligations.clear(publishID)
        },
      },
      appOutbox,
      appOutboxLimit: 128,
      localDID: 'alice',
      ...app,
      adoptJournalled: async (bytes) => {
        if (mls.epoch() === base) mls.adopt(bytes)
        if (interruptAdoption) throw new Error('Adoption interrupted')
      },
      onSecurityNotice: (notice) => {
        notices.push(notice)
        if (notice.kind === 'forkDetected') forkNoticed.resolve()
      },
      onRecovery: (event) => {
        recoveries.push(event)
      },
      onError: () => {},
    })
  let peer = start()
  const stop = async () => {
    await peer.dispose()
    await peer.drained()
  }
  cleanup.push(stop)
  await peer.resync()
  const build = async (tokens: Array<string> = []) => {
    const commit = mls.buildCommit(tokens)
    return withFakeRotationSigner({
      parent: crypto,
      childEpoch: mls.epoch() + 1,
      pending: {
        commit,
        journal: commit,
        tokens: [],
        bodies: ['opaque ledger body'],
        kind,
        hubWitness: { needsController: true },
        onAccepted: async () => {
          mls.adopt(commit)
        },
        onDiscarded: () => {},
      },
    })
  }
  if (!isFirst) await peer.commit({ build: () => build() })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  refuse = async () => {
    throw new Error('Crash before publication')
  }
  await expect(peer.commit({ build: () => build() })).rejects.toThrow('Crash before publication')
  const original = await journal.get()
  if (original == null) throw new Error('Missing journal')
  const stored = attempts.at(-1)
  if (stored == null) throw new Error('Missing publication')
  const proveChild = async (child: HubKeyPair) => {
    const observer = server.connection('bob').chain
    if (observer == null) throw new Error('Missing observer chain')
    const chainID = deriveChainID(genesis.publicKey)
    const proof = await crypto.signHubProof({
      audience: chain.audience,
      requesterDID: 'bob',
      chainID,
      issuedAt: Math.floor(Date.now() / 1000),
    })
    await observer.prove({ proof: encodeSignedHubStatement(proof.signed) })
    const node = deriveNodeID({ chainID, publicKey: child.publicKey })
    await observer.prove({
      proof: encodeSignedHubStatement(
        signHubStatement({
          secretKey: child.secretKey,
          statement: {
            kind: 'proof',
            audience: chain.audience,
            requesterDID: 'bob',
            chainID,
            node,
            issuedAt: Math.floor(Date.now() / 1000),
          },
        }),
      ),
    })
    return toB64U(node)
  }
  attempts.length = 0
  proofs = 0
  order.length = 0
  settlement.length = 0
  outcomes.length = 0
  return {
    asked,
    outcomes,
    recoveries,
    epoch: () => mls.epoch(),
    build,
    refuseStored: () => {
      readmission = 'refused'
    },
    admitStored: () => {
      readmission = 'admitted'
    },
    readNode: (read: typeof readNode) => {
      readNode = read
    },
    restart: async () => {
      await stop()
      peer = start()
      return peer
    },
    storedPayload: stored.payload,
    accept: () => hub.publish({ ...stored, proof: undefined }),
    proveOwn: () =>
      proveChild(
        hubKeyPairFromSeed(
          fakeEpochSecret({ epoch: base + 1, label: 'kumiai/hub-epoch-key/v1', length: 32 }),
        ),
      ),
    order,
    settlement,
    notices,
    forkNoticed: forkNoticed.promise,
    failDutyClear: () => {
      failDutyClear = true
    },
    supersede: async (isProved = true, logged?: Uint8Array) => {
      const transition = original.transition
      if (transition == null) throw new Error('Missing transition')
      const rotation = decodeHubStatement(decodeSignedHubStatement(transition.rotation).statement)
      if (rotation.kind !== 'rotation') throw new Error('Missing rotation')
      const winner = hubKeyPairFromSeed(new Uint8Array(32).fill(71))
      const parent = hubKeyPairFromSeed(
        fakeEpochSecret({ epoch: 1, label: 'kumiai/hub-epoch-key/v1', length: 32 }),
      )
      const request = {
        topicID: rotation.commitTopic,
        senderDID: 'alice',
        payload: logged ?? new Uint8Array([71]),
        retain: 'log' as const,
        expectedHead: rotation.expectedHead,
        publishID: 'winning-publication',
        transition: {
          rotation: encodeSignedHubStatement(
            signHubStatement({
              secretKey: parent.secretKey,
              statement: {
                ...rotation,
                childKey: winner.publicKey,
                publishID: 'winning-publication',
              },
            }),
          ),
          handover: null,
          delegation: null,
        },
      }
      if (logged == null) server.acceptScriptedTransition(request, '000000000001')
      else await hub.publish(request)
      if (!isProved) return
      return proveChild(winner)
    },
    peer,
    journal,
    original,
    attempts,
    hub,
    obligations,
    originalDuties: await obligations.list(),
    stores,
    appOutbox,
    interruptAdoption: () => {
      interruptAdoption = true
    },
    resumeAdoption: () => {
      interruptAdoption = false
    },
    differentChild: () => {
      differentChild = true
    },
    duplicatePage: () => {
      duplicatePage = true
    },
    echoUnaccepted: () => {
      echoUnaccepted = true
    },
    get proofs() {
      return proofs
    },
    refuse: (callback: (request: HubPublishParams) => Promise<void>) => {
      refuse = callback
    },
  }
}

async function expectNextReplayInstalls(f: Awaited<ReturnType<typeof replayFixture>>) {
  f.readNode((node) => node)
  expect((await f.peer.replay()).lost).toBeUndefined()
  expect(f.asked).toEqual([f.original.publishID])
  exactReplay(f.attempts, f.original)
  expect(await f.journal.get()).toBeNull()
  expect(f.epoch()).toBe(f.original.epoch + 1)
}

function exactReplay(attempts: Array<HubPublishParams>, original: JournalEntry) {
  for (const attempt of attempts) {
    expect(attempt.payload).toEqual(attempts[0]?.payload)
    expect(attempt.publishID).toBe(original.publishID)
    expect(attempt.expectedHead).toBe(original.expectedHead)
    expect(attempt.transition).toEqual(original.transition)
  }
}

test('an app entry queued after an already-installed replay is delivered', async () => {
  const f = await appReplayFixture({
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/echo': () => ({}) },
    },
  })
  f.refuse(async () => {})
  f.interruptAdoption()
  await expect(f.peer.replay()).rejects.toThrow('Adoption interrupted')
  f.resumeAdoption()
  await f.peer.replay()
  expect(await f.journal.get()).toBeNull()
  await f.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after' } })
  expect(await f.appOutbox.list()).toHaveLength(1)
  for (let pass = 0; pass < 50 && (await f.appOutbox.list()).length > 0; pass++)
    await vi.advanceTimersByTimeAsync(1000)
  expect(await f.appOutbox.list()).toHaveLength(0)
})

test('stale replay republishes before walking with a local three-round refresh budget', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    if (f.attempts.length <= 3) throw new StaleEpochError()
  })
  await f.peer.replay()
  expect(f.attempts).toHaveLength(4)
  expect(f.order.slice(0, 10)).toEqual([
    'prove',
    'publish',
    'prove',
    'publish',
    'walk',
    'prove',
    'publish',
    'walk',
    'prove',
    'publish',
  ])
  expect(f.proofs).toBeGreaterThanOrEqual(5)
  exactReplay(f.attempts, f.original)
  expect(await f.journal.get()).toBeNull()
})

test('exhausted replay throws the typed refusal and retains the exact journal on each operation', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    throw new StaleEpochError()
  })
  for (let operation = 0; operation < 2; operation++) {
    await expect(f.peer.replay()).rejects.toBeInstanceOf(StaleEpochError)
    expect(f.attempts).toHaveLength(4 * (operation + 1))
    expect(f.proofs).toBe(4 * (operation + 1))
    expect(f.order.slice(11 * operation)).toEqual([
      'prove',
      'publish',
      'prove',
      'publish',
      'walk',
      'prove',
      'publish',
      'walk',
      'prove',
      'publish',
      'walk',
    ])
    expect(await f.journal.get()).toEqual(f.original)
    expect(await f.obligations.list()).toEqual(f.originalDuties)
    expect(f.originalDuties).toHaveLength(1)
  }
  exactReplay(f.attempts, f.original)
})

test('blocked replay returns its typed host error without refresh or journal clearance', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    throw new InvalidStatementError()
  })
  await expect(f.peer.replay()).rejects.toBeInstanceOf(InvalidStatementError)
  expect(f.attempts).toHaveLength(1)
  expect(f.proofs).toBe(1)
  expect(await f.journal.get()).toEqual(f.original)
})

test('an exact accepted commit is authenticated by republishing before any walk', async () => {
  const f = await replayFixture()
  let accepted: string | undefined
  f.refuse(async (request) => {
    if (f.attempts.length > 1) return
    accepted = (await f.hub.publish(request)).sequenceID
    throw new StaleEpochError()
  })
  await f.peer.replay()
  expect(f.attempts).toHaveLength(2)
  expect(f.order.slice(0, 4)).toEqual(['prove', 'publish', 'prove', 'publish'])
  exactReplay(f.attempts, f.original)
  expect(accepted).toBeDefined()
  expect(await f.journal.get()).toBeNull()
})

test.each([false, true])(
  'superseded replay settles lost intent with authenticated winner %s',
  async (authenticated) => {
    const f = await replayFixture()
    f.refuse(async () => {
      if (!authenticated) throw new SupersededError()
    })
    const winner = authenticated ? await f.supersede() : undefined
    const result = await f.peer.replay()
    expect(await f.journal.get()).toBeNull()
    expect(await f.obligations.list()).toEqual([])
    expect(f.settlement).toEqual(['journal', 'duty'])
    if (authenticated) {
      await f.forkNoticed
      expect(f.notices).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'forkDetected',
            parentNodeID: f.originalDuties[0]?.parentNodeID,
            childNodeID: f.originalDuties[0]?.childNodeID,
            adoptedChildNodeID: winner,
          }),
          expect.objectContaining({
            kind: 'superseded',
            nodeID: f.originalDuties[0]?.parentNodeID,
          }),
        ]),
      )
    }
    expect(result.lost).toEqual({
      kind: 'ledger',
      tokens: f.original.bodies,
      journal: f.original.journal,
    })
    expect(f.attempts).toHaveLength(1)
    expect(f.proofs).toBe(1)
    await f.peer.replay()
    expect(f.attempts).toHaveLength(1)
    expect(f.proofs).toBe(1)
  },
)

test('an anchored renewal that lost hands back no tokens', async () => {
  const f = await replayFixture({ kind: 'renew' })
  f.refuse(async () => {
    throw new SupersededError()
  })
  expect(f.original.bodies).toHaveLength(1)
  expect(await f.peer.replay()).toEqual({
    lost: { kind: 'renew', journal: f.original.journal },
  })
  expect(await f.journal.get()).toBeNull()
})

test('superseded replay retains lost journal and bodies when post-clear duty reconciliation fails', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    throw new SupersededError()
  })
  f.failDutyClear()
  await expect(f.peer.replay()).rejects.toThrow('Duty clear interrupted')
  expect(await f.journal.get()).toBeNull()
  expect(await f.obligations.list()).toEqual(f.originalDuties)
  expect(f.original.bodies).toEqual(['opaque ledger body'])
  expect(f.original.journal.length).toBeGreaterThan(0)
  const result = await f.peer.replay()
  expect(result.lost).toEqual({
    kind: 'ledger',
    tokens: f.original.bodies,
    journal: f.original.journal,
  })
  await f.peer.reconcileAdoptions()
  expect(await f.obligations.list()).toEqual([])
  expect(f.settlement).toEqual(['journal', 'duty', 'duty'])
  expect(f.attempts).toHaveLength(1)
  expect(f.proofs).toBe(1)
  expect((await f.peer.replay()).lost).toBeUndefined()
  expect(f.attempts).toHaveLength(1)
})

test.each(['admitted', 'refused'] as const)(
  'a parent whose head did not move asks before publishing (%s)',
  async (verdict) => {
    const f = await replayFixture({ isFirst: false })
    expect(f.original.expectedHead).not.toBeNull()
    f.refuse(async () => {})
    if (verdict === 'refused') f.refuseStored()
    const { lost } = await f.peer.replay()
    expect(f.asked).toEqual([f.original.publishID])
    expect(await f.journal.get()).toBeNull()
    if (verdict === 'admitted') {
      expect(lost).toBeUndefined()
      expect(f.attempts).toHaveLength(1)
      exactReplay(f.attempts, f.original)
      expect(f.epoch()).toBe(3)
      return
    }
    expect(lost).toEqual({ kind: 'ledger', journal: f.original.journal, refused: true })
    expect(f.attempts).toEqual([])
    expect(f.outcomes).toEqual(['refused'])
    expect(f.settlement).toEqual(['journal'])
    expect(await f.obligations.list()).toEqual(f.originalDuties)
    expect(await f.journal.listRefused()).toEqual([{ ...f.original, refused: true }])
    expect(f.epoch()).toBe(2)
  },
)

test('an accepted rotation whose child nobody has proved is settled without asking', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.refuseStored()
  await f.accept()
  expect((await f.peer.replay()).lost).toBeUndefined()
  expect(f.asked).toEqual([])
  expect(f.attempts).toHaveLength(1)
  expect(await f.journal.get()).toBeNull()
  expect(f.epoch()).toBe(2)
})

test('another rotation at the same parent is lost without asking', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.refuseStored()
  await f.supersede(false)
  expect((await f.peer.replay()).lost).toEqual({
    kind: 'ledger',
    tokens: f.original.bodies,
    journal: f.original.journal,
  })
  expect(f.asked).toEqual([])
  expect(f.outcomes).toEqual(['lost'])
  expect(f.epoch()).toBe(1)
})

test.each(['its own', 'another'] as const)(
  'a parent that is no longer live is settled without asking (%s rotation)',
  async (rotation) => {
    const f = await replayFixture()
    f.refuse(async () => {})
    f.refuseStored()
    if (rotation === 'another') await f.supersede()
    else {
      await f.accept()
      await f.proveOwn()
    }
    const { lost } = await f.peer.replay()
    expect(lost?.kind).toBe(rotation === 'another' ? 'ledger' : undefined)
    expect(f.asked).toEqual([])
    expect(await f.journal.get()).toBeNull()
    expect(f.epoch()).toBe(rotation === 'another' ? 1 : 2)
  },
)

test.each([true, false])(
  'a missing head is read again after a proof (first commit: %s)',
  async (isFirst) => {
    const f = await replayFixture({ isFirst })
    f.refuse(async () => {})
    f.readNode((node) => (f.proofs === 0 ? { ...node, head: null } : node))
    expect((await f.peer.replay()).lost).toBeUndefined()
    expect(f.order.slice(0, 2)).toEqual(['prove', 'publish'])
    expect(f.asked).toHaveLength(1)
    expect(await f.journal.get()).toBeNull()
  },
)

test('a known head that stays missing keeps the stored commit', async () => {
  const f = await replayFixture({ isFirst: false })
  f.refuse(async () => {})
  f.readNode((node) => ({ ...node, head: null }))
  await expect(f.peer.replay()).rejects.toMatchObject({
    name: 'HubActivationError',
    category: 'unavailable',
    message: expect.stringContaining('Installed node head is unknown'),
    isTemporary: true,
  })
  expect(f.proofs).toBe(1)
  expect(f.asked).toEqual([])
  expect(f.attempts).toEqual([])
  expect(await f.journal.get()).toEqual(f.original)
  expect(await f.obligations.list()).toEqual(f.originalDuties)
  await expectNextReplayInstalls(f)
})

test('an unknown parent keeps the stored commit', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.readNode((node) => ({ ...node, state: null, head: null }))
  await expect(f.peer.replay()).rejects.toMatchObject({
    name: 'HubActivationError',
    category: 'unavailable',
    message: expect.stringContaining('Installed node is unknown'),
    isTemporary: true,
  })
  expect(f.asked).toEqual([])
  expect(f.attempts).toEqual([])
  expect(await f.journal.get()).toEqual(f.original)
  expect(await f.obligations.list()).toEqual(f.originalDuties)
  await expectNextReplayInstalls(f)
})

test('the host is asked once while the replay refreshes its proof', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    if (f.attempts.length <= 3) throw new StaleEpochError()
  })
  await f.peer.replay()
  expect(f.attempts).toHaveLength(4)
  expect(f.asked).toHaveLength(1)
  expect(await f.journal.get()).toBeNull()
})

test.each([
  { isProved: false, isRestarted: false },
  { isProved: true, isRestarted: false },
  { isProved: false, isRestarted: true },
  { isProved: true, isRestarted: true },
])(
  'a refused rotation that arrives late is applied (proved: $isProved, restarted: $isRestarted)',
  async ({ isProved, isRestarted }) => {
    const f = await replayFixture()
    f.refuse(async () => {})
    f.refuseStored()
    expect((await f.peer.replay()).lost).toMatchObject({ refused: true })
    expect(await f.journal.listRefused()).toEqual([{ ...f.original, refused: true }])
    const peer = isRestarted ? await f.restart() : f.peer
    await peer.resync()
    await f.accept()
    if (isProved) await f.proveOwn()
    await peer.resync()
    expect(f.epoch()).toBe(2)
    expect(await f.journal.get()).toBeNull()
    expect(await f.journal.listRefused()).toEqual([])
    expect(f.recoveries).toEqual([])
    expect(f.attempts).toEqual([])
    expect(f.asked).toEqual([f.original.publishID])
    expect(f.outcomes).toEqual(['refused', 'installed'])
    expect(await f.obligations.list()).toEqual(isProved ? [] : f.originalDuties)
    expect(await peer.commit({ build: () => f.build() })).toEqual({})
    expect(f.epoch()).toBe(3)
    expect(f.notices.filter(({ kind }) => kind !== 'controllerAdoptionPending')).toEqual([])
  },
)

test('a refused rotation keeps its duty without a notice or a pending adoption', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.refuseStored()
  await f.peer.replay()
  expect(await f.peer.reconcileAdoptions()).toEqual({ state: 'ready', pending: 0 })
  expect(await f.obligations.list()).toEqual(f.originalDuties)
  expect(f.notices).toEqual([])
  expect(await f.peer.commit({ build: () => f.build(['next']) })).toEqual({})
  expect(f.epoch()).toBe(2)
  expect(f.outcomes).toEqual(['refused', 'installed'])
  expect((await f.peer.reconcileAdoptions()).pending).toBe(2)
})

test('another rotation of the same commit does not apply a refused one', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.refuseStored()
  await f.peer.replay()
  await f.supersede(true, f.storedPayload)
  await f.peer.resync()
  expect(f.epoch()).toBe(1)
  expect(await f.journal.get()).toBeNull()
  expect(await f.journal.listRefused()).toHaveLength(1)
})

test('a stored rotation is lost to a refused one that arrives late', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.refuseStored()
  await f.peer.replay()
  f.refuse(async () => {
    throw new Error('No answer from the hub')
  })
  await expect(f.peer.commit({ build: () => f.build(['next']) })).rejects.toThrow('No answer')
  const next = await f.journal.get()
  expect(next?.publishID).not.toBe(f.original.publishID)
  f.admitStored()
  f.refuse(async () => {
    if ((await f.journal.listRefused()).length > 0) await f.accept()
    throw new StaleEpochError()
  })
  const { lost } = await f.peer.replay()
  expect(lost).toEqual({ kind: 'ledger', tokens: next?.bodies, journal: next?.journal })
  expect(f.epoch()).toBe(2)
  expect(await f.journal.get()).toBeNull()
  expect(await f.journal.listRefused()).toEqual([])
  expect(f.outcomes).toEqual(['refused', 'lost', 'installed', 'lost'])
  expect(f.recoveries).toEqual([])
})

test('matching fetch bytes without acceptance evidence leave a refused rotation unapplied', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    throw new StaleEpochError()
  })
  await expect(f.peer.replay()).rejects.toBeInstanceOf(StaleEpochError)
  f.refuseStored()
  await f.peer.replay()
  f.echoUnaccepted()
  await f.peer.resync()
  expect(f.epoch()).toBe(1)
  expect(await f.journal.get()).toBeNull()
  expect(await f.journal.listRefused()).toHaveLength(1)
})

test('refresh preserves forward-page validation for accepted journal frames', async () => {
  const f = await replayFixture()
  f.duplicatePage()
  f.refuse(async (request) => {
    if (f.attempts.length === 1) await f.hub.publish(request)
    throw new StaleEpochError()
  })
  await expect(f.peer.replay()).rejects.toThrow('hub returned non-increasing log positions')
  expect(await f.journal.get()).toEqual(f.original)
})

test('matching fetch bytes without acceptance evidence leave the journal unaccepted', async () => {
  const f = await replayFixture()
  f.echoUnaccepted()
  f.refuse(async () => {
    throw new StaleEpochError()
  })
  await expect(f.peer.replay()).rejects.toBeInstanceOf(StaleEpochError)
  expect(f.attempts).toHaveLength(4)
  expect(await f.journal.get()).toEqual(f.original)
  expect(await f.obligations.list()).toEqual(f.originalDuties)
})

test('a same-epoch different child cannot bypass anchor rotation during accepted replay', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.interruptAdoption()
  await expect(f.peer.replay()).rejects.toThrow('Adoption interrupted')
  const accepted = await f.journal.get()
  expect(accepted?.acceptedAs).toBeDefined()
  expect((await f.stores.anchorStore.load())?.pending).toBeUndefined()
  f.differentChild()
  await expect(f.peer.replay()).rejects.toThrow('Adoption interrupted')
  expect((await f.stores.anchorStore.load())?.pending).toMatchObject({
    epochBefore: 2,
    epochAfter: 2,
  })
  expect(await f.journal.get()).toEqual(accepted)
})

test('an anchored accepted replay checks the installed child before avoiding another advance', async () => {
  const f = await replayFixture()
  f.refuse(async () => {})
  f.interruptAdoption()
  await expect(f.peer.replay()).rejects.toThrow('Adoption interrupted')
  const accepted = await f.journal.get()
  expect(accepted?.acceptedAs).toBeDefined()
  await expect(f.peer.replay()).rejects.toThrow('Adoption interrupted')
  expect((await f.stores.anchorStore.load())?.pending).toBeUndefined()
  expect(await f.journal.get()).toEqual(accepted)
  f.differentChild()
  await expect(f.peer.replay()).rejects.toThrow('Adoption interrupted')
  expect((await f.stores.anchorStore.load())?.pending).toMatchObject({
    epochBefore: 2,
    epochAfter: 2,
  })
  expect(await f.journal.get()).toEqual(accepted)
})
