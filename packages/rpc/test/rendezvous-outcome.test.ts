import { MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { reset, setup } from '@sozai/log'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { FrameTooLargeError } from '../src/frame-size.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { encodeLedgerRequest } from '../src/recovery.js'
import { rendezvousTopic } from '../src/topic.js'
import { makeMLSPeer } from './fixtures/peer.js'

const members = ['alice', 'bob', 'carol']

describe('recovery rendezvous outcomes', () => {
  test('a request publish failure rejects recover with that error', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0xa1)
    const error = new Error('request publish refused')
    const publish = hub.publish.bind(hub)
    hub.publish = async (params) => {
      if (
        params.topicID === rendezvousTopic(rs) &&
        decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryRequest
      )
        throw error
      return publish(params)
    }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        members,
        recovery: { timeoutMs: 10, deadlineMs: 30 },
      },
    })
    await expect(bob.peer.recover()).rejects.toBe(error)
    await bob.peer.dispose()
  })

  test('dispose while waiting for a reply rejects recover as disposed', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0xa2)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        members,
        recovery: { timeoutMs: 5000, deadlineMs: 10000 },
      },
    })
    const recovering = bob.peer.recover()
    await vi.waitFor(() =>
      expect(hub.published.some((m) => m.topicID === rendezvousTopic(rs))).toBe(true),
    )
    await bob.peer.dispose()
    await expect(recovering).rejects.toBeInstanceOf(PeerDisposedError)
  })

  test.each([
    { timeoutMs: 10, deadlineMs: 100 },
    { timeoutMs: 100, deadlineMs: 10 },
  ])('a silent rendezvous returns advanced false (%o)', async (recovery) => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0xa3)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { members, recovery },
    })
    await expect(bob.peer.recover()).resolves.toEqual({ advanced: false, reenact: [] })
    await bob.peer.dispose()
  })

  test.each([
    { reply: 'recovery', seal: 'sealGroupInfo' },
    { reply: 'ledger', seal: 'sealLedger' },
  ] as const)(
    'a $reply reply over the hub limit is reported by the member that made it',
    async ({ reply, seal }) => {
      const hub = new FakeHub()
      const recoverySecret = new Uint8Array(32).fill(0xa4)
      const records: Array<{ message: string; error: unknown }> = []
      setup({
        sinks: {
          capture: ({ message, properties }) => {
            records.push({ message: message.join(''), error: properties.error })
          },
        },
        loggers: [
          { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
          { category: ['kumiai'], lowestLevel: 'error', sinks: ['capture'] },
        ],
      })
      onTestFinished(() => reset())
      const options = {
        members,
        recovery: { timeoutMs: 50, deadlineMs: 100, getDelayMs: () => 0 },
      }
      const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options })
      const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret, options })
      onTestFinished(async () => {
        await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
      })
      await Promise.all([alice.peer.resync(), bob.peer.resync()])
      vi.spyOn(alice.mls, seal).mockResolvedValue(new Uint8Array(MAX_PAYLOAD_LENGTH))

      if (reply === 'recovery') {
        expect(await bob.peer.recover()).toEqual({ advanced: false, reenact: [] })
      } else {
        await hub.publish({
          senderDID: 'bob',
          topicID: rendezvousTopic(recoverySecret),
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.ledgerRequest,
            payload: encodeLedgerRequest({ requestID: 'request', request: new Uint8Array([1]) }),
          }),
        })
      }
      await vi.waitFor(() => expect(records.length).toBeGreaterThan(0))
      expect(records[0]?.message).toContain(`${reply} reply`)
      expect(records[0]?.error).toBeInstanceOf(FrameTooLargeError)
    },
  )
})
