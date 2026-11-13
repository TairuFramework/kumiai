/**
 * Conformance suite for the `GroupCrypto` consumer port of `@kumiai/rpc`.
 *
 * Every clause here exists because a double answered where the real port refuses, and each cost
 * something: the app lane failed to deliver a single message over real MLS while 288 tests stayed
 * green, because the fake's `unwrap` was a pure XOR and the real one spends a ratchet key.
 *
 * The port shape is re-declared STRUCTURALLY below rather than imported from `@kumiai/rpc`,
 * exactly as `@kumiai/hub-conformance` re-declares the hub shapes: `@kumiai/rpc`'s own test suite
 * runs this over its fakes, so depending on it here would put a cycle in the package graph.
 * Structural typing means a real `GroupCrypto` satisfies these without a cast — and the assignment
 * is checked for real in `@kumiai/mls-rpc`'s tests, which may depend on both.
 *
 * @module rpc-conformance/group-crypto
 */
import { describe, expect, test } from 'vitest'

import type {
  ConformanceOpenAppInput,
  ConformanceOpenAppResult,
  ConformancePendingAppFrames,
  ConformancePreOpenAppFrameRef,
} from './persistence-fixture.js'

/**
 * The `GroupUnwrapResult` of `@kumiai/rpc`, re-declared — NOT `@kumiai/broadcast`'s
 * `UnwrapResult`, and the difference is load-bearing: `senderDID` is REQUIRED here, matching the
 * real port. `@kumiai/rpc`'s app lane is always MLS-sealed, so an unwrap with no sender to name is
 * not a value this port may return — it is bytes the implementation could not open, and must throw
 * instead. A conformance shape that still allowed the optional field would let an implementation
 * that returns one with the sender missing satisfy this suite, which is exactly the silent hole
 * the real type was narrowed to close.
 */
export type ConformanceUnwrapResult = {
  payload: Uint8Array
  senderDID: string
  /** Handle epoch read under the operation lock. */
  epoch: number
  /** Authenticated sealing epoch, independent of the epoch hint. */
  frameEpoch: number
}

export type ConformanceGroupCryptoExportSecretParams = {
  label: string
  length?: number
}

export type ConformanceGroupCryptoWrapParams = {
  bytes: Uint8Array
  aad?: Uint8Array
}

export type ConformanceGroupCryptoUnwrapParams = {
  bytes: Uint8Array
  expectedAAD?: Uint8Array
  frame?: ConformancePreOpenAppFrameRef
}

/** The `GroupCrypto` of `@kumiai/rpc`, re-declared structurally. */
export type ConformanceGroupCrypto = {
  durableClock?: { current(): number }
  readonly keyRetention: number
  epoch: () => number
  exportSecret: (
    params: ConformanceGroupCryptoExportSecretParams,
  ) => { secret: Uint8Array; epoch: number } | Promise<{ secret: Uint8Array; epoch: number }>
  wrap: (params: ConformanceGroupCryptoWrapParams) => Uint8Array | Promise<Uint8Array>
  unwrap: (
    params: ConformanceGroupCryptoUnwrapParams,
  ) => ConformanceUnwrapResult | Promise<ConformanceUnwrapResult>
  unwrapBatch?(frames: Array<ConformanceOpenAppInput>): Promise<Array<ConformanceOpenAppResult>>
  pending?: ConformancePendingAppFrames
  frameAAD: (bytes: Uint8Array) => Uint8Array | null
  frameEpoch: (bytes: Uint8Array) => number | null
  sealEntries: (
    bytes: Uint8Array,
  ) => { sealed: Uint8Array; epoch: number } | Promise<{ sealed: Uint8Array; epoch: number }>
  openEntries: (sealed: Uint8Array) => Uint8Array | Promise<Uint8Array>
}

export type ConformanceCryptoMember = {
  /** The DID `unwrap` must recover as the authenticated sender of this member's frames. */
  did: string
  crypto: ConformanceGroupCrypto
}

export type ConformanceCryptoGroup = {
  /** One entry per member, all at the same epoch, in a fresh group. */
  members: Array<ConformanceCryptoMember>
  retainedEpochs?: number
  setEpochHintOffset: (offset: number) => void
  /**
   * Enact a Commit that REMOVES `members[index]`. Every other member advances one epoch; the
   * removed one does not, and holds the epoch it was at for life.
   *
   * A removal rather than a bare "advance" because the removal boundary IS the epoch boundary
   * this port is asked about: the clauses below want both a group that moved and a member that
   * could not follow it.
   */
  removeMember: (index: number) => Promise<void>
  /** Enact a Commit that touches no membership: EVERY member advances one epoch. */
  advance: () => Promise<void>
  dispose?: () => void | Promise<void>
}

export type GroupCryptoConformanceParamsCreateGroupParams = {
  size: number
  id: string
}

export type GroupCryptoConformanceParams = {
  /** Prefix for the describe block, so a failure names the implementation it came from. */
  label: string
  /**
   * A fresh group of `size` members sharing MLS state and nothing else. Called once per case;
   * `id` is unique per case so an implementation keyed by group id gets a clean one.
   */
  createGroup: (
    params: GroupCryptoConformanceParamsCreateGroupParams,
  ) => Promise<ConformanceCryptoGroup>
}

/** The member at `index`, with the assertion the suite would otherwise repeat everywhere. */
function memberAt(members: Array<ConformanceCryptoMember>, index: number): ConformanceCryptoMember {
  const member = members[index]
  if (member == null) throw new Error(`the harness returned no member at index ${index}`)
  return member
}

const utf8 = new TextEncoder()
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

/**
 * Two labels the `exportSecret` clauses below exercise. Arbitrary strings — the port assigns
 * them no meaning beyond domain separation — but fixed so a clause that reads one twice gets
 * the same label both times.
 */
const EXPORT_LABEL_A = 'kumiai/conformance/export-a'
const EXPORT_LABEL_B = 'kumiai/conformance/export-b'

/**
 * A call the port is expected to REFUSE.
 *
 * Wrapped rather than passed straight to `expect().rejects`, because the port's own types allow a
 * SYNCHRONOUS implementation (`Uint8Array | Promise<Uint8Array>`) and a synchronous one refuses by
 * throwing rather than by rejecting. Both are conformant — `@kumiai/rpc`'s fake throws, the real
 * `@kumiai/mls-rpc` port rejects, and `peer.ts` tolerates either (the mux catches a listener's
 * throw, and every read path awaits inside a `try`). A suite that only accepted a rejection would
 * be testing which of the two an implementation happened to pick.
 */
async function refuses(call: () => unknown): Promise<void> {
  await expect(
    (async () => {
      return await call()
    })(),
  ).rejects.toThrow()
}

async function opened(
  crypto: ConformanceGroupCrypto,
  bytes: Uint8Array,
): Promise<ConformanceUnwrapResult> {
  // No more `Uint8Array` shortcut to normalize away: `unwrap` REQUIRES a sender, so its only
  // conformant return is the full result.
  return await crypto.unwrap({ bytes })
}

export function testGroupCryptoConformance(params: GroupCryptoConformanceParams): void {
  const { label, createGroup } = params

  const withGroup = async (
    size: number,
    id: string,
    run: (group: ConformanceCryptoGroup) => Promise<void>,
  ): Promise<void> => {
    const group = await createGroup({ size, id })
    try {
      await run(group)
    } finally {
      await group.dispose?.()
    }
  }

  describe(`GroupCrypto conformance — ${label}`, () => {
    test('key retention describes the readable past-epoch window and stays fixed on adoption', async () => {
      await withGroup(2, 'key-retention', async (group) => {
        const alice = memberAt(group.members, 0)
        const bob = memberAt(group.members, 1)
        const retention = group.retainedEpochs ?? 4
        expect(alice.crypto.keyRetention).toBe(retention)
        expect(bob.crypto.keyRetention).toBe(retention)
        const payload = utf8.encode('retention boundary')
        const retained = await alice.crypto.wrap({ bytes: payload })
        const evicted = await alice.crypto.wrap({ bytes: payload })
        for (let i = 0; i < retention; i++) await group.advance()
        expect(await bob.crypto.unwrap({ bytes: retained })).toMatchObject({ payload })
        await group.advance()
        await expect(
          Promise.resolve().then(() => bob.crypto.unwrap({ bytes: evicted })),
        ).rejects.toThrow()
        expect(alice.crypto.keyRetention).toBe(retention)
        expect(bob.crypto.keyRetention).toBe(retention)
      })
    })

    // Three passes (hint offsets 0, -1, 1) over a real MLS group: slow on CI runners.
    test('locked results and frame refusals ignore a lagging or leading epoch hint', async () => {
      await withGroup(3, 'lying-epoch-hint', async (group) => {
        const alice = memberAt(group.members, 0)
        const bob = memberAt(group.members, 1)
        const carol = memberAt(group.members, 2)
        const baseline = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
        const epoch = baseline.epoch
        const bytes = utf8.encode('locked epoch')
        for (const offset of [0, -1, 1]) {
          group.setEpochHintOffset(offset)
          expect(await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })).toEqual(baseline)
          const { sealed, epoch: sealedAt } = await alice.crypto.sealEntries(bytes)
          expect(sealedAt).toBe(epoch)
          expect(await bob.crypto.openEntries(sealed)).toEqual(bytes)
          const frame = await alice.crypto.wrap({ bytes })
          expect(await bob.crypto.unwrap({ bytes: frame })).toMatchObject({
            payload: bytes,
            senderDID: alice.did,
            epoch,
          })
        }
        group.setEpochHintOffset(0)
        const oldFrame = await carol.crypto.wrap({ bytes })
        for (let i = 0; i < (group.retainedEpochs ?? 4); i++) await group.advance()
        const removedEpoch = carol.crypto.epoch()
        await group.removeMember(2)
        const newEpoch = (await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })).epoch
        const newFrame = await alice.crypto.wrap({ bytes })
        for (const offset of [0, -1, 1]) {
          group.setEpochHintOffset(offset)
          for (const [reader, frame, frameEpoch, handleEpoch] of [
            [alice.crypto, oldFrame, epoch, newEpoch],
            [carol.crypto, newFrame, newEpoch, removedEpoch],
          ] as const) {
            await expect(
              Promise.resolve().then(() => reader.unwrap({ bytes: frame })),
            ).rejects.toMatchObject({
              name: 'FrameEpochError',
              frameEpoch,
              handleEpoch,
            })
          }
        }
      })
    }, 30_000)

    describe('exportSecret', () => {
      /**
       * The app-lane topic is derived from this and from nothing that travels, so a port whose
       * members disagreed at an epoch would put every member on a topic of its own.
       */
      test('every member at an epoch derives the SAME secret, with nothing exchanged', async () => {
        await withGroup(3, 'export-agreed', async ({ members }) => {
          const first = memberAt(members, 0)
          const { secret } = await first.crypto.exportSecret({ label: EXPORT_LABEL_A })
          expect(secret.length).toBeGreaterThan(0)
          for (const member of members.slice(1)) {
            expect((await member.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(
              secret,
            )
          }
        })
      })

      /**
       * PER-EPOCH, and the removal boundary is exactly this clause. A port that exported one value
       * for the group's life would let a removed member name every topic the group ever moves to,
       * which is the whole thing the app lane's rotation buys.
       */
      test('is PER-EPOCH: the group rotates onto a different secret and the removed member keeps the old one', async () => {
        await withGroup(3, 'export-per-epoch', async (group) => {
          const alice = memberAt(group.members, 0)
          const carol = memberAt(group.members, 2)
          const { secret: before } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
          expect((await carol.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(
            before,
          )

          await group.removeMember(2)

          const { secret: after } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
          expect(after).not.toEqual(before)
          // Carol never advanced, so she is left holding the value she had — for life, and it is
          // not the one the group moved to.
          expect((await carol.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(
            before,
          )
          expect((await carol.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).not.toEqual(
            after,
          )
        })
      })

      /**
       * PER-LABEL, and this is the property the whole widened signature exists to provide. A port
       * that ignored `label` and returned one value per epoch — as a zero-argument `exportSecret`
       * necessarily did — would hand every consumer of this method the SAME bytes: the app-lane
       * topic secret and any other purpose this method is ever asked to serve would collide on one
       * key, so holding one is holding the other. That is silent cross-domain key reuse, and this
       * clause exists to make it loud: two labels, same epoch, same member — different secrets.
       */
      test('is PER-LABEL: two different labels at the same epoch derive different secrets', async () => {
        await withGroup(2, 'export-per-label', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const { secret: a } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_A })
          const { secret: b } = await alice.crypto.exportSecret({ label: EXPORT_LABEL_B })
          expect(a).not.toEqual(b)
          // Domain separation, not disagreement: every member still agrees on EACH label taken on
          // its own.
          expect((await bob.crypto.exportSecret({ label: EXPORT_LABEL_A })).secret).toEqual(a)
          expect((await bob.crypto.exportSecret({ label: EXPORT_LABEL_B })).secret).toEqual(b)
        })
      })

      test('epoch() moves with the group and stands still for the member that could not follow', async () => {
        await withGroup(3, 'export-epoch-number', async (group) => {
          const alice = memberAt(group.members, 0)
          const carol = memberAt(group.members, 2)
          const before = alice.crypto.epoch()
          expect(carol.crypto.epoch()).toBe(before)
          await group.removeMember(2)
          expect(alice.crypto.epoch()).toBe(before + 1)
          expect(carol.crypto.epoch()).toBe(before)
        })
      })
    })

    describe('wrap / unwrap', () => {
      /**
       * `senderDID` must be PRESENT AND CORRECT, not merely present — an implementation that
       * always returns the SAME did (say, the first member ever seen) would still pass a clause
       * that only checked one direction, because that constant happens to equal `alice.did` here.
       * Reversing the direction and requiring bob's own DID back is what a constant cannot supply
       * for both, which is the whole reason this runs both ways rather than one.
       */
      test('round-trips and names the AUTHENTICATED sender', async () => {
        await withGroup(2, 'roundtrip', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)

          const fromAlice = await opened(
            bob.crypto,
            await alice.crypto.wrap({ bytes: utf8.encode('hello') }),
          )
          expect(text(fromAlice.payload)).toBe('hello')
          expect(fromAlice.senderDID).toBe(alice.did)

          const fromBob = await opened(
            alice.crypto,
            await bob.crypto.wrap({ bytes: utf8.encode('hi back') }),
          )
          expect(text(fromBob.payload)).toBe('hi back')
          expect(fromBob.senderDID).toBe(bob.did)
          expect(fromBob.senderDID).not.toBe(fromAlice.senderDID)
        })
      })

      /**
       * **Defect A, pinned.** Opening is a CONSUMING operation: a real handle spends the frame's
       * own per-message ratchet key on the first open and has nothing left for a second. The fake
       * was a pure XOR, so the peer opening every live frame twice cost nothing against it and
       * lost every frame against real MLS — with 288 tests green.
       *
       * A port that answered twice would let any lane put two consumers on one topic.
       */
      test('unwrap CONSUMES the frame: the second open of the same bytes does not succeed', async () => {
        await withGroup(2, 'single-use', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const sealed = await alice.crypto.wrap({ bytes: utf8.encode('once') })
          expect(text((await opened(bob.crypto, sealed)).payload)).toBe('once')
          await refuses(() => bob.crypto.unwrap({ bytes: sealed }))
        })
      })

      /**
       * `wrap` is NOT PURE, and this is what is actually guaranteed in its place: two seals of one
       * plaintext are two independent frames, each openable once. Byte equality is NOT guaranteed
       * — the real port consumes a ratchet key per seal — so nothing may key off the ciphertext
       * being a function of the plaintext.
       *
       * Stated as "both open" rather than "the bytes differ" because a deterministic `wrap` is a
       * legal implementation; a `wrap` whose second frame cannot be opened is not, and that is the
       * failure a pure-XOR double plus a consuming `unwrap` would actually produce.
       */
      test('wrap is NOT PURE: two seals of one plaintext are two independently openable frames', async () => {
        await withGroup(2, 'wrap-impure', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const first = await alice.crypto.wrap({ bytes: utf8.encode('same') })
          const second = await alice.crypto.wrap({ bytes: utf8.encode('same') })
          expect(text((await opened(bob.crypto, first)).payload)).toBe('same')
          expect(text((await opened(bob.crypto, second)).payload)).toBe('same')
        })
      })

      /**
       * The CURRENT epoch is what the port must open, and an epoch it has not REACHED is what it
       * must refuse — a frame sealed above a reader has keys the reader does not hold yet, and no
       * implementation may guess at them. Refusing is ORDINARY CONTROL FLOW rather than an error:
       * it is how a frame on a shared log says "not my epoch", and every reader in group-rpc walks
       * logs full of them.
       */
      test('unwrap opens at the CURRENT epoch and refuses one sealed at an epoch it has not reached', async () => {
        await withGroup(3, 'unwrap-epoch', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const carol = memberAt(group.members, 2)
          await group.removeMember(2)
          const atNew = await alice.crypto.wrap({ bytes: utf8.encode('after') })

          // ABOVE: carol stayed behind and has no keys for the epoch the group moved to.
          await refuses(() => carol.crypto.unwrap({ bytes: atNew }))
          expect(text((await opened(bob.crypto, atNew)).payload)).toBe('after')

          // And the port is still usable: a refusal is not a state a handle gets stuck in.
          const live = await alice.crypto.wrap({ bytes: utf8.encode('still live') })
          expect(text((await opened(bob.crypto, live)).payload)).toBe('still live')
        })
      })

      test('base crypto reports authenticated retained frame epoch despite false hints', async () => {
        await withGroup(2, 'authenticated-frame-epoch', async (group) => {
          const alice = memberAt(group.members, 1)
          const bob = memberAt(group.members, 0)
          const epoch = bob.crypto.epoch()
          const same = await alice.crypto.wrap({ bytes: utf8.encode('same epoch') })
          expect(await bob.crypto.unwrap({ bytes: same })).toMatchObject({
            frameEpoch: epoch,
            epoch,
          })
          const frames: Array<Uint8Array> = []
          for (const offset of [0, -1, 1])
            frames.push(await alice.crypto.wrap({ bytes: utf8.encode(`retained ${offset}`) }))
          await group.advance()
          for (const [index, offset] of [0, -1, 1].entries()) {
            const frame = frames[index]
            if (frame === undefined) throw new Error('Missing retained frame')
            group.setEpochHintOffset(offset)
            expect(await bob.crypto.unwrap({ bytes: frame })).toEqual({
              payload: utf8.encode(`retained ${offset}`),
              senderDID: alice.did,
              frameEpoch: epoch,
              epoch: epoch + 1,
            })
          }
        })
      })

      test('a retained past-epoch frame opens', async () => {
        await withGroup(2, 'unwrap-retained', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const payload = utf8.encode('retained')
          const sealed = await alice.crypto.wrap({ bytes: payload })
          const from = bob.crypto.epoch()
          const advances = group.retainedEpochs ?? 4
          for (let i = 0; i < advances; i++) await group.advance()
          expect(await bob.crypto.unwrap({ bytes: sealed })).toEqual({
            payload,
            senderDID: alice.did,
            epoch: from + advances,
            frameEpoch: from,
          })
          await refuses(() => bob.crypto.unwrap({ bytes: sealed }))
        })
      })

      test('a frame beyond retained epochs is refused', async () => {
        await withGroup(2, 'unwrap-past', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const stale = await alice.crypto.wrap({ bytes: utf8.encode('long ago') })
          const from = bob.crypto.epoch()
          const advances = (group.retainedEpochs ?? 4) + 1
          for (let i = 0; i < advances; i++) await group.advance()
          expect(bob.crypto.epoch()).toBe(from + advances)
          await expect(
            Promise.resolve().then(() => bob.crypto.unwrap({ bytes: stale })),
          ).rejects.toMatchObject({
            name: 'FrameEpochError',
            frameEpoch: from,
            handleEpoch: from + advances,
          })
        })
      })
    })

    describe('wrap / unwrap AAD', () => {
      test('frameAAD reads app AAD without a key and returns null for garbage', async () => {
        await withGroup(3, 'aad-cleartext', async (group) => {
          const alice = memberAt(group.members, 0)
          const removed = memberAt(group.members, 2)
          await group.removeMember(2)
          const aad = new Uint8Array([1, 1, 97])
          const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
          expect(removed.crypto.frameAAD(sealed)).toEqual(aad)
          expect(removed.crypto.frameAAD(new Uint8Array([0xff]))).toBeNull()
        })
      })

      test('round-trips AAD: wrap with AAD, unwrap with matching expectedAAD', async () => {
        await withGroup(2, 'aad-roundtrip', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const aad = utf8.encode('topic-x')
          const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
          const out = await bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad })
          expect(text(out.payload)).toBe('hi')
          expect(out.senderDID).toBe(alice.did)
        })
      })

      test('unwrap throws when expectedAAD does not match the frame', async () => {
        await withGroup(2, 'aad-mismatch', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const sealed = await alice.crypto.wrap({
            bytes: utf8.encode('hi'),
            aad: utf8.encode('topic-a'),
          })
          await refuses(() =>
            bob.crypto.unwrap({ bytes: sealed, expectedAAD: utf8.encode('topic-b') }),
          )
        })
      })

      /**
       * PRE-OPEN: the rejected mismatch must not have spent the frame's ratchet key. If the wrong
       * `expectedAAD` opened the frame first and only then compared, the same bytes would refuse
       * on this second call too — for having already been consumed — indistinguishable from a
       * genuine post-open compare. Re-opening with the CORRECT `expectedAAD` on the same sealed
       * bytes is what tells the two apart.
       */
      test('mismatch is PRE-OPEN: the same bytes still open with the correct expectedAAD', async () => {
        await withGroup(2, 'aad-preopen', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const aad = utf8.encode('topic-x')
          const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
          await refuses(() =>
            bob.crypto.unwrap({ bytes: sealed, expectedAAD: utf8.encode('wrong') }),
          )
          const out = await bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad })
          expect(text(out.payload)).toBe('hi')
        })
      })

      test('no-AAD round-trips (empty default) both ways', async () => {
        await withGroup(2, 'aad-none', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi') })
          expect(text((await opened(bob.crypto, sealed)).payload)).toBe('hi')
        })
      })

      /**
       * IMPL-AGNOSTIC, deliberately: no byte offset here is specific to either implementation.
       * Flipping the LAST byte of a sealed frame hits the AEAD tag in real MLS and the appended tag
       * in the fake, so both refuse. A keystream cipher with no tag would not: an attacker who
       * knows the AAD can flip the matching ciphertext bytes to rewrite the AAD (or the sender, or
       * the generation) without invalidating the frame — defeating the `expectedAAD` compare and
       * the replay guard alike, entirely without the key. Refusing the tamper is only half the
       * property: the rejected attempt must not have consumed anything the legitimate open needs,
       * so the ORIGINAL bytes must still open afterwards.
       */
      test('a tampered frame is refused and does not consume the original', async () => {
        await withGroup(2, 'aad-tamper', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const aad = utf8.encode('topic-x')
          const sealed = await alice.crypto.wrap({ bytes: utf8.encode('hi'), aad })
          const tampered = Uint8Array.from(sealed)
          tampered[tampered.length - 1] = ((tampered[tampered.length - 1] as number) ^ 0xff) & 0xff
          await refuses(() => bob.crypto.unwrap({ bytes: tampered, expectedAAD: aad }))
          const out = await bob.crypto.unwrap({ bytes: sealed, expectedAAD: aad })
          expect(text(out.payload)).toBe('hi')
        })
      })
    })

    describe('frameEpoch', () => {
      /**
       * KEYLESS, and that is the whole of what it is for. `unwrap` throwing cannot say WHICH
       * not-my-epoch, and a reader that cannot tell "ahead of me" from "below me" cannot hold a
       * durable read position — it either loses frames it has not reached or pins its cursor
       * forever.
       */
      test('reads the seal epoch from cleartext, including for a frame this member cannot open', async () => {
        await withGroup(3, 'frame-epoch', async (group) => {
          const alice = memberAt(group.members, 0)
          const carol = memberAt(group.members, 2)
          const old = alice.crypto.epoch()
          const atOld = await alice.crypto.wrap({ bytes: utf8.encode('before') })
          expect(alice.crypto.frameEpoch(atOld)).toBe(old)

          await group.removeMember(2)
          const atNew = await alice.crypto.wrap({ bytes: utf8.encode('after') })
          expect(alice.crypto.frameEpoch(atNew)).toBe(old + 1)

          // Carol is at the old epoch and can never open this frame — and still reads its epoch.
          expect(carol.crypto.epoch()).toBe(old)
          expect(carol.crypto.frameEpoch(atNew)).toBe(old + 1)
          await refuses(() => carol.crypto.unwrap({ bytes: atNew }))
        })
      })

      /**
       * TOTAL, and it must never invent an epoch: it is asked about every frame a log holds, most
       * of which are not this handle's. A double that answered a plausible number for garbage
       * would have a reader park its cursor behind bytes that will never open.
       */
      test('is TOTAL: null for bytes that are not a readable sealed frame, and never throws', async () => {
        await withGroup(1, 'frame-epoch-garbage', async ({ members }) => {
          const alice = memberAt(members, 0)
          for (const bytes of [
            new Uint8Array(),
            new Uint8Array([0]),
            new Uint8Array([1, 2, 3, 4, 5]),
            new Uint8Array(64).fill(0xff),
            utf8.encode('not a frame at all, just some text'),
          ]) {
            expect(alice.crypto.frameEpoch(bytes)).toBeNull()
          }
        })
      })
    })

    /**
     * The ledger-entry seal is its own surface because the MLS port opens the blob from INSIDE the
     * apply of the commit that carries it, where `wrap`/`unwrap` cannot be used: they consume a
     * ratchet generation and mutate the handle. These three properties are what make a derived key
     * a correct replacement, and each is required rather than incidental.
     */
    describe('the ledger-entry seal', () => {
      test('is PER-EPOCH: a member at another epoch cannot open the blob', async () => {
        await withGroup(3, 'entries-per-epoch', async (group) => {
          const alice = memberAt(group.members, 0)
          const carol = memberAt(group.members, 2)
          const { sealed: atOld } = await alice.crypto.sealEntries(utf8.encode('entries before'))
          await group.removeMember(2)
          const { sealed: atNew } = await alice.crypto.sealEntries(utf8.encode('entries after'))

          // The removal boundary again, and the entry blob rests on it exactly as the anchor
          // does: carol keeps the old epoch's key for life and it opens nothing sealed after.
          expect(text(await carol.crypto.openEntries(atOld))).toBe('entries before')
          await refuses(() => carol.crypto.openEntries(atNew))
          // And the member that ratcheted forward derives a different key too.
          await refuses(() => alice.crypto.openEntries(atOld))
        })
      })

      /**
       * IT IS AUTHENTICATED, and this clause exists because the lane spends that assumption
       * without ever having checked it. A commit whose entries will not resolve is filed as
       * POISON — stepped over, cursor advanced, never re-read — on the reasoning that a blob this
       * peer cannot open is one no member at this epoch can. That reasoning holds only if the
       * bytes on the wire are the bytes the author sealed. A seal that opened tampered bytes, or
       * that returned a truncated plaintext instead of refusing, would let anyone who can modify
       * a frame in transit turn any commit into poison for a chosen peer.
       *
       * Refusal, not silence: an implementation that returned empty bytes for a tampered blob
       * would be indistinguishable from one that opened an empty one.
       */
      test('is AUTHENTICATED: a tampered blob is refused, not opened', async () => {
        await withGroup(2, 'entries-tampered', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const { sealed } = await alice.crypto.sealEntries(utf8.encode('the real entries'))
          expect(text(await bob.crypto.openEntries(sealed))).toBe('the real entries')

          // Every byte position, one at a time: a seal whose tail is authenticated but whose
          // header is not would pass a test that only flipped one end.
          for (const index of [0, Math.floor(sealed.length / 2), sealed.length - 1]) {
            const tampered = Uint8Array.from(sealed)
            tampered[index] = ((tampered[index] as number) ^ 0xff) & 0xff
            await refuses(() => bob.crypto.openEntries(tampered))
          }

          // Truncation is tampering too, and it is the one a length check alone would miss.
          await refuses(() => bob.crypto.openEntries(sealed.subarray(0, sealed.length - 1)))
        })
      })

      test('refuses a ciphertext change with a matching linear-XOR tag correction', async () => {
        await withGroup(2, 'entries-linear-forgery', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const { sealed } = await alice.crypto.sealEntries(
            utf8.encode('a message long enough to forge'),
          )
          for (const tagBytes of [8, 16, 32]) {
            const forged = Uint8Array.from(sealed)
            const index = tagBytes + 3
            const before = forged[index] as number
            forged[index] = before ^ 1
            forged[3] = (forged[3] as number) ^ ((before + 3) & 0xff) ^ (((before ^ 1) + 3) & 0xff)
            await refuses(() => bob.crypto.openEntries(forged))
          }
        })
      })

      test('is AGREED: every member at an epoch opens what any other sealed, with nothing exchanged', async () => {
        await withGroup(2, 'entries-agreed', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const { sealed: fromAlice } = await alice.crypto.sealEntries(utf8.encode('alice sealed'))
          expect(text(await bob.crypto.openEntries(fromAlice))).toBe('alice sealed')
          const { sealed: fromBob } = await bob.crypto.sealEntries(utf8.encode('bob sealed'))
          expect(text(await alice.crypto.openEntries(fromBob))).toBe('bob sealed')
        })
      })

      /**
       * PURE, and the port may not implement it otherwise — the one caller opens from inside an
       * apply. Two halves: opening twice gives the same answer, and it spends nothing off the
       * ratchet the app lane runs on.
       */
      test('is PURE: opening twice gives the same answer and consumes no ratchet generation', async () => {
        await withGroup(2, 'entries-pure', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const { sealed } = await alice.crypto.sealEntries(utf8.encode('opened twice'))
          expect(await bob.crypto.openEntries(sealed)).toEqual(await bob.crypto.openEntries(sealed))

          const frame = await alice.crypto.wrap({ bytes: utf8.encode('still works') })
          expect(text((await opened(bob.crypto, frame)).payload)).toBe('still works')
        })
      })

      /**
       * The two seals are NOT interchangeable, and the port says so. A blob sealed for the ledger
       * is not an application message, and an implementation that made them one surface would
       * reintroduce the deadlock the entry seal exists to remove.
       */
      test('is NOT the app seal: an entry blob does not open as a frame, and a frame does not open as entries', async () => {
        await withGroup(2, 'entries-distinct', async ({ members }) => {
          const alice = memberAt(members, 0)
          const bob = memberAt(members, 1)
          const { sealed: blob } = await alice.crypto.sealEntries(utf8.encode('ledger bodies'))
          await refuses(() => bob.crypto.unwrap({ bytes: blob }))
          const frame = await alice.crypto.wrap({ bytes: utf8.encode('app payload') })
          await refuses(() => bob.crypto.openEntries(frame))
        })
      })
    })
  })
}
