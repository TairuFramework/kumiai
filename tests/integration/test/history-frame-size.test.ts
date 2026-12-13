import { randomIdentity } from '@kokuin/token'
import { commitLedgerEntries, createGroup, signLedgerEntry } from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { assertFrameFits, commitTopic, createGroupPeer, FrameTooLargeError } from '@kumiai/rpc'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import {
  chat,
  createMemoryAnchorStore,
  createMemoryAppCursorStore,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  encodeJournal,
  type Protocols,
} from './app-lane-e2e.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { frameMeasurements } from './fixtures/history-frames.js'
import { createWireHub } from './log-hub-over-wire.js'

test('horizon history and a 64 KiB consumer entry fit the real hub with the final recovery seal', async () => {
  const hub = createWireHub()
  const identity = randomIdentity()
  const connection = hub.connect(identity)
  const topicID = commitTopic(new Uint8Array(32).fill(53))
  const seen: Array<number> = []
  try {
    await connection.subscribe({ subscriberDID: identity.id, topicID, retention: 3600 })
    expect(
      await frameMeasurements({
        onlyHorizon: true,
        onHorizonFrames: async ({ frames, delta, attestationGrowth }) => {
          expect(delta).toBe(attestationGrowth)
          seen.push(delta)
          for (const name of ['commit', 'Welcome', 'sealed GroupInfo + ledger']) {
            const frame = frames[name]
            if (frame == null) throw new Error('Missing horizon frame')
            assertFrameFits(frame)
            await connection.publish({
              senderDID: identity.id,
              topicID,
              payload: frame,
              retain: 'log',
            })
          }
        },
      }),
    ).toBe(true)
    expect(seen).toHaveLength(2)
    const stored = await connection.fetchTopic({ subscriberDID: identity.id, topicID, limit: 10 })
    expect(stored.messages).toHaveLength(6)
  } finally {
    await hub.dispose()
  }
}, 600_000)

test('ceiling exploration reports transport ceilings beyond the history horizon as unreachable', async () => {
  const output: Array<string> = []
  vi.stubEnv('KUMIAI_PROBE_REPORT', '1')
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk))
    return true
  })
  try {
    expect(await frameMeasurements({ logSize: 4 })).toBe(true)
    const reportLine = output.find((line) => line.startsWith('PROBE_JSON '))
    expect(reportLine).toBeDefined()
    const report: {
      rows: Array<{ historyBytes: number }>
      ceilings: Array<{ ceiling: string }>
    } = JSON.parse(reportLine?.slice('PROBE_JSON '.length) ?? '')
    expect(report.rows).toHaveLength(24)
    expect(report.ceilings).toHaveLength(24)
    expect(
      report.ceilings.filter(
        (row: { ceiling: string }) => row.ceiling === 'unreachable within the valid history range',
      ),
    ).toHaveLength(16)
    expect(report.rows.every((row: { historyBytes: number }) => row.historyBytes === 393216)).toBe(
      true,
    )
  } finally {
    write.mockRestore()
    vi.unstubAllEnvs()
  }
}, 30_000)

test('a final frame one byte above the hub cap is rejected before journalling or publication', async () => {
  const hub = createWireHub()
  const identity = randomIdentity()
  let group = (
    await createGroup(
      fixtureOptions({ now: Date.now, identity, groupID: 'frame-cap-side-effects' }),
    )
  ).group
  const access = simpleHandleAccess({
    handle: () => group,
    adopt: (next) => {
      group = next
    },
  })
  const crypto = createGroupCrypto({ access })
  const mls = createGroupMLS({ access, identity, entrySlot: createLedgerEntrySlot() })
  const connection = hub.connect(identity)
  const publish = vi.spyOn(connection, 'publish')
  const journal = createMemoryCommitJournal()
  const put = vi.spyOn(journal, 'put')
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    hub: connection,
    crypto,
    mls,
    localDID: identity.id,
    recoveryJournal: createMemoryRecoveryJournal(),
    journal,
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
    },
    adoptJournalled: async () => {},
  })
  try {
    await peer.resync()
    const token = await signLedgerEntry({
      identity,
      entry: {
        groupID: group.groupID,
        type: 'note',
        subject: identity.id,
        value: 'cap',
      },
    })
    const built = await commitLedgerEntries({ group, tokens: [token] })
    vi.spyOn(crypto, 'sealEntries').mockResolvedValue({
      sealed: new Uint8Array(786433 - built.commitMessage.length - 9),
      epoch: Number(group.epoch),
    })
    const before = publish.mock.calls.length
    await expect(
      peer.commit({
        build: async () => ({
          commit: built.commitMessage,
          tokens: [],
          bodies: [token],
          kind: 'ledger',
          journal: encodeJournal(built.newGroup),
          hubWitness: null,
          onDiscarded: () => {},
          onAccepted: async () => guardedReplace({ access, next: built.newGroup }),
        }),
      }),
    ).rejects.toBeInstanceOf(FrameTooLargeError)
    expect(put).toHaveBeenCalledTimes(0)
    expect(journal.slot()).toBeNull()
    expect(publish.mock.calls.length).toBe(before)
    const fetched = await connection.fetchTopic({
      subscriberDID: identity.id,
      topicID: commitTopic(await mls.exportRecoverySecret()),
    })
    expect(fetched.messages).toHaveLength(0)
    expect(group.epoch).toBe(0n)
  } finally {
    await peer.dispose()
    await hub.dispose()
  }
})
