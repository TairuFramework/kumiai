import { setTimeout as nativeDelay } from 'node:timers/promises'
import {
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { hubErrorFromCode } from '@kumiai/hub-protocol'
import {
  controlRecoveryClock,
  createMemoryPeerStores,
  createMemoryRecoveryJournal,
  drainUntil,
  FakeHub,
} from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, onTestFinished, test, vi } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent } from '../src/peer.js'
import { RecoveryConsistencyError } from '../src/recovery-publication.js'
import { RecoveryRecordError } from '../src/recovery-record.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { publishCommit } from './fixtures/commits.js'
import { chainInfo, delegatedPeers } from './fixtures/delegated-recovery.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

async function blockedPeer(source: 'record' | 'intent' | 'consistency', anchored = true) {
  controlRecoveryClock()
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const hub = anchored ? new ScriptedRecoveryHub(genesis.publicKey) : new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x93)
  const journal = createMemoryRecoveryJournal()
  let blocked = true
  let publishID = 'broken'
  const events: Array<RecoveryEvent> = []
  const get = vi.spyOn(journal, 'get').mockImplementation(async () => {
    if (!blocked || source === 'intent') return null
    if (source === 'consistency')
      throw new RecoveryConsistencyError({
        publishID,
        child: 'child',
        cause: new Error('conflict'),
      })
    return {
      publishID,
      identity: new Uint8Array(32),
      content: new Uint8Array([99]),
      position: null,
      fingerprint: null,
      abandoned: false,
    }
  })
  vi.spyOn(journal, 'getIntent').mockImplementation(async () => {
    if (blocked && source === 'intent')
      throw new RecoveryRecordError({ publishID: null, cause: new Error('intent') })
    return null
  })
  const hubAnchor = anchored
    ? {
        genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey,
        initialControllerKey: null,
      }
    : null
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice', hubAnchor })
  const mls = createMemoryGroupMLS({
    epoch: 1,
    localDID: 'alice',
    recoverySecret,
    hubAnchor,
    members: ['alice', 'bob'],
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const stores = createMemoryPeerStores()
  if (anchored)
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
  const alice = makeMLSPeer({
    hub: hub instanceof ScriptedRecoveryHub ? hub.connection('alice') : hub,
    localDID: 'alice',
    recoverySecret,
    options: {
      adoptionObligations: createAdoptionStore().port,
      registrationStore: stores.registrationStore,
      recoveryJournal: journal,
      crypto,
      mls,
      runtime: createRuntime({ monotonicNow: () => Date.now() }),
      recovery: { timeoutMs: 10, deadlineMs: 100 },
      onRecovery: (event) => {
        events.push(event)
      },
    },
  })
  onTestFinished(() => alice.peer.dispose())
  const asked = vi.spyOn(alice.mls, 'createRecoveryRequest')
  await drainUntil({
    done: () => events.length === 1,
    description: 'startup block notice',
    timeoutMs: 2000,
  })
  await alice.peer.replay()
  const requestHeal = async () => {
    if (!anchored) {
      await publishCommit({ hub, senderDID: 'bob', recoverySecret, epoch: 5 })
      await alice.peer.resync()
      return
    }
    let settled = false
    void alice.peer
      .recover()
      .catch(() => {})
      .finally(() => {
        settled = true
      })
    await drainUntil({
      done: () => settled || asked.mock.calls.length > 0,
      description: 'requested recovery reaches block or request',
    })
  }
  return {
    alice,
    events,
    asked,
    get,
    requestHeal,
    repair: () => {
      blocked = false
    },
    block: (id = 'broken') => {
      blocked = true
      publishID = id
    },
  }
}

test.each(['record', 'intent', 'consistency'] as const)(
  'a requested heal survives a %s block and resumes after replay',
  async (source) => {
    const s = await blockedPeer(source)
    await s.requestHeal()
    await vi.advanceTimersByTimeAsync(5000)
    expect(s.asked).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    s.repair()
    await s.alice.peer.replay()
    await drainUntil({
      done: () => s.asked.mock.calls.length > 0,
      description: 'resumed heal',
      timeoutMs: 2000,
    })
  },
)

test.each(['record', 'intent', 'consistency'] as const)(
  'a %s block without a requested heal reports once and stays idle after repair',
  async (source) => {
    const s = await blockedPeer(source)
    for (let i = 0; i < 5; i++) await s.alice.peer.replay()
    expect(s.events).toHaveLength(1)
    expect(s.events[0]).toMatchObject({ phase: 'failed', reason: 'error', trigger: 'automatic' })
    expect(s.get.mock.calls.length).toBeGreaterThan(4)
    s.repair()
    await s.alice.peer.replay()
    await vi.advanceTimersByTimeAsync(5000)
    expect(s.asked).not.toHaveBeenCalled()
    if (source !== 'intent') {
      s.block()
      await s.alice.peer.replay()
      expect(s.events).toHaveLength(2)
      s.block('other')
      await s.alice.peer.replay()
      expect(s.events).toHaveLength(3)
    }
  },
)

test.each(['record', 'intent', 'consistency'] as const)(
  'consumer recovery during a %s block preserves a pending automatic heal',
  async (source) => {
    const s = await blockedPeer(source)
    await s.requestHeal()
    await expect(s.alice.peer.recover()).rejects.toThrow()
    s.repair()
    await s.alice.peer.replay()
    await drainUntil({
      done: () => s.asked.mock.calls.length > 0,
      description: 'heal after consumer failure',
      timeoutMs: 2000,
    })
  },
)

test('a block discovered by an automatic attempt retains the heal and reports only its failure', async () => {
  const s = await blockedPeer('record')
  s.repair()
  await s.alice.peer.replay()
  let reads = 0
  s.get.mockImplementation(async () => {
    reads++
    if (reads === 1) return null
    throw new RecoveryRecordError({ publishID: 'attempt', cause: new Error('malformed') })
  })
  await s.requestHeal()
  await drainUntil({
    done: () => s.events.some((e) => e.phase === 'started'),
    description: 'attempt starts',
  })
  await drainUntil({
    done: () => s.events.filter((e) => e.phase === 'failed').length === 2,
    description: 'blocked attempt fails',
  })
  s.get.mockResolvedValue(null)
  await s.alice.peer.replay()
  await drainUntil({
    done: () => s.asked.mock.calls.length > 0,
    description: 'attempt resumes',
    timeoutMs: 2000,
  })
})

test('a requested heal resumes after replay in a group without a hub anchor', async () => {
  const s = await blockedPeer('record', false)
  await s.requestHeal()
  s.repair()
  await s.alice.peer.replay()
  await drainUntil({
    done: () => s.asked.mock.calls.length > 0,
    description: 'unanchored heal',
    timeoutMs: 2000,
  })
})

test.each(['replay', 'recover'] as const)(
  'a scheduled retry survives a block found through %s',
  async (operation) => {
    const s = await blockedPeer('record')
    s.repair()
    await s.alice.peer.replay()
    await s.requestHeal()
    await drainUntil({
      done: () => s.asked.mock.calls.length > 0,
      description: 'first recovery request',
    })
    await vi.advanceTimersByTimeAsync(200)
    await drainUntil({
      done: () =>
        s.events.some((event) => event.phase === 'failed' && event.reason === 'no-responder'),
      description: 'scheduled recovery retry',
    })
    expect(vi.getTimerCount()).toBe(1)
    const requests = s.asked.mock.calls.length
    s.block()
    if (operation === 'recover') await expect(s.alice.peer.recover()).rejects.toThrow()
    else await s.alice.peer.replay()
    expect(vi.getTimerCount()).toBe(0)
    s.repair()
    await s.alice.peer.replay()
    await drainUntil({
      done: () => s.asked.mock.calls.length > requests,
      description: 'retry resumes after repair',
      timeoutMs: 2000,
    })
  },
)

test.each([true, false])(
  'a consumer publication block requests recovery after repair with a pending heal: %s',
  async (pendingHeal) => {
    const s = await delegatedPeers()
    await s.alice.peer.replay()
    if (pendingHeal) {
      const get = vi
        .spyOn(s.alice.recoveryJournal, 'get')
        .mockRejectedValue(
          new RecoveryRecordError({ publishID: 'broken', cause: new Error('malformed') }),
        )
      await s.alice.peer.replay()
      await publishCommit({
        hub: s.hub,
        senderDID: 'bob',
        recoverySecret: new Uint8Array(32).fill(0x93),
        epoch: 5,
      })
      await s.alice.peer.resync()
      get.mockRestore()
    }
    const invalid = () => {
      const error = hubErrorFromCode({
        code: 'HUB_INVALID_STATEMENT',
        message: 'Invalid statement',
      })
      if (error == null) throw new Error('Missing invalid statement error')
      return error
    }
    s.publications.push(invalid(), invalid())
    for (let i = 0; i < 2; i++) {
      s.lookups.push(({ nodes = [] }) =>
        chainInfo(
          nodes.map((nodeID) => ({ nodeID, state: 'live', adoptedChild: null, head: null })),
        ),
      )
    }
    await expect(s.finish()).rejects.toBeInstanceOf(RecoveryConsistencyError)
    expect(s.published).toHaveLength(2)
    expect(vi.getTimerCount()).toBe(0)
    const requests = s.requests.length
    const record = s.alice.recoveryJournal.record()
    if (record == null) throw new Error('Missing blocked publication')
    await s.alice.recoveryJournal.clear(record.publishID)
    s.setReply(false)
    await s.alice.peer.replay()
    await drainUntil({
      done: () => s.requests.length > requests,
      description: 'recovery resumes after publication repair',
      timeoutMs: 2000,
    })
  },
)

test.each([
  {
    verdict: 'confirmed',
    name: 'replay during confirmed confirmation leaves the live attempt in control of its intent',
  },
  {
    verdict: 'silent',
    name: 'replay during silent confirmation leaves the live attempt in control of its intent',
  },
] as const)('$name', async ({ verdict }) => {
  const s = await delegatedPeers()
  await s.alice.peer.replay()
  s.lookups.push(({ nodes = [] }) =>
    chainInfo(nodes.map((nodeID) => ({ nodeID, state: 'live', adoptedChild: null, head: null }))),
  )
  s.publications.push('0010')
  if (verdict === 'confirmed') s.verdicts.push('confirmed')
  const publish = s.hub.publish.bind(s.hub)
  const reads = vi.spyOn(s.alice.recoveryJournal, 'getIntent')
  let replayed = false
  s.hub.publish = async (params) => {
    if (
      !replayed &&
      params.senderDID === 'alice' &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest
    ) {
      replayed = true
      reads.mockResolvedValue(new Uint8Array([99]))
      await s.alice.peer.replay()
    }
    return publish(params)
  }
  if (verdict === 'confirmed') {
    await expect(s.finish()).resolves.toMatchObject({ advanced: true })
    expect(s.alice.mls.epoch()).toBe(2)
    await s.alice.peer.replay()
    await s.alice.peer.resync()
  } else {
    const settling = expect(s.alice.peer.recover()).resolves.toMatchObject({ advanced: false })
    await drainUntil({ done: () => replayed, description: 'confirmation replay' })
    await drainUntil({
      done: async () => {
        await vi.advanceTimersByTimeAsync(10)
        return s.events.some((event) => event.phase === 'failed' && event.reason === 'unconfirmed')
      },
      description: 'unconfirmed attempt settles',
    })
    await settling
    const attempts = s.events.filter((event) => event.phase === 'started').length
    await vi.advanceTimersByTimeAsync(1000)
    await drainUntil({
      done: () => s.events.filter((event) => event.phase === 'started').length > attempts,
      description: 'scheduled retry starts',
      timeoutMs: 2000,
    })
  }
  expect(replayed).toBe(true)
  expect(reads).not.toHaveBeenCalled()
})

test('unbound future commits cannot start anchored recovery or read intent', async () => {
  const s = await delegatedPeers()
  await s.alice.peer.replay()
  const reads = vi.spyOn(s.alice.recoveryJournal, 'getIntent')
  const cursor = await s.alice.appOutbox.getCommitCursor()
  await publishCommit({
    hub: s.hub,
    senderDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x93),
    epoch: 5,
  })
  await s.alice.peer.resync()
  await vi.advanceTimersByTimeAsync(1000)
  expect(s.requests).toEqual([])
  expect(s.events.filter((event) => event.phase === 'started')).toEqual([])
  expect(await s.alice.appOutbox.getCommitCursor()).toEqual(cursor)
  expect(reads).not.toHaveBeenCalled()
})

test('a confirmed candidate discarded by a block is not adopted', async () => {
  const s = await delegatedPeers()
  await s.alice.peer.replay()
  s.lookups.push(({ nodes = [] }) =>
    chainInfo(nodes.map((nodeID) => ({ nodeID, state: 'live', adoptedChild: null, head: null }))),
  )
  s.publications.push('0010')
  s.verdicts.push('confirmed')
  const publish = s.hub.publish.bind(s.hub)
  const abandoned = vi.spyOn(s.alice.recoveryJournal, 'abandoned')
  let blocked = false
  s.hub.publish = async (params) => {
    if (
      !blocked &&
      params.senderDID === 'alice' &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest
    ) {
      blocked = true
      abandoned.mockImplementation(async () => {
        await drainUntil({
          done: () => s.verdicts.length === 0,
          description: 'confirmation verdict sent',
        })
        await nativeDelay(50)
        throw new RecoveryRecordError({ publishID: 'broken', cause: new Error('malformed') })
      })
      void s.alice.peer.replay()
    }
    return publish(params)
  }
  await expect(s.finish()).resolves.toMatchObject({ advanced: false })
  expect(blocked).toBe(true)
  expect(s.alice.mls.epoch()).toBe(1)
  const attempts = s.events.filter((event) => event.phase === 'started').length
  abandoned.mockRestore()
  await s.alice.peer.replay()
  await drainUntil({
    done: () => s.events.filter((event) => event.phase === 'started').length > attempts,
    description: 'recovery resumes after repair',
    timeoutMs: 2000,
  })
})

test.each(['floor', 'policy'] as const)(
  'repair does not resume recovery while a %s refusal holds it',
  async (refusalReason) => {
    const s = await delegatedPeers({ refusalReason })
    s.lookups.push(({ nodes = [] }) =>
      chainInfo(nodes.map((nodeID) => ({ nodeID, state: 'live', adoptedChild: null, head: null }))),
    )
    s.publications.push('0010')
    s.verdicts.push('refused')
    await s.finish()
    expect(s.events.at(-1)).toMatchObject({
      phase: 'failed',
      reason: refusalReason === 'floor' ? 'renewal-required' : 'refused',
    })
    const requests = s.requests.length
    const get = vi
      .spyOn(s.alice.recoveryJournal, 'get')
      .mockRejectedValue(
        new RecoveryRecordError({ publishID: 'broken', cause: new Error('malformed') }),
      )
    await s.alice.peer.replay()
    await publishCommit({
      hub: s.hub,
      senderDID: 'bob',
      recoverySecret: new Uint8Array(32).fill(0x93),
      epoch: 5,
    })
    await s.alice.peer.resync()
    get.mockRestore()
    await s.alice.peer.replay()
    await vi.advanceTimersByTimeAsync(5000)
    expect(s.requests).toHaveLength(requests)
    expect(vi.getTimerCount()).toBe(0)
  },
)

test('a record read error without a publication ID has its own source notice', async () => {
  const s = await blockedPeer('intent')
  s.get.mockRejectedValue(new RecoveryRecordError({ publishID: null, cause: new Error('record') }))
  await s.alice.peer.replay()
  await s.alice.peer.replay()
  expect(s.events).toHaveLength(2)
})
