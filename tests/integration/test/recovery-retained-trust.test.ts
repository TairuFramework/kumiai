import { randomIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitKeyRotation,
  createInvite,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  ledgerEntryDigest,
  restoreGroup,
} from '@kumiai/mls'
import {
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { entryCapability } from '../../../packages/mls-rpc/src/entry-capability.js'
import { deriveEntryKey, sealEntries } from '../../../packages/mls-rpc/src/index.js'
import { recoveryTrustFor } from '../../../packages/mls-rpc/src/registry/trust.js'
import { createCapturedRecoveryFixture } from './fixtures/fork-halt.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()))
  vi.restoreAllMocks()
})

async function setup(options: Parameters<typeof createCapturedRecoveryFixture>[0] = {}) {
  const fixture = await createCapturedRecoveryFixture({
    timeoutMs: 5000,
    deadlineMs: 30_000,
    ...options,
  })
  cleanup.push(() => fixture.close())
  return fixture
}

test.each(['missing', 'unreadable', 'client-state'] as const)(
  'real registry recovers %s private state after explicit unknown-extent give-up without opening the old handle',
  { timeout: 60_000 },
  async (damage) => {
    const s = await setup()
    const bob = s.bob
    const retiringKey = { ...bob.key }
    const before = await bob.fixture.device.groups.loadTrust(bob.key.groupID)
    await bob.stop()
    const newcomer = randomIdentity()
    const bundle = await createKeyPackageBundle({ identity: newcomer })
    const source = s.real.committer.handle
    const { invite } = await createInvite({
      group: source,
      identity: s.real.committer.identity,
      recipientDID: newcomer.id,
      permission: 'member',
    })
    for (const token of invite.ledgerEntries) s.real.bodies.set(ledgerEntryDigest(token), token)
    const invited = await commitInvite({ group: source, keyPackage: bundle.publicPackage, invite })
    await s.hub.publish({
      senderDID: s.real.committer.identity.id,
      topicID: s.topicID,
      retain: 'log',
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: invited.commitMessage,
          sealedEntries: sealEntries({
            key: await deriveEntryKey({ handle: source }),
            entries: encodeLedgerEntries(invite.ledgerEntries),
          }),
        }),
      }),
    })
    await s.alice.peer.replay()
    const epoch = await s.alice.mls.readEpoch()
    expect(epoch).toBe(Number(invited.newGroup.epoch))
    if (damage === 'missing') await bob.fixture.removeStateBytes(bob.key)
    else await bob.fixture.corruptState(bob.key, damage)
    await bob.restart()
    await vi.waitFor(
      () => expect(bob.owner.status()).toMatchObject({ kind: 'pending-app-drain' }),
      { timeout: 30_000 },
    )
    expect(bob.owner.installedKey()).toEqual(retiringKey)
    await expect(bob.owner.skipAppDrain()).rejects.toMatchObject({
      name: 'AppDrainUnknownExtentError',
    })
    await bob.owner.skipAppDrain({ unknownExtent: true })
    await vi.waitFor(
      async () => {
        expect(bob.owner.installedKey().incarnation).toBe(2)
        expect((await bob.control.load()).rejoin).toBeNull()
        expect(await bob.mls.readEpoch()).toBe(epoch + 1)
        expect(await s.alice.mls.readEpoch()).toBe(epoch + 1)
      },
      { timeout: 30_000 },
    )
    expect(await bob.owner.listAppDrainNotices()).toContainEqual(
      expect.objectContaining({
        exemption: expect.objectContaining({
          cause: 'skip',
          scope: { kind: 'source', key: retiringKey },
        }),
      }),
    )
    const destination = bob.owner.installedKey()
    const state = await bob.fixture.device.groups.loadState(destination)
    const trust = await bob.fixture.device.groups.loadTrust(bob.key.groupID)
    if (state === null || state.deleted) throw new Error('Missing recovered state')
    expect(state.epoch).toBe(epoch + 1)
    expect(state?.incarnation).toBe(2)
    expect(trust?.genesisAnchor).toEqual(before?.genesisAnchor)
    expect(trust?.installed.incarnation).toBe(2)
    expect(trust?.spentEpochAuthenticators).toContainEqual(before?.installed.authenticator)
    expect((await bob.fixture.device.groups.ports(destination).control.load()).applied).toEqual([])
    expect((await bob.control.load()).forkHalt).toBeNull()
    expect((await bob.control.load()).recoveryUnavailable).toBeNull()
    const members = (await (await bob.fixture.registry.access(bob.key.groupID)).read()).roster
    expect(members.filter(({ did }) => did === bob.identity.id)).toHaveLength(1)
    expect(members.some(({ did }) => did === newcomer.id)).toBe(true)
    expect(await bob.mls.getLedger()).toEqual(await s.alice.mls.getLedger())
    expect(await bob.mls.readEpoch()).toBe(await s.alice.mls.readEpoch())
  },
)

test('the switch commits while source drainage is held; cleanup drains after proven commit; a destination bootstrap crash preserves outcomes and owed Welcomes', {
  timeout: 180_000,
}, async () => {
  const s = await setup({ timeoutMs: 30_000, deadlineMs: 90_000 })
  const bob = s.bob
  const outcome = {
    id: 'prior-outcome',
    opID: 'prior-operation',
    at: 123,
    kind: 'unknown' as const,
  }
  const welcome = {
    opID: 'owed-invite',
    welcome: new Uint8Array([1, 2, 3]),
    recipients: [s.alice.identity.id],
  }
  await bob.fixture.installRows({
    key: bob.key,
    control: { putOutcomes: [outcome], putWelcomes: [welcome] },
  })
  let releaseDrain = () => {}
  const drainage = new Promise<void>((resolve) => {
    releaseDrain = resolve
  })
  const entry = entryCapability(bob.fixture.device.groups)
  if (entry === null) throw new Error('Missing registry entry capability')
  let commitProven = false
  const stopObservation = entry.observe(bob.key.groupID, (observation) => {
    if (observation.activeKey?.incarnation === 2) commitProven = true
  })
  let draining = false
  let drainStartedAfterCommit: boolean | undefined
  let drainFinished = false
  const source = bob.peer
  const drained = source.drained.bind(source)
  vi.spyOn(source, 'drained').mockImplementation(async () => {
    drainStartedAfterCommit = commitProven
    draining = true
    await drainage
    await drained()
    drainFinished = true
  })
  let releaseCreate = () => {}
  const creation = new Promise<void>((resolve) => {
    releaseCreate = resolve
  })
  let destinationWaiting = false
  bob.hooks.beforePeer = async (key) => {
    if (key.incarnation === 2) {
      destinationWaiting = true
      await creation
    }
  }
  cleanup.push(async () => {
    stopObservation()
    releaseDrain()
    releaseCreate()
  })
  const recovery = source.recover()
  void recovery.catch(() => {})
  await expect.poll(() => draining, { timeout: 30_000 }).toBe(true)
  expect(drainStartedAfterCommit, 'source drainage starts only after commit proof').toBe(true)
  expect((await bob.fixture.device.groups.load(bob.key.groupID))?.activeIncarnation).toBe(2)
  expect(drainFinished).toBe(false)
  expect(bob.created.map(({ key }) => key.incarnation)).toEqual([1])
  await expect.poll(() => destinationWaiting, { timeout: 30_000 }).toBe(true)
  expect(drainFinished, 'destination startup proceeds while source drainage is held').toBe(false)
  const destination = { ...bob.key, incarnation: 2 }
  expect((await bob.control.load()).rejoin?.stage).toBe('adopted')
  expect((await bob.control.load()).outcomes).toContainEqual(outcome)
  expect((await bob.control.load()).welcomes).toEqual([welcome])
  releaseDrain()
  await expect.poll(() => drainFinished, { timeout: 30_000 }).toBe(true)
  bob.owner.dispose()
  releaseCreate()
  await bob.owner.drained()
  await recovery.catch(() => {})
  bob.hooks.beforePeer = undefined
  const row = await bob.fixture.device.groups.loadState(destination)
  if (row === null || row.deleted || row.state === null) throw new Error('Missing switched state')
  const state = decodeClientState(row.state)
  if (state === undefined) throw new Error('Invalid switched state')
  const handle = await restoreGroup({
    state,
    credential: row.credential,
    ledgerEntries: row.ledger,
    options: bob.fixture.environment.options,
  })
  const ledger = await s.alice.mls.getLedger()
  await handle.bootstrapLedger({ tokens: ledger })
  const rotated = (await commitKeyRotation(handle)).newGroup
  await bob.fixture.installRows({
    key: destination,
    state: {
      ...row,
      version: row.version + 1,
      epoch: Number(rotated.epoch),
      epochAuthenticator: rotated.state.keySchedule.epochAuthenticator.slice(),
      state: encodeClientState(rotated.state),
      ledger: rotated.ledgerTokens,
    },
    trust: await recoveryTrustFor(
      rotated,
      destination,
      await bob.fixture.device.groups.loadTrust(bob.key.groupID),
    ),
  })
  await bob.restart()
  await expect.poll(async () => (await bob.control.load()).rejoin, { timeout: 30_000 }).toBeNull()
  expect(await bob.mls.readEpoch()).toBe(Number(rotated.epoch))
  expect((await bob.control.load()).outcomes).toContainEqual(outcome)
  expect((await bob.control.load()).welcomes).toEqual([welcome])
  const delivered: Array<string> = []
  expect(
    await bob.fixture.serveRetiredWelcomes(bob.key, async ({ opID }) => {
      delivered.push(opID)
    }),
  ).toMatchObject({ remaining: [], failures: [] })
  expect(delivered).toEqual(['owed-invite'])
  await bob.restart()
  expect((await bob.control.load()).outcomes.filter(({ id }) => id === outcome.id)).toEqual([
    outcome,
  ])
  expect((await bob.control.load()).welcomes).toEqual([])
})
