import { createNapiCrypto } from '@kokuin/crypto-napi'
import type { MultiKeyIdentity } from '@kokuin/token'
import type { AuthorizeHook } from '@kumiai/hub-server'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  ledgerEntryDigest,
  processWelcome,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { commitTopic, openRecoveryRecord, type RecoveryEvent } from '@kumiai/rpc'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { afterEach, beforeAll, expect, test, vi } from 'vitest'

import { makeMember, restoreMemberHandle } from './app-lane-e2e.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { deviceIdentity } from './fixtures/device.js'
import { drainUntil } from './fixtures/drain.js'
import { createWireHub } from './log-hub-over-wire.js'

const crypto = createNapiCrypto()

beforeAll(async () => {
  expect(crypto.backend).toBe('napi')
})

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function controlRecoveryClock() {
  const immediateTimeout = globalThis.setTimeout
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    shouldClearNativeTimers: true,
  })
  const timedTimeout = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    return delay === 0
      ? immediateTimeout(callback, delay, ...args)
      : timedTimeout(callback, delay, ...args)
  })
}

async function completeRecovery(recovery: Promise<unknown>) {
  let settled = false
  const completion = recovery.finally(() => {
    settled = true
  })
  void completion.catch(() => {})
  await drainUntil({ done: () => settled, description: 'recovery settlement' })
  return completion
}

async function setup(authorize?: AuthorizeHook) {
  const hub = createWireHub({ authorize })
  const subscribes: Array<Promise<unknown>> = []
  const publications: Array<{ senderDID: string; topicID: string }> = []
  const observedHub = {
    ...hub,
    connect: (identity: MultiKeyIdentity) => {
      const connection = hub.connect(identity)
      const subscribe = connection.subscribe.bind(connection)
      connection.subscribe = (...args) => {
        const subscribed = Promise.resolve(subscribe(...args))
        subscribes.push(subscribed)
        return subscribed
      }
      const publish = connection.publish.bind(connection)
      connection.publish = async (params) => {
        const result = await publish(params)
        publications.push({ senderDID: params.senderDID, topicID: params.topicID })
        return result
      }
      return connection
    },
  }
  const aliceID = await deviceIdentity({ crypto })
  const bobID = await deviceIdentity({ crypto })
  let aliceGroup = (
    await createGroup(
      fixtureOptions({ now: Date.now, identity: aliceID, groupID: 'confirmation', crypto }),
    )
  ).group
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bobID }))
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: aliceID,
    recipientDID: bobID.id,
    permission: 'member',
  })
  const added = await commitInvite({
    identity: aliceID,
    now: Date.now,
    group: aliceGroup,
    keyPackage: bundle.publicPackage,
    invite,
  })
  aliceGroup = added.newGroup
  const entrySlot = createLedgerEntrySlot()
  entrySlot.install(async (ids) =>
    ids.map((id) => {
      const token = aliceGroup.ledgerTokens.find((token) => ledgerEntryDigest(token) === id)
      if (token == null) throw new Error('Missing fixture ledger entry')
      return token
    }),
  )
  const { group: bobGroup } = await processWelcome({
    identity: bobID,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { crypto, resolveLedgerEntries: entrySlot.resolve },
  })
  const recovery = { timeoutMs: 1000, deadlineMs: 450, getDelayMs: () => 0 }
  const alice = makeMember({
    hub: observedHub,
    identity: aliceID,
    group: aliceGroup,
    entrySlot: createLedgerEntrySlot(),
    recovery,
  })
  const recoveryJournal = createMemoryRecoveryJournal()
  const receiveEnded = vi.fn()
  const bob = makeMember({
    hub: observedHub,
    identity: bobID,
    group: bobGroup,
    entrySlot,
    recovery,
    recoveryJournal,
    onReceiveEnded: receiveEnded,
  })
  cleanup.push(async () => {
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    await hub.dispose()
  })
  await Promise.all([alice.peer.resync(), bob.peer.resync()])
  await Promise.all(subscribes)
  return {
    hub: observedHub,
    alice,
    bob,
    entrySlot,
    recovery,
    recoveryJournal,
    publications,
    receiveEnded,
  }
}

test('a restored real MLS handle is recognised as having adopted its recovery commit', async () => {
  controlRecoveryClock()
  const s = await setup(() => true)
  const topicID = commitTopic(await s.bob.mls.exportRecoverySecret())
  s.recoveryJournal.crashAt({ method: 'clear', applied: false })
  const recovery = s.bob.peer.recover().catch(() => undefined)
  await drainUntil({
    done: () => s.recoveryJournal.crashed(),
    description: 'journal persistence crash after adoption',
  })
  const stored = s.recoveryJournal.record()
  const record = stored == null ? null : openRecoveryRecord(stored)
  if (record == null) throw new Error('Missing adopted recovery record')
  expect(record.fingerprint).toEqual(expect.any(Uint8Array))
  expect(s.bob.handle().epoch).toBe(BigInt(record.attempt.epoch))
  expect(s.receiveEnded).not.toHaveBeenCalled()
  await s.bob.disconnect()
  await drainUntil({
    done: () => s.receiveEnded.mock.calls.length > 0,
    description: 'receive lane ending after the simulated crash',
  })
  expect(s.receiveEnded).toHaveBeenCalledExactlyOnceWith({})
  await s.bob.peer.dispose()
  await completeRecovery(recovery)
  s.recoveryJournal.revive()
  vi.setSystemTime(Date.now() + 601_000)
  const events: Array<RecoveryEvent> = []
  const received: Array<unknown> = []
  const restarted = makeMember({
    hub: s.hub,
    identity: s.bob.identity,
    group: await restoreMemberHandle(s.bob, s.entrySlot),
    entrySlot: s.entrySlot,
    restartOf: s.bob,
    recovery: s.recovery,
    onRecovery: (event) => {
      events.push(event)
    },
    handlers: {
      'chat/posted': ({ data }: { data: Record<string, unknown> }) => {
        received.push(data)
      },
    },
  })
  cleanup.push(() => restarted.peer.dispose())
  await restarted.peer.replay()
  expect(restarted.recoveryJournal).toBe(s.recoveryJournal)
  expect(s.recoveryJournal.record()).toBeNull()
  expect(restarted.handle().epoch).toBe(BigInt(record.attempt.epoch))
  const data = { text: 'confirmed delivery after restart' }
  await s.alice.peer.protocol('chat').dispatch('chat/posted', { data })
  await drainUntil({
    done: () => received.length > 0,
    description: 'chat delivery at the restored epoch',
  })
  expect(received).toContainEqual(data)
  expect(
    s.publications.filter(
      (frame) => frame.senderDID === s.bob.identity.id && frame.topicID === topicID,
    ),
  ).toHaveLength(1)
  expect(events.filter((event) => event.phase === 'started')).toEqual([])
})
