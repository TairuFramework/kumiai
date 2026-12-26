import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { InvalidStatementError, StaleEpochError, SupersededError } from '@kumiai/hub-protocol'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import type { SecurityNotice } from '../src/adoption-types.js'
import type { CommitKind, JournalEntry } from '../src/commit.js'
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

function replayFixture(kind: CommitKind = 'ledger') {
  return appReplayFixture({ protocols: {}, handlers: {} }, kind)
}

async function appReplayFixture<Protocols extends Record<string, GroupProtocolDefinition>>(
  app: ReplayApp<Protocols>,
  kind: CommitKind = 'ledger',
) {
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
  const journal = createMemoryCommitJournal()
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
  const peer = createGroupPeer({
    ...stores,
    hub: {
      ...hub,
      chain: {
        ...chain,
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
      clear: async (publishID) => {
        settlement.push('journal')
        await journal.clear(publishID)
      },
    },
    recoveryJournal: createMemoryRecoveryJournal(),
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
      if (mls.epoch() === 1) mls.adopt(bytes)
      if (interruptAdoption) throw new Error('Adoption interrupted')
    },
    onSecurityNotice: (notice) => {
      notices.push(notice)
      if (notice.kind === 'forkDetected') forkNoticed.resolve()
    },
    onError: () => {},
  })
  cleanup.push(async () => {
    await peer.dispose()
    await peer.drained()
  })
  await peer.resync()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  refuse = async () => {
    throw new Error('Crash before publication')
  }
  await expect(
    peer.commit({
      build: async () => {
        const commit = mls.buildCommit([])
        return withFakeRotationSigner({
          parent: crypto,
          childEpoch: 2,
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
      },
    }),
  ).rejects.toThrow('Crash before publication')
  const original = await journal.get()
  if (original == null) throw new Error('Missing journal')
  attempts.length = 0
  proofs = 0
  order.length = 0
  return {
    order,
    settlement,
    notices,
    forkNoticed: forkNoticed.promise,
    failDutyClear: () => {
      failDutyClear = true
    },
    supersede: async () => {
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
        payload: new Uint8Array([71]),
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
      server.acceptScriptedTransition(request, '000000000001')
      const observer = server.connection('bob').chain
      if (observer == null) throw new Error('Missing observer chain')
      const proof = await crypto.signHubProof({
        audience: chain.audience,
        requesterDID: 'bob',
        chainID: rotation.chainID,
        issuedAt: Math.floor(Date.now() / 1000),
      })
      await observer.prove({
        proof: encodeSignedHubStatement(proof.signed),
      })
      const node = deriveNodeID({ chainID: rotation.chainID, publicKey: winner.publicKey })
      await observer.prove({
        proof: encodeSignedHubStatement(
          signHubStatement({
            secretKey: winner.secretKey,
            statement: {
              kind: 'proof',
              audience: chain.audience,
              requesterDID: 'bob',
              chainID: rotation.chainID,
              node,
              issuedAt: Math.floor(Date.now() / 1000),
            },
          }),
        ),
      })
      return toB64U(node)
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
  expect(f.order.slice(0, 9)).toEqual([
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
  expect(f.proofs).toBeGreaterThanOrEqual(4)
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
    expect(f.proofs).toBe(3 * (operation + 1))
    expect(f.order.slice(10 * operation)).toEqual([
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
  expect(f.proofs).toBe(0)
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
  expect(f.order.slice(0, 3)).toEqual(['publish', 'prove', 'publish'])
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
    expect(f.proofs).toBe(authenticated ? 1 : 0)
    await f.peer.replay()
    expect(f.attempts).toHaveLength(1)
    expect(f.proofs).toBe(authenticated ? 1 : 0)
  },
)

test('an anchored renewal that lost hands back no tokens', async () => {
  const f = await replayFixture('renew')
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
  expect(f.proofs).toBe(0)
  expect((await f.peer.replay()).lost).toBeUndefined()
  expect(f.attempts).toHaveLength(1)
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
