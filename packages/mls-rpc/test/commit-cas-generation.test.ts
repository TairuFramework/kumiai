import type { AuthorityIdentity } from '@kumiai/mls'
import {
  commitLedgerEntries,
  type GroupHandle,
  HandshakeWindowError,
  ledgerEntryDigest,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import type { IndependentPeer } from '@kumiai/mls-rpc-testing'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { readSenderData } from '@kumiai/mls-testing'
import {
  CommitDeadlineError,
  commitTopic,
  createGroupPeer,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  type GroupPeerParams,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { createMemoryAppOutbox } from '@kumiai/rpc-conformance'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import {
  createCommit,
  decode,
  defaultKeyRetentionConfig,
  encode,
  mlsMessageDecoder,
  mlsMessageEncoder,
  processMessage,
  wireformats,
} from 'ts-mls'
import { expect, test } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto } from '../src/crypto.js'
import { guardedReplace } from '../src/index.js'
import { createGroupMLS } from '../src/mls.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

type Hub = GroupPeerParams<Record<string, never>>['hub']
async function generation(peer: IndependentPeer, frame: Uint8Array): Promise<number> {
  const message = decode(mlsMessageDecoder, frame)
  if (message?.wireformat !== wireformats.mls_private_message) throw new Error('not private')
  return (
    await readSenderData({
      message: message.privateMessage,
      senderDataSecret: peer.state.keySchedule.senderDataSecret,
      cipherSuite: peer.context.cipherSuite,
    })
  ).generation
}
async function buildCheckpoint(group: GroupHandle, identity: AuthorityIdentity) {
  const token = await signLedgerEntry({
    identity,
    entry: { type: 'test.advance', groupID: group.groupID, subject: identity.id, value: 'advance' },
  })
  return { ...(await commitLedgerEntries({ identity: identity, group, tokens: [token] })), token }
}

for (const winner of ['policy-refused', 'historical', 'malformed', 'applied'] as const) {
  test.each([false, true])(
    `a ${winner} CAS winner permits fresh builds (restart: %s)`,
    async (restart) => {
      const group = await createRealGroup(1, `cas-${winner}-${restart}`)
      const author = group.committer
      const observer = group.members[0]
      if (observer == null) throw new Error('missing observer')
      const ledger = author.handle.ledgerTokens
      const epoch = author.handle.epoch
      const historical = group.commits.at(-1)
      if (historical == null) throw new Error('missing historical commit')
      const peerState = observer.peer
      if (peerState == null) throw new Error('missing independent observer')
      const competing = await createCommit({ context: peerState.context, state: peerState.state })
      const competitor =
        winner === 'malformed'
          ? new Uint8Array()
          : winner === 'historical'
            ? historical
            : encode(mlsMessageEncoder, competing.commit)
      const hub = new FakeHub()
      const journal = createMemoryCommitJournal()
      const anchorStore = createMemoryAnchorStore()
      const appCursorStore = createMemoryAppCursorStore()
      const appOutbox = createMemoryAppOutbox()
      const secret = new Uint8Array(32).fill(0x62)
      let saved = serializeGroupState(author.handle).mlsState
      let publishes = 0
      let failSave = false
      const makeAccess = () =>
        simpleHandleAccess({
          handle: () => author.handle,
          adopt: (next) => {
            author.handle = next
          },
          persist: (handle) => {
            if (failSave) throw new Error('disk failed')
            saved = serializeGroupState(handle).mlsState
          },
        })
      let access = makeAccess()
      let crypto = createGroupCrypto({ access })
      const makeMLS = () => {
        const port = createGroupMLS({
          access,
          identity: author.identity,
          entrySlot: author.slot,
          recoverySecret: async () => secret,
        })
        if (winner === 'policy-refused')
          port.processCommit = async () => ({
            advanced: false,
            epochBefore: Number(author.handle.epoch),
            epochAfter: Number(author.handle.epoch),
          })
        return port
      }
      let mls = makeMLS()
      const view: Hub = {
        publish: async (params) => {
          if (params.publishID != null && ++publishes === 1) {
            const { sealed } = await crypto.sealEntries(
              encodeLedgerEntries({ entries: [], tokens: [] }),
            )
            await hub.publish({
              senderDID: observer.identity.id,
              topicID: commitTopic(secret),
              retain: 'log',
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.commit,
                payload: encodeCommitFrame({ commit: competitor, sealedEntries: sealed }),
              }),
            })
          }
          return await hub.publish(params)
        },
        subscribe: (...args) => hub.subscribe(...args),
        unsubscribe: async (...args) => {
          await hub.unsubscribe?.(...args)
        },
        receive: (...args) => hub.receive(...args),
        fetchTopic: (...args) => hub.fetchTopic(...args),
      }
      const makePeer = (first: boolean) =>
        createGroupPeer({
          logSource: 'loopback:test',
          hub: view,
          crypto,
          mls,
          recoveryJournal: createMemoryRecoveryJournal(),
          journal,
          anchorStore,
          appCursorStore,
          appOutbox,
          appOutboxLimit: 128,
          localDID: author.identity.id,
          protocols: {},
          handlers: {},
          adoptJournalled: async () => {},
          ...(restart && first ? { commitDeadlineMs: 0 } : {}),
        })
      const token = await signLedgerEntry({
        identity: author.identity,
        entry: {
          type: 'test.value',
          groupID: author.handle.groupID,
          subject: author.identity.id,
          value: 'landed',
        },
      })
      const frames: Array<{ epoch: bigint; generation: number; commit: Uint8Array }> = []
      const build = async () => {
        const source = author.handle
        const built = await commitLedgerEntries({
          identity: author.identity,
          group: source,
          tokens: [token],
        })
        frames.push({
          epoch: source.epoch,
          generation: await generation(
            source.epoch === epoch ? peerState : { ...peerState, state: competing.newState },
            built.commitMessage,
          ),
          commit: built.commitMessage,
        })
        return {
          commit: built.commitMessage,
          tokens: [],
          bodies: [token],
          kind: 'ledger' as const,
          journal: serializeGroupState(built.newGroup).mlsState,
          hubWitness: null,
          onDiscarded: () => {},
          onAccepted: async () => {
            await guardedReplace({ access, next: built.newGroup })
          },
        }
      }
      let peer = makePeer(true)
      try {
        if (restart) {
          await expect(peer.commit({ build })).rejects.toThrow(CommitDeadlineError)
          expect(await journal.get()).toBeNull()
          await peer.dispose()
          author.handle = await restoreGroupState({
            resolveControllerChain: fixtureResolveControllerChain,
            serialized: {
              ...serializeGroupState(author.handle),
              mlsState: saved,
              ledgerEntries: JSON.stringify(ledger),
            },
            resolveLedgerEntries: author.slot.resolve,
          })
          access = makeAccess()
          crypto = createGroupCrypto({ access })
          mls = makeMLS()
          peer = makePeer(false)
        }
        await expect(peer.commit({ build })).resolves.toEqual({})
        expect(frames.map((frame) => frame.epoch)).toEqual(
          winner === 'applied' ? [epoch, epoch + 1n] : [epoch, epoch],
        )
        if (winner !== 'applied')
          expect(frames[1]?.generation).toBeGreaterThan(frames[0]?.generation ?? -1)
        expect(author.handle.epoch).toBe(epoch + (winner === 'applied' ? 2n : 1n))
        expect(author.handle.ledgerTokens).toContain(token)
        expect(await journal.get()).toBeNull()
        group.bodies.set(ledgerEntryDigest(token), token)
        const landed = frames[1]?.commit
        if (landed == null) throw new Error('missing retry')
        if (winner === 'applied') {
          const message = decode(mlsMessageDecoder, landed)
          if (message?.wireformat !== wireformats.mls_private_message)
            throw new Error('not private')
          const result = await processMessage({
            context: peerState.context,
            state: competing.newState,
            message,
          })
          expect(result.newState.groupContext.epoch).toBe(author.handle.epoch)
        } else {
          await observer.handle.processMessage({ message: landed })
          expect(observer.handle.ledgerTokens).toContain(token)
          expect(observer.handle.epoch).toBe(author.handle.epoch)
        }
        failSave = true
        await expect(peer.commit({ build })).rejects.toThrow('disk failed')
        expect(frames).toHaveLength(2)
      } finally {
        await peer.dispose()
      }
    },
  )
}

async function reservationPeer(name: string, loseCAS: boolean) {
  const group = await createRealGroup(1, name)
  const author = group.committer
  const receiver = group.members[0]
  if (receiver == null) throw new Error('missing receiver')
  const ledgerEntries = author.handle.ledgerTokens
  let saved = serializeGroupState(author.handle).mlsState
  let saves = 0
  let failConsumptionSave = false
  let framedSinceSave = false
  const access = simpleHandleAccess({
    handle: () => author.handle,
    adopt: (next) => {
      author.handle = next
    },
    persist: (handle) => {
      saved = serializeGroupState(handle).mlsState
      saves++
    },
  })
  access.mutate = async (fn) =>
    await fn(author.handle, async (handle) => {
      if (failConsumptionSave && framedSinceSave) {
        framedSinceSave = false
        throw new Error('consumption disk failed')
      }
      saved = serializeGroupState(handle).mlsState
      saves++
    })
  const crypto = createGroupCrypto({ access })
  const mls = createGroupMLS({
    access,
    identity: author.identity,
    entrySlot: author.slot,
    recoverySecret: async () => new Uint8Array(32).fill(0x63),
  })
  const hub = new FakeHub()
  const journal = createMemoryCommitJournal()
  const frames: Array<Uint8Array> = []
  const generations: Array<number> = []
  let publishes = 0
  let strands = 0
  const peer = createGroupPeer({
    logSource: 'loopback:test',
    hub: {
      ...hub,
      publish: async (params) => {
        if (params.publishID != null) {
          publishes++
          if (loseCAS) {
            const { sealed } = await crypto.sealEntries(
              encodeLedgerEntries({ entries: [], tokens: [] }),
            )
            await hub.publish({
              senderDID: receiver.identity.id,
              topicID: params.topicID,
              retain: 'log',
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.commit,
                payload: encodeCommitFrame({ commit: new Uint8Array(), sealedEntries: sealed }),
              }),
            })
          }
        }
        return await hub.publish(params)
      },
      subscribe: (...args) => hub.subscribe(...args),
      unsubscribe: async (...args) => {
        await hub.unsubscribe?.(...args)
      },
      receive: (...args) => hub.receive(...args),
      fetchTopic: (...args) => hub.fetchTopic(...args),
    },
    crypto,
    mls,
    recoveryJournal: createMemoryRecoveryJournal(),
    journal,
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    localDID: author.identity.id,
    protocols: {},
    handlers: {},
    adoptJournalled: async () => {},
    commitDeadlineMs: 60_000,
    onStrand: () => {
      strands++
    },
  })
  const build = async () => {
    const source = author.handle
    const built = await buildCheckpoint(source, author.identity)
    group.bodies.set(ledgerEntryDigest(built.token), built.token)
    const commit = built.commitMessage
    framedSinceSave = true
    frames.push(commit)
    if (receiver.peer == null) throw new Error('missing independent receiver')
    generations.push(await generation(receiver.peer, commit))
    return {
      commit,
      tokens: [],
      bodies: [],
      kind: 'ledger' as const,
      journal: serializeGroupState(built.newGroup).mlsState,
      hubWitness: null,
      onDiscarded: () => {},
      onAccepted: async () => {
        await guardedReplace({
          access,
          next: built.newGroup,
        })
      },
    }
  }
  return {
    peer,
    build,
    frames,
    generations,
    receiver,
    author,
    journal,
    mls,
    failConsumption: (fail: boolean) => {
      failConsumptionSave = fail
    },
    saves: () => saves,
    publishes: () => publishes,
    strands: () => strands,
    restartHandle: async () => {
      author.handle = await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: {
          ...serializeGroupState(author.handle),
          mlsState: saved,
          ledgerEntries: JSON.stringify(ledgerEntries),
        },
      })
    },
  }
}

test('non-framing builder failures reuse the durable reservation after restart', async () => {
  const f = await reservationPeer('non-framing-peer', false)
  try {
    for (let i = 0; i < 202; i++) {
      await expect(
        f.peer.commit({
          build: async () => {
            throw new Error('builder refused')
          },
        }),
      ).rejects.toThrow('builder refused')
      expect(f.saves()).toBeGreaterThan(0)
      await f.restartHandle()
    }
    expect(f.publishes()).toBe(0)
    await f.peer.commit({ build: f.build })
    expect(f.generations).toEqual([1])
    await f.receiver.handle.processMessage({ message: f.frames[0] as Uint8Array })
  } finally {
    await f.peer.dispose()
  }
}, 60_000)

test('lost CAS stops with a typed window operation failure before an unreceivable frame', async () => {
  const f = await reservationPeer('window-peer', true)
  try {
    await expect(f.peer.commit({ build: f.build })).rejects.toThrow(HandshakeWindowError)
    const limit = Math.floor(defaultKeyRetentionConfig.maximumForwardRatchetSteps / 2)
    expect(f.generations).toEqual(Array.from({ length: limit }, (_, i) => i + 1))
    expect(f.publishes()).toBe(limit)
    expect(f.strands()).toBe(0)
    expect(await f.journal.get()).toBeNull()
    const last = f.frames.at(-1)
    if (last == null) throw new Error('missing last frame')
    await f.receiver.handle.processMessage({ message: last })
    await f.restartHandle()
    await expect(f.peer.commit({ build: f.build })).rejects.toThrow(HandshakeWindowError)
    expect(f.frames).toHaveLength(limit)
  } finally {
    await f.peer.dispose()
  }
}, 60_000)

test('a journalled frame consumes its durable reservation across restart', async () => {
  const f = await reservationPeer('journalled-restart', false)
  const put = f.journal.put.bind(f.journal)
  f.journal.put = async (entry) => {
    await put(entry)
    throw new Error('crash after journal')
  }
  try {
    await expect(f.peer.commit({ build: f.build })).rejects.toThrow('crash after journal')
    expect(await f.journal.get()).not.toBeNull()
    expect(f.publishes()).toBe(0)
    await f.peer.dispose()
    await f.restartHandle()
    if (f.mls.prepareCommitBuild == null) throw new Error('missing reservation hook')
    await f.mls.prepareCommitBuild()
    await f.build()
    expect(f.generations).toEqual([1, 2])
  } finally {
    await f.peer.dispose()
  }
})

test('consumption persistence failure blocks journalling and publication', async () => {
  const f = await reservationPeer('consumption-save-failure', false)
  let journalWrites = 0
  const put = f.journal.put.bind(f.journal)
  f.journal.put = async (entry) => {
    journalWrites++
    await put(entry)
  }
  try {
    f.failConsumption(true)
    await expect(f.peer.commit({ build: f.build })).rejects.toThrow('consumption disk failed')
    expect(journalWrites).toBe(0)
    expect(f.publishes()).toBe(0)
    expect(await f.journal.get()).toBeNull()
    await expect(f.peer.commit({ build: f.build })).rejects.toThrow('consumption disk failed')
    expect(f.generations).toEqual([1, 2])
    await f.restartHandle()
    f.failConsumption(false)
    await f.peer.commit({ build: f.build })
    expect(f.generations).toEqual([1, 2, 2])
    expect(journalWrites).toBe(1)
    expect(f.publishes()).toBe(1)
    const frame = f.frames.at(-1)
    if (frame == null) throw new Error('missing accepted frame')
    await f.receiver.handle.processMessage({ message: frame })
    expect(f.author.handle.epoch).toBe(f.receiver.handle.epoch)
  } finally {
    await f.peer.dispose()
  }
})
