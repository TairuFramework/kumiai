import { capabilityDigest } from '@kokuin/capability'
import { createControllerIdentity } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import { createCrashingStorage } from '@kumiai/device-testing'
import {
  commitLedgerEntries,
  createKeyPackageBundle,
  encodeGroupAnchor,
  type GroupHandle,
  mintLeafCapability,
  mintTrustedGrant,
  processWelcome,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createGroupCrypto, simpleHandleAccess } from '@kumiai/mls-rpc'
import { boundAuthor, independentPeer } from '@kumiai/mls-rpc-testing'
import {
  commitTopic,
  decodeHandshakeFrame,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { deviceIdentity } from './fixtures/device.js'
import {
  controllerActive,
  controllerHubURL,
  controllerTogether,
  deviceControllerFixture,
} from './fixtures/device-controllers.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})
const waitFor = (fn: () => unknown) => vi.waitFor(fn, { timeout: 25_000 })
const isCommit = (payload: Uint8Array) => {
  try {
    return decodeHandshakeFrame(payload).kind === HANDSHAKE_KIND.commit
  } catch {
    return false
  }
}

test('a group with memberships only, from creation on', async () => {
  const f = await deviceControllerFixture(cleanup)
  const devices = await Promise.all([0, 1, 2].map((index) => f.open(index)))
  const first = devices[0]
  if (first == null) throw new Error('Missing creator')
  const group = await first.createGroup({
    hub: controllerHubURL,
    anchored: false,
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  const groups = [group]
  await controllerActive(group)
  for (const index of [1, 2]) {
    const device = devices[index]
    if (device == null) throw new Error('Missing member')
    const { request } = await device.prepareJoin({
      controller: { ...(await f.bindingFor(index)), controllerLog: f.log },
    })
    const bytes = await group.invite(request)
    expect((await device.readInvite(bytes)).controller).toBe(f.controllerID)
    groups.push(await device.join(bytes))
  }
  await controllerTogether(...groups)
  for (const [index, sender] of groups.entries()) {
    const before = [...f.notes]
    await sender.protocol('app').dispatch('note')
    await waitFor(() => {
      for (const other of [0, 1, 2])
        if (other !== index) expect(f.notes[other]).toBe((before[other] ?? 0) + 1)
    })
  }
  const identity = f.identities[2]
  const member = groups[2]
  if (identity == null || member == null) throw new Error('Missing member')
  const token = await signLedgerEntry({
    identity,
    entry: { type: 'app', groupID: group.id, subject: identity.id, value: 'from a member' },
  })
  await member.commitLedger({ tokens: [token] })
  await member.renewBinding(await f.bindingFor(2))
  await controllerTogether(...groups)
  for (const group of groups)
    expect((await group.snapshot()).ledger.map(({ token }) => token)).toContain(token)
  await first.dispose()
  const reopened = await f.open(0)
  const restored = reopened.group(group.id)
  if (restored == null) throw new Error('Missing restored group')
  await controllerActive(restored)
  expect(await restored.recover()).toMatchObject({ advanced: true })
  await controllerTogether(restored, ...groups.slice(1))
})

test.each(['invite', 'commitLedger', 'commit', 'remove', 'renewBinding'] as const)(
  'admitCommit runs before %s publishes and a throwing hook stores nothing',
  async (method) => {
    const f = await deviceControllerFixture(cleanup)
    const controlled = method !== 'remove'
    const admitted: Array<{ kind: string; before: number }> = []
    let refuse = false
    let publications = 0
    const publish = f.wire.store.publish.bind(f.wire.store)
    vi.spyOn(f.wire.store, 'publish').mockImplementation(async (params) => {
      if (isCommit(params.payload)) publications++
      return publish(params)
    })
    const error = new Error('app refused')
    const device = await f.open(0, {
      hooks: {
        admitCommit: async (_tx, notice) => {
          admitted.push({ kind: notice.kind, before: publications })
          if (refuse) throw error
        },
      },
    })
    const other = await f.open(1)
    const group = await device.createGroup({
      hub: controllerHubURL,
      anchored: false,
      ...(controlled ? { controller: { ...(await f.bindingFor(0)), log: f.log } } : {}),
    })
    await controllerActive(group)
    const prepare = async () =>
      other.prepareJoin(
        controlled ? { controller: { ...(await f.bindingFor(1)), controllerLog: f.log } } : {},
      )
    if (method === 'remove') {
      const { request } = await prepare()
      await other.join(await group.invite(request))
    }
    const identity = f.identities[0]
    const target = f.identities[1]
    const storage = f.storage[0]
    if (identity == null || target == null || storage == null) throw new Error('Missing member')
    const run = async () => {
      const token = await signLedgerEntry({
        identity,
        entry: { type: 'app', groupID: group.id, subject: identity.id, value: crypto.randomUUID() },
      })
      if (method === 'invite') {
        const { request } = await prepare()
        await group.invite(request)
      } else if (method === 'commitLedger') await group.commitLedger({ tokens: [token] })
      else if (method === 'commit')
        await group.commit({
          build: async ({ group }) => ({
            kind: 'ledger',
            result: await commitLedgerEntries({ group, identity, tokens: [token] }),
          }),
        })
      else if (method === 'remove') await group.remove(target.id)
      else await group.renewBinding(await f.bindingFor(0, 'management'))
    }
    admitted.length = 0
    refuse = true
    const before = publications
    const epoch = (await group.snapshot()).epoch
    await expect(run()).rejects.toBe(error)
    expect(publications).toBe(before)
    expect((await group.snapshot()).epoch).toBe(epoch)
    expect(await (await storage.group(storage.base, group.id)).commitJournal.get()).toBeNull()
    admitted.length = 0
    refuse = false
    await run()
    expect(admitted).toEqual([
      {
        kind:
          method === 'commit' || method === 'commitLedger'
            ? 'ledger'
            : method === 'renewBinding'
              ? 'renew'
              : method,
        before,
      },
    ])
    expect(publications).toBe(before + 1)
  },
)

test('ordinary controller-bound hub signers are refused and management local switches write none', async () => {
  const f = await deviceControllerFixture(cleanup, { initialMembers: 3 })
  const device = await f.open(3)
  const other = await f.open(1)
  const identity = f.identities[3]
  const base = f.storage[3]
  if (identity == null || base == null) throw new Error('Missing creator')
  const group = await device.createGroup({
    hub: controllerHubURL,
    anchored: false,
    controller: { ...(await f.bindingFor(3, 'controller')), log: f.log },
  })
  await controllerActive(group)
  const token = await signLedgerEntry({
    identity,
    entry: {
      type: 'kumiai.hub',
      groupID: group.id,
      subject: group.id,
      value: {
        hubURL: 'https://other.example/',
        hubStoreID: 'other',
        serverDID: f.wire.identity.id,
      },
    },
  })
  const { request } = await other.prepareJoin({
    controller: { ...(await f.bindingFor(1)), controllerLog: f.log },
  })
  const epoch = (await group.snapshot()).epoch
  await expect(group.commitLedger({ tokens: [token] })).rejects.toThrow()
  await expect(group.invite(request, { ledgerEntries: [token] })).rejects.toThrow()
  await expect(
    group.commit({
      build: async ({ group }) => ({
        kind: 'ledger',
        result: await commitLedgerEntries({ group, identity, tokens: [token] }),
      }),
    }),
  ).rejects.toThrow()
  await expect(group.setHub({ hub: 'https://other.example/' })).rejects.toMatchObject({
    reason: 'HUB_CHANGE_DENIED',
  })
  expect((await group.snapshot()).epoch).toBe(epoch)
  expect(await (await base.group(base.base, group.id)).commitJournal.get()).toBeNull()
  const local = await device.createGroup({
    controller: { ...(await f.bindingFor(3, 'controller')), log: f.log },
  })
  await expect(local.setHub({ hub: controllerHubURL })).rejects.toMatchObject({
    reason: 'HUB_CHANGE_DENIED',
  })
  const managed = await other.createGroup({
    controller: { ...(await f.bindingFor(1)), log: f.log },
  })
  const ledger = (await managed.snapshot()).ledger
  await managed.setHub({ hub: controllerHubURL })
  expect((await managed.snapshot()).ledger).toEqual(ledger)
})

test.each(['create', 'invite', 'join', 'renewal'] as const)(
  'a crash at every durable write of controller %s',
  async (operation) => {
    let boundaries = 0
    for (let boundary = 0; boundary <= boundaries; boundary++) {
      const offset = cleanup.length
      const f = await deviceControllerFixture(cleanup)
      const actorIndex = operation === 'join' ? 1 : 0
      const base = f.storage[actorIndex]
      if (base == null) throw new Error('Missing storage')
      const crash = createCrashingStorage(base)
      let encoded: Uint8Array | undefined
      let notices = 0
      const actor = await f.open(actorIndex, {
        storage: { ...crash.storage, resolveControllerChain: base.resolveControllerChain },
        hooks: {
          admitCommit: async (_tx, notice) => {
            if (notice.invite != null) encoded = notice.invite
          },
          commitLost: async (tx) => {
            base.onCommit(tx, () => {
              notices++
            })
          },
        },
      })
      const creator = actorIndex === 0 ? actor : await f.open(0)
      const recipient = actorIndex === 1 ? actor : await f.open(1)
      const groupID = `controller-crash-${operation}`
      const creation = {
        groupID,
        hub: controllerHubURL,
        anchored: false as const,
        controller: { ...(await f.bindingFor(0)), log: f.log },
      }
      const group = operation === 'create' ? undefined : await creator.createGroup(creation)
      if (group != null) await controllerActive(group)
      const pending =
        operation === 'invite' || operation === 'join'
          ? await recipient.prepareJoin({
              controller: { ...(await f.bindingFor(1)), controllerLog: f.log },
            })
          : undefined
      if (operation === 'join' && group != null && pending != null)
        encoded = await group.invite(pending.request)
      const renewal = await f.bindingFor(0, 'management')
      const initial = crash.writes()
      if (boundary > 0) crash.crashAfter(boundary)
      let finished = false
      let runError: unknown
      const run = (async () => {
        if (operation === 'create') await creator.createGroup(creation)
        else if (operation === 'invite' && group != null && pending != null)
          encoded = await group.invite(pending.request)
        else if (operation === 'join' && encoded != null) await recipient.join(encoded)
        else if (operation === 'renewal' && group != null) await group.renewBinding(renewal)
        else throw new Error('Missing operation input')
      })().then(
        () => {
          finished = true
        },
        (error: unknown) => {
          runError = error
          finished = true
        },
      )
      await waitFor(() =>
        expect(finished || (boundary > 0 && crash.writes() >= initial + boundary)).toBe(true),
      )
      if (boundary === 0) boundaries = crash.writes() - initial
      await actor.dispose().catch(() => {})
      await run
      const record = await (await base.device(base.base)).groups.get(groupID)
      const row = await (await base.store(base.base)).get(groupID)
      const storedAttempt = await (await base.group(base.base, groupID)).commitJournal.get()
      const durableRenewal =
        storedAttempt?.kind === 'renew' ||
        record?.installedPublishID != null ||
        record?.receipts.some((receipt) => receipt.kind === 'renew') === true
      expect(record == null).toBe(row == null)
      const reopened = await f.open(actorIndex)
      const restored = reopened.group(groupID)
      if (record != null) {
        if (restored == null) throw new Error('Missing restored group')
        await controllerActive(restored)
        await waitFor(async () => {
          expect(await (await base.group(base.base, groupID)).commitJournal.get()).toBeNull()
          expect((await (await base.device(base.base)).groups.get(groupID))?.receipts).toEqual([])
        })
        if (operation === 'renewal') {
          const installed =
            (await restored.snapshot()).bindings.get(normalizeDID(f.identities[0]?.id ?? ''))
              ?.capabilityDigest === renewal.binding.capabilityDigest
          const reported = (f.lost[0] ?? []).filter((notice) => notice.kind === 'renew')
          expect(Number(installed) + reported.length).toBe(durableRenewal ? 1 : 0)
          if (!durableRenewal) expect(runError).toBeDefined()
          if (reported.length > 0) expect(reported[0]?.renewal).toEqual(renewal)
        }
        if (operation === 'invite' && encoded != null) {
          const joined = await recipient.join(encoded)
          await controllerActive(joined)
        }
      } else if (operation === 'join' && encoded != null) {
        const joined = await reopened.join(encoded)
        await controllerActive(joined)
      }
      expect(notices).toBeLessThanOrEqual(1)
      for (const close of cleanup.splice(offset).reverse()) await close()
    }
    expect(boundaries).toBeGreaterThan(0)
  },
  120_000,
)

test.each([
  { invalid: 'delegated grant', directGrantsOnly: true },
  { invalid: 'delegated grant', directGrantsOnly: false },
  { invalid: 'hub entry', directGrantsOnly: true },
] as const)(
  'an independent $invalid is judged with directGrantsOnly=$directGrantsOnly',
  async ({ invalid, directGrantsOnly }) => {
    const f = await deviceControllerFixture(cleanup, {
      initialMembers: invalid === 'hub entry' ? 3 : 4,
    })
    const identity = f.identities[0]
    if (identity == null) throw new Error('Missing author')
    const binding = await f.bindingFor(0, 'controller')
    const groupID = `independent-${invalid}`
    const author = await boundAuthor({
      identity,
      ...binding,
      log: f.log,
      groupID,
      ...(directGrantsOnly ? { directGrantsOnly: true } : {}),
    })
    const handles: Array<GroupHandle> = []
    for (const index of [1, 2, 3]) {
      const receiver = f.identities[index]
      const base = f.storage[index]
      if (receiver == null || base == null) throw new Error('Missing receiver')
      const controller = await f.bindingFor(
        index,
        invalid === 'hub entry' && index === 3 ? 'controller' : 'membership',
      )
      const bundle = await createKeyPackageBundle({
        identity: receiver,
        now: Date.now,
        controller: controller.binding,
        capabilityTokens: controller.capabilityTokens,
        controllerLog: f.log,
        resolveControllerChain: base.resolveControllerChain?.(base.base),
      })
      const added = await author.add(bundle.publicPackage)
      if (added.welcome == null) throw new Error('Missing Welcome')
      for (const handle of handles)
        await handle.processMessage({
          message: added.message,
          resolveCarriedTokens: async () => binding.capabilityTokens,
        })
      const { group } = await processWelcome({
        identity: receiver,
        invite: {
          groupID,
          inviterID: identity.id,
          recipientDID: receiver.id,
          ledgerEntries: author.tokens,
        },
        welcome: added.welcome,
        keyPackageBundle: bundle,
        options: { resolveControllerChain: base.resolveControllerChain?.(base.base) },
      })
      handles.push(group)
    }
    const storeID = await f.wire.store.storeID()
    for (const [offset, handle] of handles.entries()) {
      const base = f.storage[offset + 1]
      if (base == null) throw new Error('Missing storage')
      await base.withTransaction(base.base, async (tx) => {
        expect(
          await (await base.device(tx)).groups.insert({
            groupID,
            revision: 0,
            status: 'active',
            membership: 0,
            anchored: false,
            anchor: encodeGroupAnchor(handle.anchor),
            hubStoreID: null,
            designatedHubURL: controllerHubURL,
            source: { hubURL: controllerHubURL, hubStoreID: storeID, logSource: `hub:${storeID}` },
            hubChange: null,
            installedPublishID: null,
            receipts: [],
          }),
        ).toBe(true)
        expect(
          await (await base.store(tx)).save({
            groupID,
            serialized: serializeGroupState(handle),
            stateVersion: 0,
            expected: null,
          }),
        ).toBe(true)
      })
    }
    const devices = await Promise.all([1, 2, 3].map((index) => f.open(index)))
    const groups = devices.map((device) => {
      const group = device.group(groupID)
      if (group == null) throw new Error('Missing group')
      return group
    })
    await controllerActive(...groups)
    await devices[1]?.dispose()
    const restarted = await f.open(2)
    await devices[2]?.dispose()
    const sample = handles[0]
    if (sample == null) throw new Error('Missing state')
    let tokens: Array<string> = []
    let entries: Array<string> = []
    let commit: Uint8Array
    let refusedDID: string | undefined
    if (invalid === 'delegated grant') {
      const outsider = await deviceIdentity()
      refusedDID = normalizeDID(outsider.id)
      const intermediary = await deviceIdentity()
      const controller = await createControllerIdentity({ seed: f.seed, profile: 0, log: f.log })
      const issuedAt = Date.now()
      const now = () => issuedAt
      const exp = Math.floor(issuedAt / 1000) + 3600
      const parent = await mintTrustedGrant({
        signer: controller,
        controllerID: f.controllerID,
        audience: intermediary.id,
        leafKey: intermediary.writeKey.publicKey,
        now,
        exp,
      })
      const token = await mintLeafCapability({
        signer: intermediary,
        controllerID: f.controllerID,
        audience: outsider.id,
        leafKey: outsider.writeKey.publicKey,
        parent,
        now,
        exp,
      })
      const holder = await mintTrustedGrant({
        signer: controller,
        controllerID: f.controllerID,
        audience: outsider.id,
        leafKey: outsider.writeKey.publicKey,
        now,
        exp,
      })
      tokens = [token, parent, holder]
      const peer = await independentPeer({
        identity: outsider,
        controller: {
          id: f.controllerID,
          head: f.head,
          capabilityDigest: capabilityDigest(token),
          holderGrantDigest: capabilityDigest(holder),
        },
        capabilityTokens: tokens,
      })
      commit = (await author.add(peer.bundle.publicPackage)).message
    } else {
      const ordinary = f.identities[3]
      if (ordinary == null) throw new Error('Missing ordinary signer')
      entries = [
        await signLedgerEntry({
          identity: ordinary,
          entry: {
            type: 'kumiai.hub',
            groupID,
            subject: groupID,
            value: {
              hubURL: 'https://other.example/',
              hubStoreID: 'other',
              serverDID: f.wire.identity.id,
            },
          },
        }),
      ]
      commit = (await author.commit({ proposals: [], entries })).message
    }
    const crypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => sample, adopt: () => {} }),
    })
    const { sealed } = await crypto.sealEntries(encodeLedgerEntries({ entries, tokens }))
    const adapter = f.wire.connect(identity).adapter
    const topicID = commitTopic(await sample.deriveRecoverySecret())
    await adapter.publish({
      senderDID: identity.id,
      retain: 'log',
      topicID,
      publishID: 'independent-commit',
      expectedHead: null,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
      }),
    })
    const last = await f.open(3)
    const receivers = [devices[0], restarted, last].map((device) => {
      const group = device?.group(groupID)
      if (group == null) throw new Error('Missing receiver')
      return group
    })
    for (const group of receivers) await group.catchUp().catch(() => {})
    for (const group of receivers) {
      const snapshot = await group.snapshot()
      const allowed = invalid === 'delegated grant' && !directGrantsOnly
      expect(snapshot.epoch).toBe(Number(sample.epoch) + Number(allowed))
      if (refusedDID != null)
        expect(snapshot.members.some(({ id }) => normalizeDID(id) === refusedDID)).toBe(allowed)
      expect(group.hubURL).toBe(controllerHubURL)
    }
  },
)

test.each(
  (['catchUp', 'background'] as const).flatMap((path) => [
    { path, accepted: true },
    { path, accepted: false },
  ]),
)(
  'a renewal handles concurrent $path after accepted=$accepted',
  async ({ path, accepted }) => {
    const f = await deviceControllerFixture(cleanup)
    const base = f.storage[0]
    if (base == null) throw new Error('Missing storage')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let afterPublish = false
    let held = false
    const storage = {
      ...base,
      device: async (scope: typeof base.base) => {
        const port = await base.device(scope)
        return {
          ...port,
          groups: {
            ...port.groups,
            get: async (id: string) => {
              const entry =
                afterPublish && !held && scope !== base.base
                  ? await (await base.group(scope, id)).commitJournal.get()
                  : null
              if (entry?.kind === 'renew' && entry.acceptedAs == null) {
                held = true
                entered.resolve()
                await release.promise
              }
              return port.groups.get(id)
            },
          },
        }
      },
    }
    let admissions = 0
    const first = await f.open(0, {
      storage,
      hooks: {
        admitCommit: async (_tx, notice) => {
          if (notice.kind === 'renew') admissions++
        },
      },
    })
    const other = await f.open(1)
    const group = await first.createGroup({
      hub: controllerHubURL,
      anchored: false,
      controller: { ...(await f.bindingFor(0)), log: f.log },
    })
    await controllerActive(group)
    const { request } = await other.prepareJoin({
      controller: { ...(await f.bindingFor(1)), controllerLog: f.log },
    })
    const joined = await other.join(await group.invite(request))
    await controllerTogether(group, joined)
    let drop = true
    const publish = f.wire.store.publish.bind(f.wire.store)
    vi.spyOn(f.wire.store, 'publish').mockImplementation(async (params) => {
      if (drop && isCommit(params.payload)) {
        drop = false
        afterPublish = true
        if (accepted) await publish(params)
        throw new Error('publication acknowledgement lost')
      }
      return publish(params)
    })
    const renewal = await f.bindingFor(0, 'management')
    const result = group.renewBinding(renewal)
    try {
      await entered.promise
      if (!accepted) {
        const identity = f.identities[1]
        if (identity == null) throw new Error('Missing winner')
        const token = await signLedgerEntry({
          identity,
          entry: { type: 'app', groupID: group.id, subject: identity.id, value: 'winner' },
        })
        await joined.commitLedger({ tokens: [token] })
      }
      if (path === 'catchUp') await group.catchUp()
      else {
        await group.protocol('app').dispatch('note')
        await waitFor(async () =>
          expect(
            (await (await base.group(base.base, group.id)).commitJournal.get())?.publishID,
          ).toBeUndefined(),
        )
      }
      release.resolve()
      await result
      await joined.catchUp()
      await controllerTogether(group, joined)
      const identity = f.identities[0]
      if (identity == null) throw new Error('Missing identity')
      for (const member of [group, joined])
        expect(
          (await member.snapshot()).bindings.get(normalizeDID(identity.id))?.capabilityDigest,
        ).toBe(renewal.binding.capabilityDigest)
      expect(admissions).toBe(accepted ? 1 : 2)
      expect(f.lost[0]).toEqual([])
    } finally {
      release.resolve()
      await first.dispose().catch(() => {})
      await result.catch(() => {})
    }
  },
  40_000,
)

test.each(['late acceptance', 'another commit'] as const)(
  'a retained refused renewal waits for %s over the real hub',
  async (ending) => {
    const f = await deviceControllerFixture(cleanup)
    const base = f.storage[0]
    const identity = f.identities[0]
    if (base == null || identity == null) throw new Error('Missing member')
    let refuse = false
    const admitted: Array<string> = []
    const device = await f.open(0, {
      hooks: {
        admitCommit: async (_tx, notice) => {
          if (notice.kind !== 'renew') return
          admitted.push(notice.publishID)
          if (refuse) throw new Error('app refuses the stored renewal')
        },
      },
    })
    const other = await f.open(1)
    const group = await device.createGroup({
      hub: controllerHubURL,
      anchored: false,
      controller: { ...(await f.bindingFor(0)), log: f.log },
    })
    await controllerActive(group)
    const { request } = await other.prepareJoin({
      controller: { ...(await f.bindingFor(1)), controllerLog: f.log },
    })
    const joined = await other.join(await group.invite(request))
    await controllerTogether(group, joined)
    let drop = true
    const publish = f.wire.store.publish.bind(f.wire.store)
    vi.spyOn(f.wire.store, 'publish').mockImplementation(async (params) => {
      if (drop && isCommit(params.payload)) {
        drop = false
        refuse = true
        throw new Error('publication reply lost')
      }
      return publish(params)
    })
    let ended = false
    const result = group.renewBinding(await f.bindingFor(0, 'management'))
    const checked = result.then(
      () => {
        ended = true
        return 'installed'
      },
      (error: unknown) => {
        ended = true
        return error
      },
    )
    const ports = await base.group(base.base, group.id)
    await waitFor(async () => {
      expect((await ports.commitJournal.listRefused()).length).toBe(1)
      expect(f.lost[0]?.length).toBe(1)
    })
    expect(ended).toBe(false)
    const accepted = f.wire.publicationAttempts.at(-1)
    if (accepted == null) throw new Error('Missing publication')
    if (ending === 'late acceptance') {
      await f.wire.connect(identity).adapter.publish({
        senderDID: identity.id,
        retain: 'log',
        topicID: accepted.topicID,
        payload: accepted.payload,
        expectedHead: accepted.expectedHead,
        publishID: accepted.publishID,
      })
      await group.catchUp()
      expect(await checked).toBe('installed')
    } else {
      const winner = f.identities[1]
      if (winner == null) throw new Error('Missing winner')
      const token = await signLedgerEntry({
        identity: winner,
        entry: { type: 'app', groupID: group.id, subject: winner.id, value: 'winner' },
      })
      await joined.commitLedger({ tokens: [token] })
      expect(await checked).toMatchObject({ name: 'CommitLostError' })
    }
    await joined.catchUp()
    await controllerTogether(group, joined)
    expect(f.lost[0]?.length).toBe(1)
    expect(new Set(admitted).size).toBe(1)
    expect((await ports.commitJournal.listRefused()).length).toBe(0)
  },
  40_000,
)

test('controller creation metadata survives joining, restart and recovery', async () => {
  const f = await deviceControllerFixture(cleanup)
  const first = await f.open(0)
  const second = await f.open(1)
  const anchorApp = { kind: 'controller', nested: [true, null] }
  const group = await first.createGroup({
    hub: controllerHubURL,
    anchored: false,
    controller: { ...(await f.bindingFor(0)), log: f.log },
    anchorApp,
  })
  const { request } = await second.prepareJoin({
    controller: { ...(await f.bindingFor(1)), controllerLog: f.log },
  })
  const joined = await second.join(await group.invite(request))
  expect((await joined.snapshot()).anchor?.app).toEqual(anchorApp)
  await second.dispose()
  const reopened = await f.open(1)
  const restored = reopened.group(group.id)
  if (restored == null) throw new Error('Missing restored group')
  expect((await restored.snapshot()).anchor?.app).toEqual(anchorApp)
  await controllerActive(restored)
  await restored.recover()
  expect((await restored.snapshot()).anchor?.app).toEqual(anchorApp)
})
