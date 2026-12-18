import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { createMemoryPeerStores } from '@kumiai/rpc-testing'
import { toB64, toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import { digestAppliedCommit } from '../src/classify.js'
import { encodeCommitFrame } from '../src/commit-frame.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { encodeLedgerEntries } from '../src/ledger-entries.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import {
  createMemoryGroupMLS,
  encodeMemoryCommit,
  memoryNextLineage,
} from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

const recoverySecret = new Uint8Array(32).fill(0x93)
const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
const hubAnchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
const chainID = deriveChainID(genesis.publicKey)
const topicID = deriveBoundTopicID({ chainID, tag: commitTopic(recoverySecret) })

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
})

const hubEpochSeed = ({ epoch, lineage }: { epoch: number; lineage: string }) =>
  fakeEpochSecret({ epoch, label: `fork/${lineage}` })

type ProofParams = { did: string; key: ReturnType<typeof hubKeyPairFromSeed> }
const proof = ({ did, key }: ProofParams) =>
  encodeSignedHubStatement(
    signHubStatement({
      secretKey: key.secretKey,
      statement: {
        kind: 'proof',
        audience: 'scripted-hub',
        requesterDID: did,
        chainID,
        node: deriveNodeID({ chainID, publicKey: key.publicKey }),
        issuedAt: Math.floor(Date.now() / 1000),
      },
    }),
  )

type BuildParams = {
  nonce: string
  epoch?: number
  external?: boolean
  removes?: Array<string>
  after?: Uint8Array
}

function pendingFrames() {
  const records = new Map<string, PendingAppFrame>()
  return {
    persistOpened: async (_state: Uint8Array, record: PendingAppFrame) => {
      records.set(record.frame.id, record)
    },
    list: async () => [...records.values()],
    complete: async (id: string) => {
      records.delete(id)
    },
  }
}

async function applyFixture({ durable = false }: { durable?: boolean } = {}) {
  const hub = new ScriptedRecoveryHub(genesis.publicKey)
  const mls = createMemoryGroupMLS({
    epoch: 1,
    localDID: 'bob',
    recoverySecret,
    hubAnchor,
    hubEpochSeed,
    members: ['alice', 'bob', 'carol'],
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    hubAnchor,
    hubEpochSeed: (epoch) => hubEpochSeed({ epoch, lineage: mls.snapshot().lineage }),
    ...(durable ? { pending: pendingFrames() } : {}),
  })
  const rootLineage = mls.snapshot().lineage
  const root = hubKeyPairFromSeed(hubEpochSeed({ epoch: 1, lineage: rootLineage }))
  const stores = createMemoryPeerStores()
  await stores.registrationStore.put(
    encodeSignedHubStatement(
      signHubStatement({
        secretKey: genesis.secretKey,
        statement: {
          kind: 'genesis',
          chainID,
          rootEpoch: 1,
          rootKey: root.publicKey,
          rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
          initialControllerKey: null,
          commitTag: commitTopic(recoverySecret),
          rendezvousTag: rendezvousTopic(recoverySecret),
        },
      }),
    ),
  )
  const failing = new Map<string, Error>()
  const attempts: Array<string> = []
  let afterFailure: () => void = () => {}
  const processCommit = mls.processCommit.bind(mls)
  mls.processCommit = async (params) => {
    const digest = digestAppliedCommit(params.commit)
    attempts.push(digest)
    const failure = failing.get(digest)
    if (failure != null) {
      afterFailure()
      throw failure
    }
    return await processCommit(params)
  }
  const member = makeMLSPeer({
    hub: hub.connection('bob'),
    localDID: 'bob',
    recoverySecret,
    options: {
      adoptionObligations: createAdoptionStore().port,
      registrationStore: stores.registrationStore,
      crypto,
      mls,
    },
  })
  cleanup.push(() => member.peer.dispose())
  await member.peer.resync()

  let expectedHead: string | null = null
  const build = async ({
    nonce,
    epoch = 1,
    external = false,
    removes = [],
    after,
  }: BuildParams) => {
    const parentLineage = after == null ? rootLineage : memoryNextLineage(rootLineage, after)
    const parentEpoch = after == null ? 1 : 2
    const parent = hubKeyPairFromSeed(hubEpochSeed({ epoch: parentEpoch, lineage: parentLineage }))
    const commit = encodeMemoryCommit({
      epoch,
      committerDID: 'alice',
      options: { nonce, external, removes },
    })
    const child = hubKeyPairFromSeed(
      hubEpochSeed({
        epoch: parentEpoch + 1,
        lineage: memoryNextLineage(parentLineage, commit),
      }),
    )
    const { sealed } = await createFakeCrypto({ epoch: parentEpoch }).sealEntries(
      encodeLedgerEntries({ entries: [], tokens: [] }),
    )
    const digest = digestAppliedCommit(commit)
    return {
      commit,
      digest,
      fail: (error: Error) => failing.set(digest, error),
      heal: () => failing.delete(digest),
      send: async () => {
        const published = await hub.publish({
          senderDID: 'alice',
          topicID,
          retain: 'log',
          publishID: nonce,
          expectedHead,
          proof: async () => toB64(proof({ did: 'alice', key: parent })),
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
          }),
          transition: {
            rotation: encodeSignedHubStatement(
              signHubStatement({
                secretKey: parent.secretKey,
                statement: {
                  kind: 'rotation',
                  chainID,
                  parent: deriveNodeID({ chainID, publicKey: parent.publicKey }),
                  epoch: parentEpoch + 1,
                  childKey: child.publicKey,
                  committerDID: 'alice',
                  commitTopic: topicID,
                  expectedHead,
                  publishID: nonce,
                  handover: null,
                },
              }),
            ),
            handover: null,
            delegation: null,
          },
        })
        expectedHead = published.sequenceID
      },
      adopt: async () => {
        for (const key of [parent, child])
          await hub.chain.prove({ proof: proof({ did: 'carol', key }) })
        const node = toB64U(deriveNodeID({ chainID, publicKey: child.publicKey }))
        const { nodes } = await hub.chain.info({ chainID: toB64U(chainID), nodes: [node] })
        expect(nodes?.[0]?.state).toBe('live')
      },
    }
  }
  return {
    hub,
    member,
    mls,
    attempts,
    build,
    onFailure: (callback: () => void) => {
      afterFailure = callback
    },
    seal: () => member.peer.protocol('chat').dispatch('chat/changed', { data: {} }),
    pending: async () => (await member.anchorStore.load())?.pending,
  }
}

test.each(['readable', 'unreadable'] as const)(
  'an unlanded throw does not block a different adopted commit or app sealing (epoch %s)',
  async (outcome) => {
    const f = await applyFixture()
    const lost = await f.build({ nonce: 'lost' })
    const winner = await f.build({ nonce: 'winner', removes: ['dave'] })
    const failure = new Error('store unavailable')
    lost.fail(failure)
    const readEpoch = f.mls.readEpoch.bind(f.mls)
    if (outcome === 'unreadable')
      f.onFailure(() => {
        f.mls.readEpoch = async () => {
          throw new Error('epoch unavailable')
        }
      })
    await lost.send()
    await expect.poll(() => f.attempts).toEqual([lost.digest])
    if (outcome === 'readable') {
      await f.seal()
      await expect(f.member.peer.resync()).rejects.toBe(failure)
    }
    await winner.send()
    await winner.adopt()
    f.onFailure(() => {})
    f.mls.readEpoch = readEpoch
    await f.member.peer.resync()
    expect(f.mls.epoch()).toBe(2)
    expect(f.attempts.at(-1)).toBe(winner.digest)
    expect(await f.pending()).toBeUndefined()
    await f.seal()
  },
)

test('a transient apply error leaves the lifecycle able to retry on its own timer', async () => {
  const f = await applyFixture()
  const commit = await f.build({ nonce: 'transient' })
  const failure = new Error('store unavailable')
  commit.fail(failure)
  await commit.send()
  await expect.poll(() => f.attempts).toHaveLength(1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  commit.heal()
  for (let step = 0; step < 40 && f.mls.epoch() === 1; step++)
    await vi.advanceTimersByTimeAsync(1000)
  expect(f.mls.epoch()).toBe(2)
  vi.useRealTimers()
  await f.seal()
})

test('a throw at an unchanged epoch number keeps its rotation unresolved', async () => {
  const f = await applyFixture()
  const ambiguous = await f.build({ nonce: 'ambiguous', epoch: 0, external: true })
  const winner = await f.build({ nonce: 'winner' })
  const failure = new Error('store unavailable')
  ambiguous.fail(failure)
  await ambiguous.send()
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  expect(await f.pending()).toMatchObject({
    advance: ambiguous.digest,
    epochBefore: 1,
    epochAfter: 1,
  })
  await winner.send()
  await winner.adopt()
  await expect(f.member.peer.resync()).rejects.toThrow('earlier anchor rotation is unresolved')
  expect(f.mls.epoch()).toBe(1)
})

test('a restart captures a thrown rotation that landed durably', async () => {
  const f = await applyFixture()
  const commit = await f.build({ nonce: 'landed', removes: ['carol'] })
  const failure = new Error('acknowledgement lost')
  commit.fail(failure)
  await commit.send()
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  expect(f.member.peer.anchorEpoch()).toBe(1)
  await f.member.peer.dispose()
  f.mls.adopt(commit.commit)
  const restarted = makeMLSPeer({
    hub: f.hub.connection('bob'),
    localDID: 'bob',
    recoverySecret,
    options: { restartOf: f.member },
  })
  cleanup.push(() => restarted.peer.dispose())
  await restarted.peer.resync()
  expect(restarted.peer.anchorEpoch()).toBe(2)
})

test('a commit thrown from a delivery is retried by the durable app pull', async () => {
  const f = await applyFixture({ durable: true })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const commit = await f.build({ nonce: 'idle' })
  commit.fail(new Error('store unavailable'))
  await commit.send()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.attempts).toEqual([commit.digest])
  commit.heal()
  for (let step = 0; step < 10 && f.mls.epoch() === 1; step++)
    await vi.advanceTimersByTimeAsync(1000)
  expect(f.mls.epoch()).toBe(2)
})

test('a throw after the epoch moved keeps its rotation until it can be captured', async () => {
  const f = await applyFixture()
  const moved = await f.build({ nonce: 'moved', removes: ['carol'] })
  moved.fail(new Error('store unavailable'))
  const rosterEntries = f.mls.rosterEntries.bind(f.mls)
  f.onFailure(() => {
    f.mls.adopt(moved.commit)
    f.mls.rosterEntries = async () => {
      throw new Error('roster unavailable')
    }
  })
  await moved.send()
  await expect.poll(() => f.attempts).toEqual([moved.digest])
  f.mls.rosterEntries = rosterEntries
  await moved.adopt()
  await f.member.peer.resync()
  const next = await f.build({ nonce: 'next', epoch: 2, after: moved.commit })
  await next.send()
  await f.member.peer.resync()
  expect(f.mls.epoch()).toBe(3)
  expect(f.member.peer.anchorEpoch()).toBe(2)
})
