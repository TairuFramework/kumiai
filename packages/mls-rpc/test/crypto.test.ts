import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  GroupHandle,
  type Invite,
  ledgerEntryDigest,
  processWelcome,
  removeMember,
} from '@kumiai/mls'
import { createGroupPeer } from '@kumiai/rpc'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto, ENTRY_SEAL_LABEL } from '../src/crypto.js'
import { guardedReplace } from '../src/index.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { FakeHub } from './fixtures/fake-hub.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const utf8 = new TextEncoder()

const LABEL = 'kumiai/mls-rpc-test/export'
const OTHER_LABEL = 'kumiai/mls-rpc-test/export-other'

async function twoMemberGroup(groupID: string) {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }

  const { group: created } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID,
      resolveLedgerEntries,
    }),
  )
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  publish(invite)
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
  const added = await commitInvite({
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveLedgerEntries },
  })
  return { alice, bob, aliceGroup: added.newGroup, bobGroup, publish, resolveLedgerEntries }
}

async function addMember(params: {
  group: GroupHandle
  admin: OwnIdentity
  invitee: OwnIdentity
  publish: (invite: Invite) => void
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
}): Promise<{ adminGroup: GroupHandle; joinedGroup: GroupHandle }> {
  const { invite } = await createInvite({
    group: params.group,
    identity: params.admin,
    recipientDID: params.invitee.id,
    permission: 'member',
  })
  params.publish(invite)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: params.invitee }),
  )
  const added = await commitInvite({
    now: Date.now,
    group: params.group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joinedGroup } = await processWelcome({
    identity: params.invitee,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveLedgerEntries: params.resolveLedgerEntries },
  })
  return { adminGroup: added.newGroup, joinedGroup }
}

function cryptoOver(initial: GroupHandle) {
  let handle = initial
  const access = simpleHandleAccess({
    handle: () => handle,
    adopt: (next) => {
      handle = next
    },
  })
  return {
    crypto: createGroupCrypto({ access }),
    adopt: (next: GroupHandle) => guardedReplace({ access, next }),
    current: () => handle,
  }
}

describe('createGroupCrypto', () => {
  test('wipes each exported ledger key after seal and open, including failed open', async () => {
    const keys: Array<Uint8Array> = []
    const { group: handle } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity: randomIdentity(),
        groupID: 'entry-key-wiping',
      }),
    )
    vi.spyOn(handle, 'exportSecret').mockImplementation(async () => {
      const key = new Uint8Array(32).fill(7)
      keys.push(key)
      return key
    })
    const access = simpleHandleAccess({ handle: () => handle, adopt: () => {} })
    const crypto = createGroupCrypto({ access })
    await access.read((handle) => {
      expect(handle).toBeInstanceOf(GroupHandle)
    })
    const { sealed, epoch } = await crypto.sealEntries(utf8.encode('entries'))
    expect(epoch).toBe(Number(handle.epoch))
    expect(keys[0]?.every((byte) => byte === 0)).toBe(true)
    expect(await crypto.openEntries(sealed)).toEqual(utf8.encode('entries'))
    expect(keys[1]?.every((byte) => byte === 0)).toBe(true)
    sealed[sealed.length - 1] = (sealed[sealed.length - 1] as number) ^ 1
    await expect(crypto.openEntries(sealed)).rejects.toThrow()
    expect(keys[2]?.every((byte) => byte === 0)).toBe(true)
  })
  test('frameAAD reads cleartext app AAD before opening and returns null for garbage', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('ports-frame-aad')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)
    const aad = new Uint8Array([1, 1, 97])
    const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hello'), aad })
    expect(bob.crypto.frameAAD(sealed)).toEqual(aad)
    expect(bob.crypto.frameAAD(new Uint8Array([0xff]))).toBeNull()
    await expect(bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad })).resolves.toMatchObject({
      payload: utf8.encode('hello'),
    })
  })

  test('epoch and exportSecret follow the live handle, and every member at an epoch agrees', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('ports-export')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)

    expect(alice.crypto.epoch()).toBe(1)
    expect(bob.crypto.epoch()).toBe(1)
    const { secret: shared } = await alice.crypto.exportSecret({ label: LABEL })
    expect((await bob.crypto.exportSecret({ label: LABEL })).secret).toEqual(shared)

    expect((await alice.crypto.exportSecret({ label: OTHER_LABEL })).secret).not.toEqual(shared)

    const removed = await removeMember({ group: aliceGroup, leafIndex: 1 })
    await alice.adopt(removed.newGroup)
    expect(alice.crypto.epoch()).toBe(2)
    const { secret: rotated } = await alice.crypto.exportSecret({ label: LABEL })
    expect(rotated).not.toEqual(shared)

    expect((await bob.crypto.exportSecret({ label: LABEL })).secret).toEqual(shared)
    expect((await bob.crypto.exportSecret({ label: LABEL })).secret).not.toEqual(rotated)
  })

  test('exportSecret refuses the entryLabel: it names the ledger-entry seal key, not a topic', async () => {
    const { aliceGroup } = await twoMemberGroup('ports-export-entry-collision')
    const alice = cryptoOver(aliceGroup)

    expect(() => alice.crypto.exportSecret({ label: ENTRY_SEAL_LABEL })).toThrow(
      `label '${ENTRY_SEAL_LABEL}' is reserved`,
    )

    const customLabel = 'kumiai/mls-rpc-test/custom-entry-label'
    const customCrypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => aliceGroup, adopt: () => {} }),
      entryLabel: customLabel,
    })
    expect(() => customCrypto.exportSecret({ label: customLabel })).toThrow(
      `label '${customLabel}' is reserved for the ledger-entry seal`,
    )
    expect((await customCrypto.exportSecret({ label: LABEL })).secret).toBeInstanceOf(Uint8Array)
  })

  test('wrap and unwrap round-trip and name the authenticated sender', async () => {
    const { alice: aliceID, aliceGroup, bobGroup } = await twoMemberGroup('ports-roundtrip')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)

    const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hello') })
    const result = await bob.crypto.unwrap({ bytes: sealed })
    expect(new TextDecoder().decode(result.payload)).toBe('hello')
    expect(result.senderDID).toBe(aliceID.id)
  })

  test('wrap seals at the LIVE handle: a member that adopted seals at the epoch it adopted', async () => {
    const {
      alice: aliceID,
      aliceGroup,
      bobGroup,
      publish,
      resolveLedgerEntries,
    } = await twoMemberGroup('ports-wrap-live-handle')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)
    expect(alice.crypto.epoch()).toBe(1)

    const { adminGroup, joinedGroup } = await addMember({
      group: aliceGroup,
      admin: aliceID,
      invitee: randomIdentity(),
      publish,
      resolveLedgerEntries,
    })
    await alice.adopt(adminGroup)
    const carol = cryptoOver(joinedGroup)
    expect(alice.crypto.epoch()).toBe(2)
    expect(carol.crypto.epoch()).toBe(2)

    const sealed = await alice.crypto.wrap({ bytes: utf8.encode('after the adopt') })

    const opened = await carol.crypto.unwrap({ bytes: sealed })
    expect(new TextDecoder().decode(opened.payload)).toBe('after the adopt')
    expect(opened.senderDID).toBe(aliceID.id)

    expect(bob.crypto.epoch()).toBe(1)
    await expect(bob.crypto.unwrap({ bytes: sealed })).rejects.toThrow()
  })

  test('unwrap refuses an opened frame with no authenticated sender', async () => {
    const { bobGroup } = await twoMemberGroup('ports-unwrap-no-sender')
    const senderlessHandle = bobGroup
    vi.spyOn(senderlessHandle, 'decrypt').mockResolvedValue({
      payload: utf8.encode('no sender'),
      aad: new Uint8Array(),
    })
    const crypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => senderlessHandle, adopt: () => {} }),
    })
    await expect(crypto.unwrap({ bytes: new Uint8Array([0]) })).rejects.toThrow(
      'unwrap: opened frame has no authenticated sender',
    )
  })

  test('unwrap is SINGLE-USE per frame: the second open of the same bytes is refused', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('ports-single-use')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)

    const sealed = await alice.crypto.wrap({ bytes: utf8.encode('once') })
    await expect(bob.crypto.unwrap({ bytes: sealed })).resolves.toBeDefined()
    await expect(bob.crypto.unwrap({ bytes: sealed })).rejects.toThrow()
  })

  test('wrap is not pure: the same plaintext seals to different bytes each time', async () => {
    const { aliceGroup } = await twoMemberGroup('ports-wrap-impure')
    const alice = cryptoOver(aliceGroup)
    const first = await alice.crypto.wrap({ bytes: utf8.encode('same') })
    const second = await alice.crypto.wrap({ bytes: utf8.encode('same') })
    expect(first).not.toEqual(second)
  })

  test('unwrap refuses every epoch but the handle current one', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('ports-epoch')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)

    const atOne = await alice.crypto.wrap({ bytes: utf8.encode('epoch one') })
    const removed = await removeMember({ group: aliceGroup, leafIndex: 1 })
    alice.adopt(removed.newGroup)
    const atTwo = await alice.crypto.wrap({ bytes: utf8.encode('epoch two') })

    expect(bob.crypto.epoch()).toBe(1)
    await expect(bob.crypto.unwrap({ bytes: atTwo })).rejects.toThrow()
    await expect(alice.crypto.unwrap({ bytes: atOne })).rejects.toThrow()
  })

  describe('the ledger-entry seal', () => {
    test('is PER-EPOCH: a member at another epoch cannot open the blob', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('ports-entry-per-epoch')
      const alice = cryptoOver(aliceGroup)
      const bob = cryptoOver(bobGroup)

      const { sealed: atOne } = await alice.crypto.sealEntries(utf8.encode('entries at one'))
      const removed = await removeMember({ group: aliceGroup, leafIndex: 1 })
      alice.adopt(removed.newGroup)
      const { sealed: atTwo } = await alice.crypto.sealEntries(utf8.encode('entries at two'))

      expect(bob.crypto.epoch()).toBe(1)
      expect(new TextDecoder().decode(await bob.crypto.openEntries(atOne))).toBe('entries at one')
      await expect(bob.crypto.openEntries(atTwo)).rejects.toThrow()
      await expect(alice.crypto.openEntries(atOne)).rejects.toThrow()
    })

    test('carries its format version, and refuses one it does not speak', async () => {
      const { aliceGroup } = await twoMemberGroup('ports-entry-version')
      const alice = cryptoOver(aliceGroup)

      const { sealed } = await alice.crypto.sealEntries(utf8.encode('versioned'))
      expect(sealed[0]).toBe(1)
      expect(new TextDecoder().decode(await alice.crypto.openEntries(sealed))).toBe('versioned')

      const future = Uint8Array.from(sealed)
      future[0] = 2
      await expect(alice.crypto.openEntries(future)).rejects.toThrow('unsupported blob version 2')

      await expect(alice.crypto.openEntries(new Uint8Array(25))).rejects.toThrow(
        'not a sealed blob',
      )
    })

    test('is AGREED: every member at an epoch opens what any other sealed, with nothing exchanged', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('ports-entry-agreed')
      const alice = cryptoOver(aliceGroup)
      const bob = cryptoOver(bobGroup)

      const { sealed: fromAlice } = await alice.crypto.sealEntries(utf8.encode('alice sealed'))
      expect(new TextDecoder().decode(await bob.crypto.openEntries(fromAlice))).toBe('alice sealed')
      const { sealed: fromBob } = await bob.crypto.sealEntries(utf8.encode('bob sealed'))
      expect(new TextDecoder().decode(await alice.crypto.openEntries(fromBob))).toBe('bob sealed')
    })

    test('is PURE: opening twice gives the same answer and consumes no ratchet generation', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('ports-entry-pure')
      const alice = cryptoOver(aliceGroup)
      const bob = cryptoOver(bobGroup)

      const { sealed } = await alice.crypto.sealEntries(utf8.encode('opened twice'))
      expect(await bob.crypto.openEntries(sealed)).toEqual(await bob.crypto.openEntries(sealed))

      const frame = await alice.crypto.wrap({ bytes: utf8.encode('still works') })
      const opened = await bob.crypto.unwrap({ bytes: frame })
      expect(new TextDecoder().decode(opened.payload)).toBe('still works')
    })
  })

  describe('frameEpoch', () => {
    test('answers for an app frame and for a commit alike, from cleartext, at any epoch', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('ports-frame-epoch')
      const alice = cryptoOver(aliceGroup)
      const bob = cryptoOver(bobGroup)

      const appFrame = await alice.crypto.wrap({ bytes: utf8.encode('framed') })
      expect(alice.crypto.frameEpoch(appFrame)).toBe(1)

      const removed = await removeMember({ group: aliceGroup, leafIndex: 1 })
      alice.adopt(removed.newGroup)
      const laterFrame = await alice.crypto.wrap({ bytes: utf8.encode('later') })

      expect(alice.crypto.frameEpoch(removed.commitMessage)).toBe(1)
      expect(alice.crypto.frameEpoch(laterFrame)).toBe(2)

      expect(bob.crypto.epoch()).toBe(1)
      expect(bob.crypto.frameEpoch(laterFrame)).toBe(2)
      await expect(bob.crypto.unwrap({ bytes: laterFrame })).rejects.toThrow()
    })

    test('never throws, and answers null for bytes that are not a readable frame', async () => {
      const { aliceGroup } = await twoMemberGroup('ports-frame-epoch-garbage')
      const alice = cryptoOver(aliceGroup)
      for (const bytes of [
        new Uint8Array(),
        new Uint8Array([0]),
        new Uint8Array([1, 2, 3, 4, 5]),
        new Uint8Array(64).fill(0xff),
      ]) {
        expect(alice.crypto.frameEpoch(bytes)).toBeNull()
      }
    })
  })
})

test('both crypto paths report isolated local hub anchors', async () => {
  const transport = new FakeHub()
  const calls = [
    vi.spyOn(transport, 'info'),
    vi.spyOn(transport, 'subscribe'),
    vi.spyOn(transport, 'unsubscribe'),
    vi.spyOn(transport, 'publish'),
    vi.spyOn(transport, 'fetchTopic'),
    vi.spyOn(transport, 'receive'),
  ]
  for (const hub of [
    undefined,
    {
      genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
      initialControllerKey: hubKeyPairFromSeed(new Uint8Array(32).fill(8)).publicKey,
    },
  ]) {
    const identity = randomIdentity()
    const { group } = await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'local-anchor',
        ...(hub == null ? {} : { hub }),
      }),
    )
    const access = simpleHandleAccess({ handle: () => group, adopt: () => {} })
    const crypto = createGroupCrypto({ access })
    const mls = createGroupMLS({ access, identity, entrySlot: createLedgerEntrySlot() })
    const peer = createGroupPeer({
      logSource: 'loopback:local-anchor',
      hub: transport,
      crypto,
      localDID: identity.id,
      protocols: {},
      handlers: {},
    })
    await peer.resync()
    for (const call of calls) call.mockClear()
    try {
      expect(await crypto.hubAnchor()).toEqual(await mls.hubAnchor())
      const keys = await crypto.hubAnchor()
      if (keys == null) expect(hub).toBeUndefined()
      else {
        keys.genesisKey.fill(0)
        keys.initialControllerKey?.fill(0)
        expect(await crypto.hubAnchor()).toEqual(hub)
        expect(await mls.hubAnchor()).toEqual(hub)
      }
      const hubCalls = calls.reduce((total, call) => total + call.mock.calls.length, 0)
      expect(hubCalls).toBe(0)
      await transport.info()
      expect(calls[0]).toHaveBeenCalledOnce()
    } finally {
      await peer.dispose()
    }
  }
})
