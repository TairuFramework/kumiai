import { type OwnIdentity, randomIdentity } from '@kokuin/token'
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
import { afterEach, describe, expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupCrypto, ENTRY_SEAL_LABEL } from '../src/crypto.js'
import { guardedReplace } from '../src/index.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const utf8 = new TextEncoder()

/** An arbitrary label for the `exportSecret` tests below — the port assigns it no meaning. */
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

  const { group: created } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  publish(invite)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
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
    ratchetTree: added.newGroup.state.ratchetTree,
    options: { resolveLedgerEntries },
  })
  return { alice, bob, aliceGroup: added.newGroup, bobGroup, publish, resolveLedgerEntries }
}

/**
 * Add a third member to a live group, the way {@link twoMemberGroup} adds the second. Returns
 * both sides of the add: the admin's post-commit handle, which it must adopt, and the joiner's,
 * which starts life AT the new epoch and holds no key material below it.
 */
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
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: params.invitee })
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
    ratchetTree: added.newGroup.state.ratchetTree,
    options: { resolveLedgerEntries: params.resolveLedgerEntries },
  })
  return { adminGroup: added.newGroup, joinedGroup }
}

/** A crypto over a handle slot, so a test can swap the handle the way a peer does. */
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
    const { group: handle } = await createGroup({
      now: Date.now,
      identity: randomIdentity(),
      groupID: 'entry-key-wiping',
    })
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

    // A different label at the SAME epoch is a different secret — the caller's label reaches the
    // handle's own exporter untouched, rather than this implementation closing over one of its own.
    expect((await alice.crypto.exportSecret({ label: OTHER_LABEL })).secret).not.toEqual(shared)

    // The handle swap a peer makes when it adopts its own commit: the port follows it, and the
    // secret moves with the epoch. A crypto closing over the handle it was built with would
    // still be exporting the line above.
    const removed = await removeMember({ group: aliceGroup, leafIndex: 1 })
    await alice.adopt(removed.newGroup)
    expect(alice.crypto.epoch()).toBe(2)
    const { secret: rotated } = await alice.crypto.exportSecret({ label: LABEL })
    expect(rotated).not.toEqual(shared)

    // Bob, removed, is left holding the old one for life and cannot reach the new one. This is
    // the property the whole app-lane topic rests on, and the only implementation that has it.
    expect((await bob.crypto.exportSecret({ label: LABEL })).secret).toEqual(shared)
    expect((await bob.crypto.exportSecret({ label: LABEL })).secret).not.toEqual(rotated)
  })

  /**
   * The one collision the widened signature opened: `sealEntries`/`openEntries` ask the handle's
   * own exporter for `entryLabel` under the same context and length `exportSecret` would use, so
   * a caller reaching `exportSecret` with that label back would receive the ledger-entry seal key
   * under another name rather than an independent export. Refused loudly instead of merely
   * documented.
   */
  test('exportSecret refuses the entryLabel: it names the ledger-entry seal key, not a topic', async () => {
    const { aliceGroup } = await twoMemberGroup('ports-export-entry-collision')
    const alice = cryptoOver(aliceGroup)

    // Thrown synchronously — a validation failure ahead of any exporter call, same as any other
    // guard clause in this file — so it is asserted the way a synchronous throw is asserted.
    expect(() => alice.crypto.exportSecret({ label: ENTRY_SEAL_LABEL })).toThrow(
      `label '${ENTRY_SEAL_LABEL}' is reserved for the ledger-entry seal`,
    )

    // A custom entryLabel is refused too — the collision is with whatever label sealEntries
    // actually uses, not with the default constant.
    const customLabel = 'kumiai/mls-rpc-test/custom-entry-label'
    const customCrypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => aliceGroup, adopt: () => {} }),
      entryLabel: customLabel,
    })
    expect(() => customCrypto.exportSecret({ label: customLabel })).toThrow(
      `label '${customLabel}' is reserved for the ledger-entry seal`,
    )
    // Every other label is unaffected.
    expect((await customCrypto.exportSecret({ label: LABEL })).secret).toBeInstanceOf(Uint8Array)
  })

  test('wrap and unwrap round-trip and name the authenticated sender', async () => {
    const { alice: aliceID, aliceGroup, bobGroup } = await twoMemberGroup('ports-roundtrip')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)

    const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hello') })
    // `unwrap` returns `GroupUnwrapResult` directly now — `senderDID` is REQUIRED, so no cast or
    // narrowing is needed to read it.
    const result = await bob.crypto.unwrap({ bytes: sealed })
    expect(new TextDecoder().decode(result.payload)).toBe('hello')
    expect(result.senderDID).toBe(aliceID.id)
  })

  /**
   * `wrap` reads the handle FRESH on every call, and this is the only test that says so.
   *
   * The defect it excludes is a `wrap`
   * that captured `handle()`'s return once would keep sealing against the pre-commit epoch's
   * secrets forever, and nothing about a successful seal reveals which epoch it targeted.
   *
   * CAROL, not a Bob who applied the same commit, is what makes the assertion decisive. `unwrap`
   * opens a bounded window BELOW the live epoch out of ts-mls's retained key material — this
   * port's own documented divergence from the fake (see the header comment in `../src/crypto.ts`)
   * — so a member who walked from 1 to 2 might still open an epoch-1 frame and let a stale seal
   * pass. Carol starts at epoch 2 and holds nothing below it, so her open is possible only if the
   * seal really targeted the epoch Alice adopted.
   */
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

    // And Bob, who never applied the add, is left below it — the frame is not readable by the
    // epoch the stale handle would have sealed at either.
    expect(bob.crypto.epoch()).toBe(1)
    await expect(bob.crypto.unwrap({ bytes: sealed })).rejects.toThrow()
  })

  /**
   * The throw this implementation adds over `GroupHandle.decrypt` (`../src/crypto.ts`, in
   * `unwrap`) is the only runtime enforcement, anywhere in the real implementation, of
   * `GroupCrypto.unwrap`'s required `senderDID`. `GroupHandle.decrypt` itself types the field
   * optional and no fixture here constructs a credential-less leaf to make it actually come back
   * absent — so this reaches the throw the way it is actually reachable: a `handle` whose
   * `decrypt` resolves without `senderDID`, through an injected access handle.
   *
   * A `Proxy` over a real handle rather than a hand-built stub: every method but `decrypt`
   * still needs to behave like `GroupHandle` for `createGroupCrypto` to construct and call
   * against it, and the proxy gets that for free from the real handle underneath.
   */
  test('unwrap refuses an opened frame with no authenticated sender', async () => {
    const { bobGroup } = await twoMemberGroup('ports-unwrap-no-sender')
    const senderlessHandle = new Proxy(bobGroup, {
      get(target, prop) {
        if (prop === 'decrypt') {
          return async (): Promise<{ payload: Uint8Array }> => ({
            payload: utf8.encode('no sender'),
          })
        }
        if (prop === 'sendAdmission') return target.sendAdmission.bind(target)
        return Reflect.get(target, prop, target)
      },
    })
    const crypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => senderlessHandle, adopt: () => {} }),
    })
    await expect(crypto.unwrap({ bytes: new Uint8Array([0]) })).rejects.toThrow(
      'unwrap: opened frame has no authenticated sender',
    )
  })

  /**
   * DIVERGENCE FROM THE FAKE, and the one that matters most. The fake's `unwrap` is a pure
   * XOR: opening the same frame twice gives the same answer, for free, forever. Real MLS
   * consumes the message's ratchet key on the first open and refuses the second.
   *
   * OPENING IS A CONSUMING OPERATION, and this is where that is pinned. A caller that opens a
   * frame twice loses it here while passing against the fake, so anything with two consumers on
   * one topic must open once and fan the plaintext out, and anything that must open re-entrantly
   * (the ledger-entry blob, below) must not use this surface at all.
   */
  test('unwrap is SINGLE-USE per frame: the second open of the same bytes is refused', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('ports-single-use')
    const alice = cryptoOver(aliceGroup)
    const bob = cryptoOver(bobGroup)

    const sealed = await alice.crypto.wrap({ bytes: utf8.encode('once') })
    await expect(bob.crypto.unwrap({ bytes: sealed })).resolves.toBeDefined()
    await expect(bob.crypto.unwrap({ bytes: sealed })).rejects.toThrow()
  })

  /** DIVERGENCE: the fake's `wrap` is pure; this one consumes a ratchet key. */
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

    // Bob never applied the removal, so he is still at epoch 1.
    expect(bob.crypto.epoch()).toBe(1)
    await expect(bob.crypto.unwrap({ bytes: atTwo })).rejects.toThrow()
    // And the handle that ratcheted forward cannot go back for the epoch-1 frame.
    await expect(alice.crypto.unwrap({ bytes: atOne })).rejects.toThrow()
  })

  /**
   * The ledger-entry seal. It exists as its own surface because the MLS port opens the blob from
   * INSIDE the apply of the commit that carries it, and `wrap`/`unwrap` cannot be used there: they
   * consume a ratchet generation and mutate the handle. The three properties below are what make
   * the derived key a correct replacement, and each is required rather than incidental.
   */
  describe('the ledger-entry seal', () => {
    test('is PER-EPOCH: a member at another epoch cannot open the blob', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('ports-entry-per-epoch')
      const alice = cryptoOver(aliceGroup)
      const bob = cryptoOver(bobGroup)

      const { sealed: atOne } = await alice.crypto.sealEntries(utf8.encode('entries at one'))
      const removed = await removeMember({ group: aliceGroup, leafIndex: 1 })
      alice.adopt(removed.newGroup)
      const { sealed: atTwo } = await alice.crypto.sealEntries(utf8.encode('entries at two'))

      // The removal boundary, and it rests on this exactly as the app-lane anchor does: Bob keeps
      // epoch 1's key for life and it opens nothing the group sealed after he left.
      expect(bob.crypto.epoch()).toBe(1)
      expect(new TextDecoder().decode(await bob.crypto.openEntries(atOne))).toBe('entries at one')
      await expect(bob.crypto.openEntries(atTwo)).rejects.toThrow()
      // And the handle that ratcheted forward derives a different key too.
      await expect(alice.crypto.openEntries(atOne)).rejects.toThrow()
    })

    /**
     * The blob carries its own format version, so a peer meeting a format it does not speak says
     * so instead of reporting an indistinguishable AEAD refusal.
     *
     * The byte lives here rather than in the frame header deliberately: an unknown blob version
     * fails the OPEN, which a peer survives (the commit files as poison and the next frame
     * strands it into a heal), while an unknown FRAME version fails the decode before the frame
     * is ever classified — and a peer that steps over every frame without classifying one never
     * learns it has fallen behind. See `rpc/src/handshake.ts`.
     */
    test('carries its format version, and refuses one it does not speak', async () => {
      const { aliceGroup } = await twoMemberGroup('ports-entry-version')
      const alice = cryptoOver(aliceGroup)

      const { sealed } = await alice.crypto.sealEntries(utf8.encode('versioned'))
      expect(sealed[0]).toBe(1)
      expect(new TextDecoder().decode(await alice.crypto.openEntries(sealed))).toBe('versioned')

      // A blob from a future format: refused, and DISTINGUISHABLY — this is the whole value of
      // the byte, since every other failure here is one opaque refusal.
      const future = Uint8Array.from(sealed)
      future[0] = 2
      await expect(alice.crypto.openEntries(future)).rejects.toThrow('unsupported blob version 2')

      // And a blob with no room for anything after the header is not a blob.
      await expect(alice.crypto.openEntries(new Uint8Array(25))).rejects.toThrow(
        'not a sealed blob',
      )
    })

    test('is AGREED: every member at an epoch opens what any other sealed, with nothing exchanged', async () => {
      const { aliceGroup, bobGroup } = await twoMemberGroup('ports-entry-agreed')
      const alice = cryptoOver(aliceGroup)
      const bob = cryptoOver(bobGroup)

      // Both directions: the key is derived from shared epoch state, not from the sealer.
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

      // Nothing the open could have spent: an application frame sealed after those opens still
      // opens, which it would not if the entry open had taken a generation off the same chain.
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

      // A COMMIT is an MLSMessage too and carries the same field: one format, one epoch.
      expect(alice.crypto.frameEpoch(removed.commitMessage)).toBe(1)
      expect(alice.crypto.frameEpoch(laterFrame)).toBe(2)

      // Keyless: bob, at epoch 1, reads the epoch of a frame he can never open. That is the
      // whole point — it is what lets a reader tell "ahead of me" from "below me".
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
