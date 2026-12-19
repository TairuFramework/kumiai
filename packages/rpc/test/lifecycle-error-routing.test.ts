import {
  deriveBoundTopicID,
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import type { HubChainInfo } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores } from '@kumiai/rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import type { PendingAppFrame } from '../src/crypto.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { encodeRecoveryConfirmRequest } from '../src/recovery.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

type Reported = { error: unknown; trigger: string }

type MemberOptions = {
  defaultReporter?: boolean
  durable?: boolean
  verify?: () => Promise<void>
}

function failed({ cause, trigger }: { cause: unknown; trigger: string }): Reported {
  return { error: expect.objectContaining({ cause }), trigger }
}

const recoverySecret = new Uint8Array(32).fill(0xe1)
const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
const boundTopic = (tag: string): string =>
  deriveBoundTopicID({ chainID: deriveChainID(genesis.publicKey), tag })
const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  vi.restoreAllMocks()
})

async function anchoredHub() {
  const hubAnchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
  const server = new ScriptedRecoveryHub(genesis.publicKey)
  const signedGenesis = encodeSignedHubStatement(
    signHubStatement({
      secretKey: genesis.secretKey,
      statement: {
        kind: 'genesis',
        chainID: deriveChainID(genesis.publicKey),
        rootEpoch: 1,
        rootKey: (await createFakeCrypto({ epoch: 1, hubAnchor }).hubEpochKey()).publicKey,
        rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
        initialControllerKey: null,
        commitTag: commitTopic(recoverySecret),
        rendezvousTag: rendezvousTopic(recoverySecret),
      },
    }),
  )
  const join = async (localDID: string, options: MemberOptions = {}) => {
    const connection = server.connection(localDID)
    const chain = connection.chain
    if (chain == null) throw new Error('Missing chain')
    const reported: Array<Reported> = []
    const verify = vi.fn(options.verify ?? (async () => {}))
    let mutedTopicID: string | undefined
    let readNodes = (nodes: Array<ChainNodeStatus>): Array<ChainNodeStatus> => nodes
    const records = new Map<string, PendingAppFrame>()
    const crypto = createFakeCrypto({
      epoch: 1,
      localDID,
      hubAnchor,
      ...(options.durable
        ? {
            pending: {
              persistOpened: async (_state: Uint8Array, record: PendingAppFrame) => {
                records.set(record.frame.id, record)
              },
              list: async () => [...records.values()],
              complete: async (id: string) => {
                records.delete(id)
              },
            },
          }
        : {}),
    })
    const mls = createMemoryGroupMLS({
      epoch: 1,
      localDID,
      recoverySecret,
      hubAnchor,
      members: ['alice', 'bob'],
      bodies: ['role:alice=admin'],
      onAdvance: (epoch) => crypto.setEpoch(epoch),
    })
    const { registrationStore } = createMemoryPeerStores()
    await registrationStore.put(signedGenesis)
    const member = makeMLSPeer({
      hub: {
        ...connection,
        receive: (params) => {
          const subscription = connection.receive(params)
          return {
            ...subscription,
            async *[Symbol.asyncIterator]() {
              for await (const message of subscription)
                if (message.topicID !== mutedTopicID) yield message
            },
          }
        },
        chain: {
          ...chain,
          info: async (params): Promise<HubChainInfo> => {
            const info = await chain.info(params)
            return info.nodes == null ? info : { ...info, nodes: readNodes(info.nodes) }
          },
        },
      },
      localDID,
      recoverySecret,
      options: {
        adoptionObligations: createAdoptionStore().port,
        registrationStore: {
          ...registrationStore,
          get: async () => {
            await verify()
            return registrationStore.get()
          },
        },
        crypto,
        mls,
        recovery: { timeoutMs: 100, deadlineMs: 300, getDelayMs: () => 0 },
        ...(options.defaultReporter
          ? {}
          : {
              onError: ({ error, trigger }) => {
                reported.push({ error, trigger })
              },
            }),
      },
    })
    closers.push(async () => {
      await member.peer.dispose()
      await member.peer.drained()
    })
    return {
      ...member,
      verify,
      reported,
      publish: connection.publish,
      muteCommits: () => {
        mutedTopicID = boundTopic(commitTopic(recoverySecret))
      },
      setReadNodes: (next: typeof readNodes) => {
        readNodes = next
      },
    }
  }
  return { join }
}

test('a startup failure reaches the default reporter when the host has no callback', async () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => {})
  const hub = await anchoredHub()
  const alice = await hub.join('alice', {
    defaultReporter: true,
    verify: async () => {
      throw new Error('offline')
    },
  })
  await vi.waitFor(() => expect(alice.verify).toHaveBeenCalled())
  const failures = () =>
    output.mock.calls.filter(([message]) =>
      String(message).includes('Anchored lifecycle startup failed'),
    )
  await vi.waitFor(() => expect(failures()).toHaveLength(1))
})

test('disposal during startup reports nothing', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const hub = await anchoredHub()
  const alice = await hub.join('alice', {
    verify: async () => {
      entered.resolve()
      await release.promise
      throw new Error('late')
    },
  })
  await entered.promise
  const disposing = alice.peer.dispose()
  release.resolve()
  await disposing
  await alice.peer.drained()
  expect(alice.reported).toEqual([])
})

test('a failed reauthorization is reported once', async () => {
  const hub = await anchoredHub()
  const alice = await hub.join('alice')
  await alice.peer.resync()
  const cause = new Error('store offline')
  alice.verify.mockRejectedValueOnce(cause)
  alice.peer.reauthorize()
  alice.peer.reauthorize()
  await vi.waitFor(() => expect(alice.reported).toEqual([failed({ cause, trigger: 'reconnect' })]))
  await alice.peer.resync()
  expect(alice.reported).toHaveLength(1)
})

test('a failed check after a dead status is reported', async () => {
  const hub = await anchoredHub()
  const alice = await hub.join('alice')
  await alice.peer.resync()
  await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
  const cause = new Error('store offline')
  alice.verify.mockRejectedValueOnce(cause)
  alice.setReadNodes((nodes) => nodes.map((node) => ({ ...node, state: 'dead' })))
  await vi.waitFor(
    () => expect(alice.reported).toEqual([failed({ cause, trigger: 'adoptedRotation' })]),
    {
      timeout: 5000,
    },
  )
})

test('a failed status lookup inside a check is reported once', async () => {
  const hub = await anchoredHub()
  const alice = await hub.join('alice')
  await alice.peer.resync()
  let lookups = 0
  alice.setReadNodes((nodes) => {
    lookups++
    return nodes
  })
  await alice.peer.resync()
  const total = lookups
  expect(total).toBeGreaterThan(0)
  for (let failing = 1; failing <= total; failing++) {
    const error = new Error(`lookup ${failing} failed`)
    let remaining = failing
    alice.setReadNodes((nodes) => {
      if (--remaining === 0) throw error
      return nodes
    })
    const before = alice.reported.length
    alice.peer.reauthorize()
    await vi.waitFor(() => expect(alice.reported.length).toBeGreaterThan(before))
    await alice.peer.resync()
    expect(alice.reported.slice(before).map((entry) => entry.error)).toEqual([error])
  }
})

test('a lifecycle failure after a delivered commit is reported once', async () => {
  const hub = await anchoredHub()
  const alice = await hub.join('alice')
  const bob = await hub.join('bob')
  await alice.peer.resync()
  await bob.peer.resync()
  const cause = new Error('store offline')
  bob.verify.mockRejectedValueOnce(cause)
  await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
  await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
  await vi.waitFor(() =>
    expect(bob.reported).toEqual([failed({ cause, trigger: 'adoptedRotation' })]),
  )
  expect(alice.reported).toEqual([])
})

test.each(['application pull', 'outbox delivery'] as const)(
  'a lifecycle failure during an %s is reported once',
  async (path) => {
    const hub = await anchoredHub()
    const alice = await hub.join('alice')
    const bob = await hub.join('bob', { durable: true })
    await alice.peer.resync()
    await bob.peer.resync()
    bob.muteCommits()
    const cause = new Error('store offline')
    bob.verify.mockRejectedValueOnce(cause)
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    expect(bob.mls.epoch()).toBe(1)
    if (path === 'application pull') await bob.peer.retryAppDelivery()
    else await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'queued' } })
    await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
    await vi.waitFor(() =>
      expect(bob.reported).toEqual([failed({ cause, trigger: 'adoptedRotation' })]),
    )
  },
)

test('a lifecycle failure while answering a recovery confirmation is reported once', async () => {
  const hub = await anchoredHub()
  const alice = await hub.join('alice')
  const bob = await hub.join('bob')
  await alice.peer.resync()
  await bob.peer.resync()
  bob.muteCommits()
  const cause = new Error('store offline')
  bob.verify.mockRejectedValueOnce(cause)
  await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
  vi.spyOn(bob.mls, 'verifyRecoveryRequest').mockResolvedValue({
    groupID: 'group',
    requestID: 'confirm',
    requesterDID: 'alice',
  })
  await alice.publish({
    senderDID: 'alice',
    topicID: boundTopic(rendezvousTopic(recoverySecret)),
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryConfirmRequest,
      payload: encodeRecoveryConfirmRequest({
        requestID: 'confirm',
        request: new TextEncoder().encode('signed-request'),
        position: 'unknown',
        commitDigest: 'digest',
      }),
    }),
  })
  await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
  await vi.waitFor(() =>
    expect(bob.reported).toEqual([failed({ cause, trigger: 'adoptedRotation' })]),
  )
})

test('a lifecycle failure during a ledger retry is reported once', async () => {
  const hub = await anchoredHub()
  const alice = await hub.join('alice')
  const bob = await hub.join('bob', { durable: true })
  await alice.peer.resync()
  await bob.peer.resync()
  bob.muteCommits()
  await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
  const complete = vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
  await bob.peer.retryAppDelivery()
  await vi.waitFor(() => expect(complete).toHaveBeenCalled())
  await new Promise((resolve) => setTimeout(resolve, 50))
  complete.mockRestore()
  expect(bob.mls.epoch()).toBe(1)
  const cause = new Error('store offline')
  bob.verify.mockRejectedValueOnce(cause)
  await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2), { timeout: 5000 })
  await vi.waitFor(() =>
    expect(bob.reported).toEqual([failed({ cause, trigger: 'adoptedRotation' })]),
  )
})

test.each([
  { source: 'watcher', nodeCount: 1, trigger: 'timer' },
  { source: 'commit walker', nodeCount: 2, trigger: 'adoptedRotation' },
])('a failed $source lookup reaches the default reporter', async ({ nodeCount, trigger }) => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => {})
  const hub = await anchoredHub()
  const alice = await hub.join('alice')
  const bob = await hub.join('bob', { defaultReporter: true })
  await alice.peer.resync()
  await bob.peer.resync()
  const fail = () => {
    bob.setReadNodes((nodes) => {
      if (nodes.length === nodeCount) throw new Error('lookup failed')
      return nodes
    })
  }
  if (trigger === 'adoptedRotation') fail()
  await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
  if (trigger === 'timer') {
    await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
    await bob.peer.resync()
    fail()
  }
  await vi.waitFor(
    () =>
      expect(output).toHaveBeenCalledWith(
        expect.stringContaining(`Anchored lifecycle ${trigger} failed`),
        expect.objectContaining({ message: 'lookup failed' }),
      ),
    { timeout: 5000 },
  )
})
