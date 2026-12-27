import { createCrashingStorage } from '@kumiai/device-testing'
import { DEVICE_ENTRY_TYPE, publishControllerLog, revokeWithProof } from '@kumiai/mls'
import type { GroupPeerCommitParams } from '@kumiai/rpc'
import { decodeOwedIntent, encodeOwedIntent } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { encodeCommitRecord } from '../src/commit-record.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { buildRequiredCommit } from './fixtures/commit.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, waitFor } from './fixtures/team.js'

test('a log entry in a stored ledger receipt is sent again', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const creator = f.members[0]
  const device = f.devices[0]
  if (creator == null || device == null) throw new Error('Missing creator')
  await device.dispose()
  const runtime = createRuntime()
  const storage = creator.base
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const commits = createDeviceGroupCommits({
    device: { identity: creator.identity, storage, runtime, protocols: {}, handlers: () => ({}) },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  const { log } = await f.extendLog()
  const written: Array<Array<string>> = []
  let first = true
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async () => {},
    commit: async ({ build }: GroupPeerCommitParams) => {
      const built = await buildRequiredCommit(build)
      const { commit, tokens, bodies, kind, journal } = built
      const publishID = first ? 'losing' : 'reenacted'
      written.push(bodies)
      await commits.journal.put({
        commit,
        tokens,
        bodies,
        kind,
        journal,
        publishID,
        expectedHead: null,
        epoch: registry.registry.groupEpoch(f.groupID) ?? 0,
      })
      if (first) {
        first = false
        await commits.journal.clear({ publishID, outcome: 'lost' })
        expect((await creator.read(f.groupID)).receipts).toMatchObject([{ kind: 'ledger', bodies }])
        return { lost: { kind: 'ledger' as const, tokens: bodies, journal } }
      }
      await commits.journal.markAccepted({ publishID, sequenceID: 'accepted' })
      await built.onAccepted()
      await commits.journal.clear({ publishID, outcome: 'installed' })
      return {}
    },
  }
  await commits
    .commit(peer, {
      build: async ({ group }) => {
        const result = await publishControllerLog({ group, identity: creator.identity, log })
        if (result == null) throw new Error('Missing log delta')
        return { kind: 'ledger', result }
      },
    })
    .catch((error: unknown) => {
      expect(error).toMatchObject({ name: 'CommitLostError' })
    })
  expect(written).toHaveLength(2)
  expect(written[0]?.length).toBeGreaterThan(0)
  expect(written[1]).toEqual(written[0])
  expect(
    (await registry.snapshot(f.groupID)).registry.controllers.get(f.controllerID)?.recordedLog
      ?.events,
  ).toEqual(log.events)
  await registry.registry.dispose()
})

test('renewal settlement recognises exactly the installed binding', async () => {
  const f = await createControllerTeam({ kinds: ['membership'] })
  const member = f.members[0]
  const device = f.devices[0]
  const renewal = f.bindings[0]
  if (member == null || device == null || renewal == null) throw new Error('Missing creator')
  await device.dispose()
  const storage = member.base
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const notices: Array<DeviceCommitNotice> = []
  const commits = createDeviceGroupCommits({
    device: {
      identity: member.identity,
      storage,
      runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (_tx, notice) => {
          notices.push(notice)
        },
      },
    },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  const candidate = (await member.stored(f.groupID)).serialized
  const values = [
    renewal.binding,
    { ...renewal.binding, id: 'did:kokuin:other' },
    { ...renewal.binding, head: { ...renewal.binding.head, sequence: 1 } },
    { ...renewal.binding, capabilityDigest: 'other' },
    { ...renewal.binding, holderGrantDigest: 'other' },
    { ...renewal.binding, member: { add: 'other', g: 0 } },
    { ...renewal.binding, iat: (renewal.binding.iat ?? 0) + 1 },
  ]
  for (const [index, binding] of values.entries()) {
    const publishID = `renewal-${index}`
    await commits.journal.put({
      kind: 'renew',
      publishID,
      expectedHead: null,
      epoch: candidate.epoch,
      commit: new Uint8Array([1]),
      bodies: [],
      tokens: [],
      journal: encodeCommitRecord({
        kind: 'renew',
        candidate,
        added: [],
        removed: [],
        renewal: { ...renewal, binding },
      }),
    })
    await commits.journal.clear({ publishID, outcome: 'lost' })
    await commits.settle()
  }
  expect(notices.map(({ publishID }) => publishID)).toEqual(
    values.slice(1).map((_, index) => `renewal-${index + 1}`),
  )
  await registry.registry.dispose()
})

test.each(['log', 'revoke', 'reset'] as const)(
  'a %s entry withheld before a crash is withheld again after it',
  async (operation) => {
    const f = await createControllerTeam({ kinds: ['controller', 'management'] })
    const creator = f.members[0]
    const device = f.devices[0]
    const other = f.groups[1]
    if (creator == null || device == null || other == null) throw new Error('Missing creator')
    await device.dispose()
    const log =
      operation === 'log'
        ? (await f.extendLog()).log
        : operation === 'revoke'
          ? (await f.removeManager()).log
          : await f.resetLog(2)
    if (operation === 'reset') {
      const preparationDevice = await creator.open()
      await groupOf(preparationDevice, f.groupID).renewBinding(
        await f.bindingFor({ member: creator, kind: 'controller' }),
      )
      await preparationDevice.dispose()
    }
    const held = await creator.handle(f.groupID)
    const result =
      operation === 'log'
        ? await publishControllerLog({ group: held, identity: creator.identity, log })
        : await revokeWithProof({
            group: held,
            identity: creator.identity,
            log,
            ...(operation === 'reset'
              ? { reset: true }
              : { remove: [{ did: f.first.member.did, add: f.first.add }] }),
          }).then((built) => {
            if (built.status !== 'built') throw new Error('Missing proof')
            return built.result
          })
    if (result == null) throw new Error('Missing log delta')
    const withheld = result.newGroup.ledger
      .slice(held.ledger.length)
      .filter(({ verified }) => verified.entry.type === DEVICE_ENTRY_TYPE)
      .map(({ token }) => token)
    expect(withheld.length).toBeGreaterThan(0)
    let interrupted = 0
    for (let boundary = 1; ; boundary++) {
      const app = await creator.sign(f.groupID, {
        type: 'app',
        subject: creator.did,
        value: `crash-${boundary}`,
      })
      const { recoveryJournal } = await creator.ports(f.groupID)
      await recoveryJournal.putIntent(
        encodeOwedIntent({ owed: [...withheld, app], awaitingBootstrap: null }),
      )
      const crash = createCrashingStorage(creator.base)
      crash.crashAfter(boundary)
      const storage = {
        ...crash.storage,
        resolveControllerChain: creator.base.resolveControllerChain,
      }
      const opened = await creator.open({ storage }).catch(() => null)
      const crashed = () =>
        crash.storage.device(crash.storage.base).then(
          () => false,
          () => true,
        )
      await waitFor(async () => {
        if (await crashed()) return
        const intent = await recoveryJournal.getIntent()
        expect(intent == null ? [] : (decodeOwedIntent(intent).owed ?? [])).toEqual([])
        expect(opened?.group(f.groupID)?.health().activation).toBe('active')
      })
      const isCrashed = await crashed()
      await opened?.dispose().catch(() => {})
      const intent = await recoveryJournal.getIntent()
      if (
        intent != null &&
        withheld.some((token) => decodeOwedIntent(intent).owed?.includes(token))
      )
        interrupted++
      const restarted = await creator.open()
      await active(groupOf(restarted, f.groupID))
      await waitFor(async () => {
        const intent = await recoveryJournal.getIntent()
        expect(intent == null ? [] : (decodeOwedIntent(intent).owed ?? [])).toEqual([])
        expect((await other.snapshot()).ledger.map(({ token }) => token)).toContain(app)
      })
      const tokens = (await groupOf(restarted, f.groupID).snapshot()).ledger.map(
        ({ token }) => token,
      )
      expect(tokens.some((token) => withheld.includes(token))).toBe(false)
      expect(tokens.filter((token) => token === app)).toEqual([app])
      const received = (await other.snapshot()).ledger.map(({ token }) => token)
      expect(received.filter((token) => token === app)).toEqual([app])
      expect(received.some((token) => withheld.includes(token))).toBe(false)
      expect(creator.lost).toEqual([])
      await restarted.dispose()
      if (!isCrashed) {
        expect(interrupted).toBeGreaterThan(0)
        break
      }
    }
  },
  180_000,
)
