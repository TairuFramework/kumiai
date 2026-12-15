import { MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { encodeCommitFrame } from '../src/commit-frame.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createHubMux } from '../src/hub-mux.js'
import { assertFrameFits, FrameTooLargeError } from '../src/index.js'
import { encodeRecoveryReply } from '../src/recovery.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const MAX_RAW_BYTES = Math.floor(MAX_PAYLOAD_LENGTH / 4) * 3

test('measures final base64 at the hub boundary', () => {
  const rows = [MAX_RAW_BYTES - 1, MAX_RAW_BYTES, MAX_RAW_BYTES + 1].map((rawBytes) => {
    const frame = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({
        commit: new Uint8Array(rawBytes - 9),
        sealedEntries: new Uint8Array(),
      }),
    })
    return {
      rawBytes: frame.length,
      base64Chars: Buffer.from(frame).toString('base64').length,
      fits: Buffer.from(frame).toString('base64').length <= MAX_PAYLOAD_LENGTH,
    }
  })
  if (process.env.KUMIAI_PROBE_REPORT === '1')
    process.stdout.write(
      `rawBytes | base64Chars | fits\n${rows.map((row) => `${row.rawBytes} | ${row.base64Chars} | ${row.fits}`).join('\n')}\n`,
    )
  expect(rows.map((row) => row.fits)).toEqual([true, true, false])
})

test('frameCapBeforeSideEffects', async () => {
  for (const rawFrameBytes of [MAX_RAW_BYTES, MAX_RAW_BYTES + 1]) {
    const hub = new FakeHub()
    const member = makeMLSPeer({
      hub,
      localDID: 'did:key:alice',
      recoverySecret: new Uint8Array(32).fill(31),
    })
    try {
      await member.peer.replay()
      const pending = await buildLedgerCommit({ member, tokens: [] })()
      member.crypto.sealEntries = async () => ({
        sealed: new Uint8Array(rawFrameBytes - pending.commit.length - 9),
        epoch: member.mls.epoch(),
      })
      const before = hub.published.length
      const error = await member.peer.commit({ build: async () => pending }).then(
        () => null,
        (reason: unknown) => reason,
      )
      if (rawFrameBytes === MAX_RAW_BYTES) {
        expect(error).toBeNull()
        expect(member.journal.puts()).toBe(1)
        expect(hub.published.at(-1)?.payload.length).toBe(MAX_RAW_BYTES)
      } else {
        expect(member.journal.puts()).toBe(0)
        expect(hub.published.length - before).toBe(0)
        expect(error).toMatchObject({ name: 'FrameTooLargeError' })
      }
    } finally {
      await member.peer.dispose()
    }
  }
})

test('all publishing routes reject oversized final payloads', async () => {
  const hub = new FakeHub()
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  mux.retainTopic('topic:frames')
  try {
    const payload = new Uint8Array(MAX_RAW_BYTES + 1)
    for (const publish of [
      () => mux.bus.publish({ topicID: 'topic:frames', payload }),
      () => mux.mailbox.publish({ senderDID: 'alice', topicID: 'topic:frames', payload }),
      () => mux.publish({ topicID: 'topic:frames', payload, retain: 'log' }),
    ]) {
      await expect(publish()).rejects.toMatchObject({ name: 'FrameTooLargeError' })
      expect(hub.published).toHaveLength(0)
    }
  } finally {
    await mux.dispose()
  }
})

test('app sizing uses the sealed payload', async () => {
  const hub = new FakeHub()
  const member = makeMLSPeer({
    hub,
    localDID: 'did:key:alice',
    recoverySecret: new Uint8Array(32).fill(31),
  })
  try {
    await member.peer.replay()
    const wrap = vi
      .spyOn(member.crypto, 'wrap')
      .mockResolvedValue(new Uint8Array(MAX_RAW_BYTES + 1))
    const before = hub.published.length
    await member.peer.protocol('chat').dispatch('chat/posted', { data: { label: '組合' } })
    await vi.waitFor(() => expect(wrap).toHaveBeenCalled())
    expect(hub.published.length).toBe(before)
    expect(await member.appOutbox.list()).toMatchObject([{ lastAttempt: null }])
    expect(member.journal.puts()).toBe(0)
  } finally {
    await member.peer.dispose()
  }
})

test('public frame guard checks the payload view at the base64 boundary', () => {
  const backing = new Uint8Array(MAX_RAW_BYTES + 1)
  expect(() => assertFrameFits(backing.subarray(0, MAX_RAW_BYTES))).not.toThrow()
  expect(() => assertFrameFits(new Uint8Array())).not.toThrow()
  expect(() => assertFrameFits(backing)).toThrow(FrameTooLargeError)
})

test('control reply limits include handshake and request framing', async () => {
  const hub = new FakeHub()
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  mux.retainTopic('topic:replies')
  try {
    const requestID = 'reply-request'
    for (const kind of [HANDSHAKE_KIND.recoveryReply, HANDSHAKE_KIND.ledgerReply]) {
      const sealed = new Uint8Array(MAX_RAW_BYTES - 6 - requestID.length)
      const payload = encodeHandshakeFrame({
        kind,
        payload: encodeRecoveryReply({ requestID, groupInfo: sealed }),
      })
      expect(payload.length).toBe(MAX_RAW_BYTES)
      await mux.publish({ topicID: 'topic:replies', payload })
      const before = hub.published.length
      const oversized = encodeHandshakeFrame({
        kind,
        payload: encodeRecoveryReply({ requestID, groupInfo: new Uint8Array(sealed.length + 1) }),
      })
      await expect(mux.publish({ topicID: 'topic:replies', payload: oversized })).rejects.toThrow(
        FrameTooLargeError,
      )
      expect(hub.published.length).toBe(before)
    }
  } finally {
    await mux.dispose()
  }
})
