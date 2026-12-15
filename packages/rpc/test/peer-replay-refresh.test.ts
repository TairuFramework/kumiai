import {
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { InvalidStatementError, StaleEpochError, SupersededError } from '@kumiai/hub-protocol'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import type { JournalEntry } from '../src/commit.js'
import { createGroupPeer } from '../src/peer.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { createFakeCrypto, withFakeRotationSigner } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.useRealTimers()
})

async function replayFixture() {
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
  const obligations = createAdoptionStore().port
  const peer = createGroupPeer({
    ...stores,
    hub: {
      ...hub,
      chain: {
        ...chain,
        prove: async (request) => {
          proofs++
          return chain.prove(request)
        },
      },
      publish: async (request) => {
        if (request.transition != null) {
          attempts.push(request)
          await refuse(request)
        }
        return hub.publish(request)
      },
    },
    logSource: 'hub:refresh',
    crypto,
    mls,
    journal,
    recoveryJournal: createMemoryRecoveryJournal(),
    adoptionObligations: obligations,
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    localDID: 'alice',
    protocols: {},
    handlers: {},
    adoptJournalled: async (bytes) => {
      if (mls.epoch() === 1) mls.adopt(bytes)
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
            bodies: [],
            kind: 'ledger',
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
  return {
    peer,
    journal,
    original,
    attempts,
    hub,
    obligations,
    originalDuties: await obligations.list(),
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
    expect(attempt.publishID).toBe(original.publishID)
    expect(attempt.expectedHead).toBe(original.expectedHead)
    expect(attempt.transition).toEqual(original.transition)
  }
}

test('stale replay uses a local three-round refresh budget', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    if (f.attempts.length <= 3) throw new StaleEpochError()
  })
  await f.peer.replay()
  expect(f.attempts).toHaveLength(4)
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

test('an exact accepted commit found during refresh wins over another publication refusal', async () => {
  const f = await replayFixture()
  let accepted: string | undefined
  f.refuse(async (request) => {
    if (f.attempts.length > 1) throw new InvalidStatementError()
    accepted = (await f.hub.publish(request)).sequenceID
    throw new StaleEpochError()
  })
  await f.peer.replay()
  expect(f.attempts).toHaveLength(1)
  expect(accepted).toBeDefined()
  expect(await f.journal.get()).toBeNull()
})

test('superseded replay preserves the original caller refusal and journal before duty reconciliation', async () => {
  const f = await replayFixture()
  f.refuse(async () => {
    throw new SupersededError()
  })
  await expect(f.peer.replay()).rejects.toBeInstanceOf(SupersededError)
  expect(f.attempts).toHaveLength(1)
  expect(f.proofs).toBe(0)
  expect(await f.journal.get()).toEqual(f.original)
  expect(await f.obligations.list()).toEqual(f.originalDuties)
})
