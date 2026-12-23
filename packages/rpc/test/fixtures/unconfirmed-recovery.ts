import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { expect, onTestFinished, vi } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../../src/handshake.js'
import type { RecoveryEvent } from '../../src/peer.js'
import { decodeRecoveryConfirmRequest, type RecoveryConfirmRequest } from '../../src/recovery.js'
import { commitTopic, rendezvousTopic } from '../../src/topic.js'
import { type MakeMLSPeerOptions, makeMLSPeer, type TestPeer } from './peer.js'

export const recovery = { timeoutMs: 120, getDelayMs: () => 5, deadlineMs: 600 }
export const members = ['alice', 'bob', 'carol']

export type UnconfirmedRecoveryStart = {
  hub: FakeHub
  recoverySecret: Uint8Array
  topicID: string
  alice: TestPeer
  bob: TestPeer
  events: Array<RecoveryEvent>
  confirmations: () => number
  asked: Array<RecoveryConfirmRequest>
  restorePublish: () => void
  peers: Array<TestPeer>
}

export async function prepareUnconfirmedRecovery(
  options: Pick<
    MakeMLSPeerOptions,
    'recoveryJournal' | 'journal' | 'onStrand' | 'runtime' | 'recovery' | 'isLogClosed'
  > = {},
): Promise<UnconfirmedRecoveryStart> {
  controlRecoveryClock(5)
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0xe1)
  const topicID = commitTopic(recoverySecret)
  const peers: Array<TestPeer> = []
  onTestFinished(async () => {
    await Promise.all(peers.map(({ peer }) => peer.dispose()))
  })

  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: { members, bodies: ['role:carol=admin'], recovery },
  })
  peers.push(bob)
  await bob.peer.resync()
  expect(bob.mls.epoch()).toBe(1)

  let confirmations = 0
  const asked: Array<RecoveryConfirmRequest> = []
  const publish = hub.publish.bind(hub)
  const publication = vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
    if (
      params.senderDID === 'alice' &&
      params.topicID === rendezvousTopic(recoverySecret) &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest
    ) {
      confirmations += 1
      asked.push(decodeRecoveryConfirmRequest(decodeHandshakeFrame(params.payload).payload))
      return publish({ ...params, topicID: `undelivered/${params.topicID}` })
    }
    return publish(params)
  })
  onTestFinished(() => publication.mockRestore())

  const events: Array<RecoveryEvent> = []
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret,
    options: {
      runtime: options.runtime,
      recoveryJournal: options.recoveryJournal,
      onStrand: options.onStrand,
      journal: options.journal,
      isLogClosed: options.isLogClosed,
      members,
      bodies: ['role:alice=admin'],
      recovery: options.recovery ?? recovery,
      onRecovery: (event) => {
        events.push(event)
      },
    },
  })
  peers.push(alice)
  return {
    hub,
    recoverySecret,
    topicID,
    alice,
    bob,
    events,
    confirmations: () => confirmations,
    asked,
    restorePublish: () => publication.mockRestore(),
    peers,
  }
}

export async function startUnconfirmedRecovery(
  options: Pick<
    MakeMLSPeerOptions,
    'recoveryJournal' | 'journal' | 'onStrand' | 'runtime' | 'recovery' | 'isLogClosed'
  > = {},
): Promise<UnconfirmedRecoveryStart> {
  const s = await prepareUnconfirmedRecovery(options)
  const { alice, bob, events } = s
  const firstRecovery = alice.peer.recover()
  await drainUntil({
    done: () => s.confirmations() > 0,
    description: 'recovery awaiting confirmation',
  })
  await bob.peer.resync()
  expect(bob.mls.epoch()).toBe(2)
  expect(alice.mls.epoch()).toBe(1)
  expect(alice.journal.slot()).toBeNull()

  await vi.advanceTimersByTimeAsync(600)
  expect(await firstRecovery).toEqual({ advanced: false, reenact: [] })
  expect(events).toContainEqual(expect.objectContaining({ phase: 'failed', reason: 'unconfirmed' }))
  return s
}
