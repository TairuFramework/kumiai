/**
 * Conformance suite for the `GroupMLS` consumer port of `@kumiai/rpc`.
 *
 * `GroupMLS` is the lifecycle half of the seam `GroupCrypto` opens: it reads a Commit's own claims
 * before the peer touches it, applies the ones this member is in a position to apply, and reports
 * the roster the apply left behind. Every clause below is a place a double answered where the real
 * port refuses — a header that named a committer the real port cannot authenticate, a commit
 * modelled as a value to adopt when ts-mls advances the handle in place — and each of those
 * shapes, carried across to a host, is silent data loss or a peer that reports itself reconciled
 * at a dead epoch.
 *
 * The port shape is re-declared STRUCTURALLY, for the reason given in `./group-crypto.js`.
 *
 * @module rpc-conformance/group-mls
 */
import { describe, expect, test } from 'vitest'

/** The `CommitHeader` of `@kumiai/rpc`, re-declared structurally. */
export type ConformanceCommitHeader = {
  epoch: number
  committerDID?: string
  external?: boolean
}

/** The `CommitContext` of `@kumiai/rpc`, re-declared structurally. */
export type ConformanceCommitContext = {
  senderDID?: string
  resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
}

/** The `PendingRecovery` of `@kumiai/rpc`, re-declared structurally. */
export type ConformanceRecoveryRefusalReason = 'binding' | 'lapse' | 'floor' | 'policy' | 'invalid'
export type ConformanceRecoveryVerdict = {
  groupID: string
  requestID: string
  position: string
  commitDigest: string
} & (
  | { verdict: 'confirmed'; epoch: number; tag: string }
  | { verdict: 'superseded' }
  | { verdict: 'refused'; reason: ConformanceRecoveryRefusalReason }
)
export type ConformanceOpenedRecoveryVerdict = {
  signer: string
  verdict: ConformanceRecoveryVerdict
}
export type ConformanceVerifiedRecoveryRequest = {
  groupID: string
  requestID: string
  requesterDID: string
}
export type ConformanceConfirmationKey = { epoch: number; key: Uint8Array }
export type ConformanceSendAdmission =
  | { epoch: number; admissible: true }
  | { epoch: number; admissible: false; reason: 'lapsed' }
export type ConformanceProcessCommitResult = {
  advanced: boolean
  epochBefore: number
  epochAfter: number
  refusal?: ConformanceRecoveryRefusalReason
}
export type ConformanceAppliedRecovery =
  | ConformancePendingRecovery
  | { renewalRequired: true }
  | null
export type ConformanceBoundRecovery = {
  requesterDID: string
  requester: ConformanceGroupMLS
  responder: ConformanceGroupMLS
  ratchet: () => Promise<void>
  replaceBinding: () => Promise<void>
  buildManagementCommit: (
    op: 'log' | 'deny' | 'deny-alias' | 'remove',
  ) => Promise<ConformanceCommit & { entries: Array<string> }>
  denialAliases: { long: string; short: string }
  buildRecoveryCommit: () => Promise<ConformanceCommit>
}
export type ConformanceBoundAdmission = Pick<
  ConformanceBoundRecovery,
  'requester' | 'denialAliases' | 'buildManagementCommit'
> & {
  responder: Pick<ConformanceGroupMLS, 'sealGroupInfo'>
  buildAdmission: (
    authority: 'effective' | 'removed' | 'unavailable' | 'foreign',
  ) => Promise<ConformanceCommit>
}
export type ConformancePendingRecovery = {
  epoch: number
  markBindingUnusable: () => void
  confirmationKey: (params: ConformanceGroupMLSConfirmationKeyParams) => Promise<Uint8Array>
  judgeVerdict: (opened: ConformanceOpenedRecoveryVerdict) => Promise<'authoritative' | 'advisory'>
  commit: Uint8Array
  onAccepted: () => Promise<void>
}

/** The `RosterEntry` of `@kumiai/rpc`, re-declared structurally. */
export type ConformanceRosterEntry = {
  did: string
  leafIndex: number
  longForm: string
  admission?: string
}

export type ConformanceGroupMLSConfirmationKeyParams = {
  position: string
  commitDigest: string
}

export type ConformanceGroupMLSSealRecoveryVerdictParams = {
  request: Uint8Array
  verdict: ConformanceRecoveryVerdict
}

export type ConformanceGroupMLSOpenRecoveryVerdictParams = {
  sealed: Uint8Array
  requestID: string
}

export type ConformanceGroupMLSProcessCommitParams = {
  commit: Uint8Array
  context: ConformanceCommitContext
}

export type ConformanceGroupMLSCreateRecoveryRequestParams = {
  requestID: string
  deadlineMs?: number
}

export type ConformanceGroupMLSApplyRecoveryParams = {
  sealed: Uint8Array
  requestID: string
}

export type ConformanceGroupMLSOpenSealedLedgerParams = {
  sealed: Uint8Array
  requestID: string
}

/**
 * The `GroupMLS` this suite exercises — ALL of it.
 *
 * An earlier version left the recovery and ledger half out, on the reasoning that it is "a
 * multi-party rendezvous whose harness would be most of a peer". That was wrong, and the omission
 * was invisible: eight of twelve port members had no contract, on the two lanes that carry a
 * group's whole authority state. The rendezvous is a lane concern; the PORT is three calls
 * passing bytes between two instances, which is all the clauses below do.
 */
export type ConformanceGroupMLS = {
  verifyRecoveryRequest: (request: Uint8Array) => Promise<ConformanceVerifiedRecoveryRequest | null>
  confirmationKey: (
    params: ConformanceGroupMLSConfirmationKeyParams,
  ) => Promise<ConformanceConfirmationKey>
  sealRecoveryVerdict: (params: ConformanceGroupMLSSealRecoveryVerdictParams) => Promise<Uint8Array>
  openRecoveryVerdict: (
    params: ConformanceGroupMLSOpenRecoveryVerdictParams,
  ) => Promise<ConformanceOpenedRecoveryVerdict | null>
  sendAdmission: () => ConformanceSendAdmission
  readEpoch: () => Promise<number>
  prepareCommitBuild?: () => Promise<void>
  commitBuildFramed?: () => Promise<void>
  rosterEntries: () => Promise<Array<ConformanceRosterEntry>>
  readCommitHeader: (commit: Uint8Array) => Promise<ConformanceCommitHeader | null>
  processCommit: (
    params: ConformanceGroupMLSProcessCommitParams,
  ) => Promise<ConformanceProcessCommitResult>
  exportRecoverySecret: () => Uint8Array | Promise<Uint8Array>
  prepareRecovery: () => Promise<'ready' | 'renewal-required'>
  createRecoveryRequest: (
    params: ConformanceGroupMLSCreateRecoveryRequestParams,
  ) => Promise<Uint8Array>
  sealGroupInfo: (request: Uint8Array) => Promise<Uint8Array>
  applyRecovery: (
    params: ConformanceGroupMLSApplyRecoveryParams,
  ) => Promise<ConformanceAppliedRecovery>
  isLedgerComplete: () => Promise<boolean>
  getLedger: () => Promise<Array<string>>
  sealLedger: (request: Uint8Array) => Promise<Uint8Array>
  openSealedLedger: (
    params: ConformanceGroupMLSOpenSealedLedgerParams,
  ) => Promise<Array<string> | null>
  bootstrapLedger: (tokens: Array<string>) => Promise<void>
}

export type ConformanceMLSMember = {
  did: string
  mls: ConformanceGroupMLS
}

/** A Commit and the context the lane would deliver alongside it. */
export type ConformanceCommit = {
  commit: Uint8Array
  context: ConformanceCommitContext
}

export type ConformanceMLSGroupSealVerdictPayloadParams = {
  member: number
  request: Uint8Array
  verdict: Record<string, unknown>
}

export type ConformanceMLSGroup = {
  groupID: string
  /** Authenticated malformed payloads bypass the sender port's shape guard. */
  sealVerdictPayload: (params: ConformanceMLSGroupSealVerdictPayloadParams) => Promise<Uint8Array>
  /**
   * The ports under test. The COMMITTER is not among them: every Commit here is authored by a
   * member outside this list, so `processCommit` is only ever asked about a RECEIVED commit —
   * which is the case the port's contract is about, and the case the memory double got wrong.
   */
  members: Array<ConformanceMLSMember>
  setEpochHintOffset: (offset: number) => void
  /** The DID of the member that authors the commits, for the committer clauses. */
  committerDID: string
  /**
   * Build a Commit framed at the group's CURRENT epoch, and advance the AUTHOR past it — as a
   * real committer does when the hub accepts, and as nothing else may. `members` are untouched:
   * a member reaches the new epoch by being handed these bytes and not otherwise.
   *
   * `removes` names the index in `members` whose leaf the Commit drops. `adds`, when `true`,
   * invites one genuinely NEW identity — never one already modelled in `members` — so a caller
   * can prove a freed leaf is reused by an arrival the group has never seen, not merely
   * re-verify a DID it already knew. Both implementations already had the primitive this
   * threads through: a real committer's plain (no-`removes`) commit already invites a fresh
   * identity to advance the epoch, and the memory double's commit encoding already carries an
   * `adds` list — `adds` only asks each harness to exercise that existing path on request.
   */
  buildCommit: (options?: { removes?: number; adds?: boolean }) => Promise<ConformanceCommit>
  /**
   * A genuine EXTERNAL commit — a rejoin — framed at the group's current epoch, together with a
   * forgery of it: the same frame with only the claimed author rewritten, which is what a
   * publisher holding no key can produce from a frame it observed.
   *
   * Optional: an implementation with no way to build one says so by omitting it, and the two
   * external clauses are skipped rather than faked.
   */
  buildExternalCommit?: (params: {
    /** The index in `members` that is rejoining. */
    rejoining: number
    /** The DID the forgery claims authored it. */
    forgeAs: string
  }) => Promise<{ genuine: Uint8Array; forged: Uint8Array }>
  dispose?: () => void | Promise<void>
}

export type GroupMLSConformanceParamsCreateGroupParams = {
  size: number
  id: string
}

export type GroupMLSConformanceParams = {
  /** Prefix for the describe block, so a failure names the implementation it came from. */
  label: string
  /** A fresh group of `size` ports plus an outside committer. `id` is unique per case. */
  createGroup: (params: GroupMLSConformanceParamsCreateGroupParams) => Promise<ConformanceMLSGroup>
  createBoundAdmission: (
    binding?: 'root' | 'mbr' | 'membership',
  ) => Promise<ConformanceBoundAdmission>
  createBoundRecovery: (
    binding?: 'root' | 'mbr' | 'membership',
  ) => Promise<ConformanceBoundRecovery>
}

/** The member at `index`, with the assertion the suite would otherwise repeat everywhere. */
function memberAt(members: Array<ConformanceMLSMember>, index: number): ConformanceMLSMember {
  const member = members[index]
  if (member == null) throw new Error(`the harness returned no member at index ${index}`)
  return member
}

const dids = (r: Array<ConformanceRosterEntry>) => r.map((e) => e.did)

const NOT_A_COMMIT: Array<Uint8Array> = [
  new Uint8Array(),
  new Uint8Array([0]),
  new Uint8Array([1, 2, 3, 4, 5]),
  new Uint8Array(64).fill(0xff),
  new TextEncoder().encode('{"not":"a commit"}'),
]

export function testGroupMLSConformance(params: GroupMLSConformanceParams): void {
  const { label, createGroup } = params

  const withGroup = async (
    size: number,
    id: string,
    run: (group: ConformanceMLSGroup) => Promise<void>,
  ): Promise<void> => {
    const group = await createGroup({ size, id })
    try {
      await run(group)
    } finally {
      await group.dispose?.()
    }
  }

  describe(`GroupMLS conformance — ${label}`, () => {
    test('commit build hooks are both present or both absent', async () => {
      await withGroup(2, 'commit-build-hook-pair', async (group) => {
        for (const { mls } of group.members) {
          expect(typeof mls.prepareCommitBuild === 'function').toBe(
            typeof mls.commitBuildFramed === 'function',
          )
        }
      })
    })

    test('commit preparation preserves epoch, admission, roster and ledger', async () => {
      await withGroup(1, 'prepare-commit', async (group) => {
        const member = group.members[0]
        if (member == null) throw new Error('missing member')
        const { mls } = member
        const epoch = await mls.readEpoch()
        const admission = mls.sendAdmission()
        const roster = await mls.rosterEntries()
        const ledger = await mls.getLedger()
        if (mls.prepareCommitBuild == null) return
        if (mls.commitBuildFramed == null) throw new Error('missing commitBuildFramed hook')
        await expect(mls.prepareCommitBuild()).resolves.toBeUndefined()
        await expect(mls.prepareCommitBuild()).resolves.toBeUndefined()
        await expect(mls.commitBuildFramed()).resolves.toBeUndefined()
        await expect(mls.prepareCommitBuild()).resolves.toBeUndefined()
        expect(await mls.readEpoch()).toBe(epoch)
        expect(mls.sendAdmission()).toEqual(admission)
        expect(await mls.rosterEntries()).toEqual(roster)
        expect(await mls.getLedger()).toEqual(ledger)
      })
    })

    test('send admission is synchronous and follows only accepted epoch advances', async () => {
      await withGroup(1, 'send-admission', async (group) => {
        const member = memberAt(group.members, 0)
        const epoch = await member.mls.readEpoch()
        group.setEpochHintOffset(1)
        expect(member.mls.sendAdmission()).toEqual({ epoch, admissible: true })
        const commit = await group.buildCommit()
        expect(member.mls.sendAdmission()).toEqual({ epoch, admissible: true })
        await member.mls.processCommit({ commit: commit.commit, context: commit.context })
        expect(member.mls.sendAdmission()).toEqual({ epoch: epoch + 1, admissible: true })
        await member.mls.processCommit({ commit: commit.commit, context: commit.context })
        expect(member.mls.sendAdmission()).toEqual({ epoch: epoch + 1, admissible: true })
      })
    })
    // Three passes (hint offsets 0, -1, 1) over a real MLS group: slow on CI runners.
    test('commit results and refusals ignore a lagging or leading epoch hint', async () => {
      await withGroup(3, 'lying-epoch-hint', async (group) => {
        const alice = memberAt(group.members, 0)
        const first = await group.buildCommit()
        const future = await group.buildCommit()
        const epoch = (await alice.mls.readCommitHeader(first.commit))?.epoch
        if (epoch == null) throw new Error('commit epoch unreadable')
        for (const [index, offset] of [0, -1, 1].entries()) {
          group.setEpochHintOffset(offset)
          const member = memberAt(group.members, index)
          expect(await member.mls.readEpoch()).toBe(epoch)
          expect(
            await member.mls.processCommit({ commit: future.commit, context: future.context }),
          ).toEqual({
            advanced: false,
            epochBefore: epoch,
            epochAfter: epoch,
          })
          expect(
            await member.mls.processCommit({ commit: first.commit, context: first.context }),
          ).toEqual({
            advanced: true,
            epochBefore: epoch,
            epochAfter: epoch + 1,
          })
          expect(
            await member.mls.processCommit({ commit: first.commit, context: first.context }),
          ).toEqual({
            advanced: false,
            epochBefore: epoch + 1,
            epochAfter: epoch + 1,
          })
          expect(
            await member.mls.processCommit({ commit: new Uint8Array([0]), context: {} }),
          ).toEqual({
            advanced: false,
            epochBefore: epoch + 1,
            epochAfter: epoch + 1,
          })
        }
      })
    }, 30_000)

    describe('readCommitHeader', () => {
      /**
       * The two facts have different trust AND different availability, and conflating them is the
       * defect this contract exists to forbid. The epoch is cleartext and always there; the
       * committer needs the epoch's own secret and is therefore available only at the reader's own
       * epoch — in BOTH directions, since the secret for a ratcheted-past epoch is as gone as one
       * never reached.
       */
      test('returns the epoch for a commit framed at ANY epoch, and the committer only at this member own', async () => {
        await withGroup(2, 'header-availability', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const first = await group.buildCommit()
          const atOwnEpoch = await alice.mls.readCommitHeader(first.commit)
          expect(atOwnEpoch).not.toBeNull()
          const firstEpoch = atOwnEpoch?.epoch as number
          expect(typeof firstEpoch).toBe('number')
          // At the reader's own epoch the commit authenticates its author.
          expect(atOwnEpoch?.committerDID).toBe(group.committerDID)

          // Alice applies it and is now one epoch ON from where that commit was framed.
          expect(
            await alice.mls.processCommit({ commit: first.commit, context: first.context }),
          ).toMatchObject({
            advanced: true,
          })

          // BELOW: the same bytes, read from the epoch after. Epoch still there — that is what
          // lets a walker classify a frame it has passed — and the committer gone.
          const fromAbove = await alice.mls.readCommitHeader(first.commit)
          expect(fromAbove).not.toBeNull()
          expect(fromAbove?.epoch).toBe(firstEpoch)
          expect(fromAbove?.committerDID).toBeUndefined()

          // ABOVE: a commit framed at an epoch this reader has not reached. Bob never applied the
          // first one. This is the frame a peer that fell behind MUST be able to read: a port that
          // answered `null` here would have it file the group's whole future as poison.
          const second = await group.buildCommit()
          const fromBelow = await bob.mls.readCommitHeader(second.commit)
          expect(fromBelow).not.toBeNull()
          expect(fromBelow?.epoch).toBe(firstEpoch + 1)
          expect(fromBelow?.committerDID).toBeUndefined()
        })
      })

      /**
       * `null` means ONE thing: these bytes are not a Commit at all. The lane files `null` as
       * poison and steps over it, so a port that returned it for a commit it merely could not read
       * would make a peer that fell behind walk to the end of the log and report itself fully
       * reconciled at a dead epoch. That is the failure this clause is here to make impossible.
       */
      test('returns null ONLY for bytes that are not a commit', async () => {
        await withGroup(1, 'header-null', async (group) => {
          const alice = memberAt(group.members, 0)
          for (const bytes of NOT_A_COMMIT) {
            expect(await alice.mls.readCommitHeader(bytes)).toBeNull()
          }
        })
      })
    })

    describe('processCommit', () => {
      /**
       * **The double's shape, and why it is wrong.** ts-mls's `processMessage` replaces the
       * handle's own state, so a RECEIVED commit has nothing to adopt — the port advances in
       * place, and the peer reads the new epoch off the same object it handed the bytes to. A
       * double that modelled every commit as a value adopted separately (true only for a commit
       * this member AUTHORED) would have a host double-apply every received one.
       */
      test('advances IN PLACE for a received commit: the roster the same object reports has moved', async () => {
        await withGroup(3, 'apply-in-place', async (group) => {
          const alice = memberAt(group.members, 0)
          const carol = memberAt(group.members, 2)
          expect(dids(await alice.mls.rosterEntries())).toContain(carol.did)

          const removal = await group.buildCommit({ removes: 2 })
          expect(
            await alice.mls.processCommit({ commit: removal.commit, context: removal.context }),
          ).toMatchObject({
            advanced: true,
          })
          // Nothing was adopted, and the roster moved anyway.
          expect(dids(await alice.mls.rosterEntries())).not.toContain(carol.did)
        })
      })

      /**
       * A Commit that removes the local member is one it can never apply: the commit's path
       * excludes the leaf it drops, so the removed member is handed nothing to derive the new
       * epoch from. Its handle stops there — which is what cutting a member off MEANS — and it is
       * `{ advanced: false }` rather than a throw, because the frame is well formed and there is
       * nothing to retry.
       */
      test('a commit removing the LOCAL member does not advance it, and does not throw', async () => {
        await withGroup(3, 'apply-self-removal', async (group) => {
          const bob = memberAt(group.members, 1)
          const carol = memberAt(group.members, 2)

          const removal = await group.buildCommit({ removes: 2 })
          expect(
            await carol.mls.processCommit({ commit: removal.commit, context: removal.context }),
          ).toMatchObject({
            advanced: false,
          })

          // ITS OWN LEAF IS GONE, AND THE EPOCH DID NOT MOVE. This was the one clause the two
          // implementations disagreed about, and the double was the wrong one: it left the tree
          // alone on the reasoning that "a member that cannot apply the commit does not learn its
          // roster from it". ts-mls does learn it — `processMessage` applies the proposals to the
          // tree and returns without throwing — so the removed member reports a roster short by
          // one at an epoch that did not move.
          //
          // That combination exists nowhere else, and undiscriminated it reads as a rotation, so
          // it is a clause and not a footnote: `peer.ts` gates its roster diff on the handle
          // having actually ratcheted precisely because of it.
          expect(dids(await carol.mls.rosterEntries())).not.toContain(carol.did)

          // And the commit is perfectly applicable by everyone else, so what refused it was the
          // removal and not the bytes.
          expect(
            await bob.mls.processCommit({ commit: removal.commit, context: removal.context }),
          ).toMatchObject({
            advanced: true,
          })
        })
      })

      /**
       * A frame it cannot apply is `{ advanced: false }`, NEVER a throw: a throw leaves the lane's
       * cursor put and re-reads the frame, so a port that threw on a commit it was never in a
       * position to apply would wedge the lane on that frame forever — a late joiner would wedge
       * on its own add-commit, the first frame it reads.
       */
      test('a commit framed at another epoch is { advanced: false } and never a throw, in both directions', async () => {
        await withGroup(2, 'apply-other-epoch', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const first = await group.buildCommit()
          expect(
            await alice.mls.processCommit({ commit: first.commit, context: first.context }),
          ).toMatchObject({
            advanced: true,
          })
          // BELOW: alice is past it now. Re-reading the frame she has already applied.
          expect(
            await alice.mls.processCommit({ commit: first.commit, context: first.context }),
          ).toMatchObject({
            advanced: false,
          })

          // ABOVE: bob never applied the first, so the second is framed an epoch ahead of him.
          const second = await group.buildCommit()
          expect(
            await bob.mls.processCommit({ commit: second.commit, context: second.context }),
          ).toMatchObject({
            advanced: false,
          })
          // Bob is exactly where he was: a refusal advances nothing.
          expect(
            await bob.mls.processCommit({ commit: first.commit, context: first.context }),
          ).toMatchObject({
            advanced: true,
          })
        })
      })

      test('bytes that are not a commit are { advanced: false } and never a throw', async () => {
        await withGroup(1, 'apply-garbage', async (group) => {
          const alice = memberAt(group.members, 0)
          for (const bytes of NOT_A_COMMIT) {
            expect(await alice.mls.processCommit({ commit: bytes, context: {} })).toMatchObject({
              advanced: false,
            })
          }
        })
      })
    })

    describe('rosterEntries', () => {
      /**
       * It answers for membership and for nothing else, and it must reflect an APPLIED roster
       * change and only an applied one. The lane reads it around `processCommit` to tell a commit
       * that dropped a leaf from one that did not, and rotates the app-lane anchor on the
       * difference — so a port whose roster moved on a commit it refused would rotate a peer onto
       * a topic no one else is on.
       */
      test('reflects an APPLIED roster change, and only an applied one', async () => {
        await withGroup(3, 'roster-applied', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const carol = memberAt(group.members, 2)

          const before = dids(await alice.mls.rosterEntries())
          expect(before).toContain(carol.did)
          expect(new Set(dids(await bob.mls.rosterEntries()))).toEqual(new Set(before))

          const removal = await group.buildCommit({ removes: 2 })
          // Merely BUILDING it changes nobody's roster: the group moves when a member applies.
          expect(new Set(dids(await alice.mls.rosterEntries()))).toEqual(new Set(before))

          await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
          expect(dids(await alice.mls.rosterEntries())).not.toContain(carol.did)
          // Bob was handed nothing, so his roster is untouched — the lane must be able to tell
          // "this member applied a remove" from "a remove happened somewhere".
          expect(new Set(dids(await bob.mls.rosterEntries()))).toEqual(new Set(before))
        })
      })

      /**
       * PINNED VALUES, not merely "stable": a `leafIndex` that never moves but is otherwise
       * arbitrary (leaf 7, leaf 1000 — whatever an implementation likes, forever) would pass
       * every clause above and still be useless to a caller that has to name a leaf. This clause
       * closes that gap.
       *
       * The dense range is asserted against `entries.length`, NOT against `withGroup`'s `size`:
       * the group's own COMMITTER holds a leaf too — both harnesses seat it in the tree at
       * construction (the real fixture's `createGroup` call, the double's `roster =
       * [COMMITTER_DID, ...dids]` seed) — so an `n`-member conformance group's roster is `n + 1`
       * entries wide. Asserting `{0..size-1}` would be a premise about harness plumbing, not
       * about the port; `{0..entries.length-1}` is the actual dense-and-complete contract.
       */
      test('leafIndex is a dense 0..n-1 on a fresh group, unique, ascending, and stable for untouched members', async () => {
        await withGroup(3, 'roster-leaf-identity', async (group) => {
          const alice = memberAt(group.members, 0)
          const entries = await alice.mls.rosterEntries()

          // A fresh group occupies exactly slots {0..entries.length-1}: dense, no gaps.
          expect(entries.map((e) => e.leafIndex).sort((a, b) => a - b)).toEqual(
            Array.from({ length: entries.length }, (_, i) => i),
          )
          // Unique.
          expect(new Set(entries.map((e) => e.leafIndex)).size).toBe(entries.length)
          // Ascending order as returned.
          expect(entries.map((e) => e.leafIndex)).toEqual(
            [...entries.map((e) => e.leafIndex)].sort((a, b) => a - b),
          )
          // Non-empty longForm (presence only, NOT resolvability).
          for (const e of entries) expect(e.longForm.length).toBeGreaterThan(0)

          // Stability: removing an unrelated member does not move alice's own leafIndex.
          const aliceEntry = entries.find((e) => e.did === alice.did)
          // Narrowed rather than optional-chained: an optional-chained read compared against
          // another optional-chained read below would degrade to `undefined === undefined` and
          // pass vacuously if alice were ever missing from her own roster.
          if (aliceEntry == null) throw new Error('the harness reported no leaf for alice')
          const alice0 = aliceEntry.leafIndex
          const carol = memberAt(group.members, 2)
          expect(dids(entries)).toContain(carol.did)
          const removal = await group.buildCommit({ removes: 2 })
          await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
          const after = await alice.mls.rosterEntries()
          const aliceAfter = after.find((e) => e.did === alice.did)
          if (aliceAfter == null) {
            throw new Error('alice lost her leaf after an unrelated member was removed')
          }
          expect(aliceAfter.leafIndex).toBe(alice0)
        })
      })

      /**
       * FREED-INDEX REUSE, by a genuinely NEW arrival — never a DID the group already modelled.
       * `buildCommit({ adds: true })` is the harness's own primitive for that (see its doc in
       * `ConformanceMLSGroup`), not a helper invented for this test.
       *
       * TWO holes, not one, and non-adjacent: bob's leaf and dave's leaf are freed with carol's
       * leaf left occupied between them, so "leftmost freed" and "most-recently-freed" name two
       * different indices — a single-hole version cannot tell an implementation that always fills
       * the most-recently-vacated slot from one that correctly fills the leftmost blank.
       *
       * The freed leaves are read off `rosterEntries()` BY DID, not assumed to equal the removed
       * members' positions in `group.members`: the committer occupies a leaf of its own in both
       * harnesses (see the earlier test's note), so `group.members[1]`'s leaf is NOT necessarily
       * leaf index `1` — the two are only related through the roster this port actually reports.
       *
       * The newcomer match also excludes every DID the PRE-removal roster held, not just alice and
       * the freed DIDs: an implementation that "filled" the hole by relocating an existing,
       * untouched member (carol) rather than seating the genuine newcomer there would otherwise
       * still satisfy a same-leafIndex, different-freed-DID check.
       */
      test('an add after two removals reuses the LEFTMOST freed leaf index, never a relocated existing member', async () => {
        await withGroup(4, 'roster-leaf-reuse', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const dave = memberAt(group.members, 3)

          const before = await alice.mls.rosterEntries()
          const beforeDIDs = dids(before)
          const bobEntry = before.find((e) => e.did === bob.did)
          // Narrowed rather than optional-chained: `expect` does not narrow.
          if (bobEntry == null) throw new Error('the harness reported no leaf for bob')
          const daveEntry = before.find((e) => e.did === dave.did)
          if (daveEntry == null) throw new Error('the harness reported no leaf for dave')
          const leftFreed = Math.min(bobEntry.leafIndex, daveEntry.leafIndex)
          const rightFreed = Math.max(bobEntry.leafIndex, daveEntry.leafIndex)

          const removeBob = await group.buildCommit({ removes: 1 })
          await alice.mls.processCommit({ commit: removeBob.commit, context: removeBob.context })
          const removeDave = await group.buildCommit({ removes: 3 })
          await alice.mls.processCommit({ commit: removeDave.commit, context: removeDave.context })
          const add = await group.buildCommit({ adds: true })
          await alice.mls.processCommit({ commit: add.commit, context: add.context })

          const entries = await alice.mls.rosterEntries()
          const newcomer = entries.find(
            (e) => e.leafIndex === leftFreed && !beforeDIDs.includes(e.did),
          )
          // The newcomer occupies the LEFTMOST freed leaf and is genuinely new — not an existing
          // member relocated into the hole.
          expect(newcomer).toBeDefined()
          // The rightmost (more-recently-freed) hole stays blank: nothing fills it out of order.
          expect(entries.find((e) => e.leafIndex === rightFreed)).toBeUndefined()
        })
      })

      /**
       * LEAF ADMISSION: the lane rotates the app-lane anchor on an Add the `did` diff cannot see
       * — a Remove and an Add of the same DID in one Commit — by reading which leaves still hold
       * the KeyPackage they were Added with. So an Add MUST bring an admission the roster did not
       * hold, on the arriving leaf; and a Commit that adds nothing MUST NOT bring one, or every
       * ordinary commit would rotate the anchor.
       */
      test('an Add brings a fresh admission on the arriving leaf; a Remove brings none', async () => {
        await withGroup(3, 'roster-admission', async (group) => {
          const alice = memberAt(group.members, 0)
          const admissions = (entries: Array<ConformanceRosterEntry>) =>
            entries.flatMap((e) => (e.admission == null ? [] : [e.admission]))

          const before = await alice.mls.rosterEntries()
          const add = await group.buildCommit({ adds: true })
          await alice.mls.processCommit({ commit: add.commit, context: add.context })
          const added = await alice.mls.rosterEntries()
          const newcomer = added.find((e) => !dids(before).includes(e.did))
          if (newcomer == null) throw new Error('the harness reported no arriving leaf')
          expect(newcomer.admission).toBeDefined()
          expect(admissions(before)).not.toContain(newcomer.admission)

          const removal = await group.buildCommit({ removes: 2 })
          await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
          const removed = await alice.mls.rosterEntries()
          expect(admissions(removed).filter((a) => !admissions(added).includes(a))).toEqual([])
        })
      })

      /**
       * The over-rotation guard: a plain commit's path replaces only the committer's own leaf node,
       * so it can drop an admission and never bring one. An implementation that reported a value on
       * every leaf (say, any leaf's HPKE key) would pass the clause above and rotate the anchor on
       * every commit. A harness whose plain commit is itself an Add (real MLS has no bare advance on
       * this surface) brings exactly the arriving leaf's admission and nothing else.
       */
      test('a plain commit brings no admission beyond an arriving leaf', async () => {
        await withGroup(2, 'roster-admission-plain', async (group) => {
          const alice = memberAt(group.members, 0)
          const admissions = (entries: Array<ConformanceRosterEntry>) =>
            entries.flatMap((e) => (e.admission == null ? [] : [e.admission]))

          const before = await alice.mls.rosterEntries()
          const plain = await group.buildCommit()
          expect(
            await alice.mls.processCommit({ commit: plain.commit, context: plain.context }),
          ).toMatchObject({
            advanced: true,
          })
          const after = await alice.mls.rosterEntries()
          const fresh = after.filter(
            (e) => e.admission != null && !admissions(before).includes(e.admission),
          )
          // Every fresh admission sits on a leaf whose DID the roster did not hold: an arrival.
          for (const entry of fresh) expect(dids(before)).not.toContain(entry.did)
          expect(fresh.length).toBe(after.length - before.length)
        })
      })
    })

    describe('exportRecoverySecret', () => {
      /**
       * EPOCH-INDEPENDENT and agreed, because it names the non-rotating rendezvous a peer stranded
       * at any epoch has to be able to reach. This is the one place the port deliberately does NOT
       * rotate, and an implementation that keyed it off the epoch would leave exactly the peers
       * that need a heal unable to name the topic they heal on.
       */
      test('is stable across an epoch change and agreed between members', async () => {
        await withGroup(3, 'recovery-secret', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const before = await alice.mls.exportRecoverySecret()
          expect(before.length).toBeGreaterThan(0)
          expect(await bob.mls.exportRecoverySecret()).toEqual(before)

          const removal = await group.buildCommit({ removes: 2 })
          await alice.mls.processCommit({ commit: removal.commit, context: removal.context })
          await bob.mls.processCommit({ commit: removal.commit, context: removal.context })

          expect(await alice.mls.exportRecoverySecret()).toEqual(before)
          expect(await bob.mls.exportRecoverySecret()).toEqual(before)
        })
      })
    })

    describe('external commits', () => {
      /**
       * `external` is STRUCTURAL and the committer is not. An external commit carries its author's
       * DID in its own UpdatePath leaf — which is what makes it readable without the epoch secret
       * — but that leaf's credential is a plain field, and only the commit's own signature binds
       * it to an author. A port that reported an external committer it had not checked would let
       * anything that can publish choose who a frame is from, and the app lane rotates its anchor
       * on exactly this flag.
       */
      test('report the rejoiner ONLY when the signature verifies, and the flag either way', async ({
        skip,
      }) => {
        await withGroup(2, 'external-forgery', async (group) => {
          if (group.buildExternalCommit == null) {
            skip('the harness cannot build an external commit for this implementation')
            return
          }
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const { genuine, forged } = await group.buildExternalCommit({
            rejoining: 1,
            forgeAs: alice.did,
          })

          const real = await alice.mls.readCommitHeader(genuine)
          expect(real?.external).toBe(true)
          expect(real?.committerDID).toBe(bob.did)

          // The forgery names its READER as its own author — the one claim a reader acts on by
          // healing. It is still a commit and still recognizably external: both are cleartext.
          const fake = await alice.mls.readCommitHeader(forged)
          expect(fake).not.toBeNull()
          expect(fake?.external).toBe(true)
          expect(fake?.epoch).toBe(real?.epoch)
          // And the committer is what a forger does not get to choose.
          expect(fake?.committerDID).toBeUndefined()
          const receiver = memberAt(group.members, 1)
          expect(await receiver.mls.processCommit({ commit: forged, context: {} })).toMatchObject({
            advanced: false,
            refusal: 'invalid',
          })
        })
      })
    })

    /**
     * THE RECOVERY LANE. A stranded peer asks the group for current state on a topic derived from
     * a secret the whole group shares for life, so anyone who ever held it — including a member
     * the group removed — can mint a well-formed request and put it there. What keeps that from
     * being a way back in is the RESPONDER, and only the responder.
     */
    describe('the recovery round trip', () => {
      test('verified requests name their signed identity, group and request without disclosing a private key', async () => {
        await withGroup(2, 'verify-recovery-request', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const request = await bob.mls.createRecoveryRequest({ requestID: 'verified-ask' })
          expect(await alice.mls.verifyRecoveryRequest(request)).toEqual({
            groupID: group.groupID,
            requestID: 'verified-ask',
            requesterDID: bob.did,
          })
          expect(await alice.mls.verifyRecoveryRequest(new Uint8Array([0]))).toBeNull()
        })
      })
      // Recovery round trips exceed 5s on shared CI runners.
      test.each(['root', 'mbr', 'membership'] as const)(
        'a marked %s replacement binding is not reused after a ratchet or returned again by the host',
        async (binding) => {
          const { requester, responder, ratchet, replaceBinding } =
            await params.createBoundRecovery(binding)
          expect(await requester.prepareRecovery()).toBe('ready')
          const request = await requester.createRecoveryRequest({ requestID: 'mark-binding' })
          const pending = await requester.applyRecovery({
            sealed: await responder.sealGroupInfo(request),
            requestID: 'mark-binding',
          })
          if (pending == null || 'renewalRequired' in pending) throw new Error('No bound candidate')
          const before = await requester.readEpoch()
          expect(pending.markBindingUnusable()).toBeUndefined()
          expect(pending.markBindingUnusable()).toBeUndefined()
          expect(await requester.readEpoch()).toBe(before)
          expect(await requester.prepareRecovery()).toBe('renewal-required')
          await ratchet()
          expect(await requester.prepareRecovery()).toBe('renewal-required')
          await replaceBinding()
          expect(await requester.prepareRecovery()).toBe('ready')
        },
        30_000,
      )

      test.each(['mbr', 'membership'] as const)(
        'an admitted %s leaf recovers with its binding',
        async (binding) => {
          const { requester, requesterDID, responder } = await params.createBoundRecovery(binding)
          expect(dids(await responder.rosterEntries())).toContain(requesterDID)
          expect(await requester.prepareRecovery()).toBe('ready')
          const request = await requester.createRecoveryRequest({ requestID: 'member-binding' })
          const pending = await requester.applyRecovery({
            sealed: await responder.sealGroupInfo(request),
            requestID: 'member-binding',
          })
          if (pending == null || 'renewalRequired' in pending) throw new Error('No bound candidate')
          expect(
            await responder.processCommit({ commit: pending.commit, context: {} }),
          ).toMatchObject({
            advanced: true,
          })
          await pending.onAccepted()
          expect(await requester.readEpoch()).toBe(await responder.readEpoch())
          expect(dids(await requester.rosterEntries())).toContain(requesterDID)
          expect(await requester.prepareRecovery()).toBe('ready')
        },
      )

      test.each(['log', 'deny'] as const)(
        'a management %s entry advances the authenticated ledger',
        async (op) => {
          const { requester, buildManagementCommit, buildAdmission } =
            await params.createBoundAdmission()
          const before = await requester.readEpoch()
          const previousLedger = await requester.getLedger()
          const built = await buildManagementCommit(op)
          expect(built.entries.length).toBeGreaterThan(0)
          expect(
            await requester.processCommit({ commit: built.commit, context: built.context }),
          ).toMatchObject({
            advanced: true,
            epochBefore: before,
            epochAfter: before + 1,
          })
          expect(await requester.getLedger()).toEqual([...previousLedger, ...built.entries])
          expect(await requester.getLedger()).toEqual(expect.arrayContaining(built.entries))
          const roster = await requester.rosterEntries()
          const ledger = await requester.getLedger()
          const admission = await buildAdmission(op === 'log' ? 'unavailable' : 'effective')
          expect(
            await requester.processCommit({ commit: admission.commit, context: admission.context }),
          ).toMatchObject(
            op === 'log' ? { advanced: true } : { advanced: false, refusal: 'invalid' },
          )
          if (op === 'deny') {
            expect(await requester.readEpoch()).toBe(before + 1)
            expect(await requester.rosterEntries()).toEqual(roster)
            expect(await requester.getLedger()).toEqual(ledger)
          }
        },
      )

      test('recovery refuses a stale reply that drops a known denial', async () => {
        const { requester, responder, buildManagementCommit, buildAdmission } =
          await params.createBoundAdmission()
        expect(await requester.prepareRecovery()).toBe('ready')
        const request = await requester.createRecoveryRequest({ requestID: 'retain-denial' })
        const staleReply = await responder.sealGroupInfo(request)
        const fresh = await requester.applyRecovery({
          sealed: staleReply,
          requestID: 'retain-denial',
        })
        expect(fresh).not.toBeNull()
        expect(fresh).not.toHaveProperty('renewalRequired')
        const denial = await buildManagementCommit('deny')
        expect(
          await requester.processCommit({ commit: denial.commit, context: denial.context }),
        ).toMatchObject({
          advanced: true,
        })
        const epoch = await requester.readEpoch()
        const roster = await requester.rosterEntries()
        const ledger = await requester.getLedger()
        const admission = await buildAdmission('effective')
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'invalid',
        })

        expect(
          await requester.applyRecovery({ sealed: staleReply, requestID: 'retain-denial' }),
        ).toBeNull()
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'invalid',
        })
        expect(await requester.readEpoch()).toBe(epoch)
        expect(await requester.rosterEntries()).toEqual(roster)
        expect(await requester.getLedger()).toEqual(ledger)
      })

      test("another member's incarnation is refused on membership admission", async () => {
        const { requester, buildAdmission } = await params.createBoundAdmission('membership')
        const epoch = await requester.readEpoch()
        const roster = await requester.rosterEntries()
        const ledger = await requester.getLedger()
        const admission = await buildAdmission('foreign')
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'binding',
        })
        expect(await requester.readEpoch()).toBe(epoch)
        expect(await requester.rosterEntries()).toEqual(roster)
        expect(await requester.getLedger()).toEqual(ledger)
      })

      test('a long-form denial refuses short-form admission', async () => {
        const { requester, denialAliases, buildManagementCommit, buildAdmission } =
          await params.createBoundAdmission()
        expect(denialAliases.long).toMatch(/^did:peer:4/)
        expect(denialAliases.long.startsWith(`${denialAliases.short}:`)).toBe(true)
        const denial = await buildManagementCommit('deny-alias')
        expect(
          await requester.processCommit({ commit: denial.commit, context: denial.context }),
        ).toMatchObject({
          advanced: true,
        })
        const epoch = await requester.readEpoch()
        const roster = await requester.rosterEntries()
        const ledger = await requester.getLedger()
        const admission = await buildAdmission('effective')
        expect(
          await requester.processCommit({ commit: admission.commit, context: admission.context }),
        ).toMatchObject({
          advanced: false,
          refusal: 'invalid',
        })
        expect(await requester.readEpoch()).toBe(epoch)
        expect(await requester.rosterEntries()).toEqual(roster)
        expect(await requester.getLedger()).toEqual(ledger)
        expect(dids(await requester.rosterEntries())).not.toContain(denialAliases.short)
      })

      test.each(['mbr', 'membership'] as const)(
        'a removed %s member root is refused on recovery from a stale handle',
        async (binding) => {
          const { requester, responder, buildManagementCommit } =
            await params.createBoundRecovery(binding)
          expect(await requester.prepareRecovery()).toBe('ready')
          await buildManagementCommit('remove')
          const epoch = await requester.readEpoch()
          const roster = await requester.rosterEntries()
          const ledger = await requester.getLedger()
          const request = await requester.createRecoveryRequest({ requestID: 'removed-root' })
          const sealed = await responder.sealGroupInfo(request)
          const candidate = await requester.applyRecovery({ sealed, requestID: 'removed-root' })
          expect(candidate == null || 'renewalRequired' in candidate).toBe(true)
          expect(await requester.readEpoch()).toBe(epoch)
          expect(await requester.rosterEntries()).toEqual(roster)
          expect(await requester.getLedger()).toEqual(ledger)
        },
      )

      test.each(['mbr', 'membership'] as const)(
        'a removed %s member root is refused on a received external commit',
        async (binding) => {
          const { responder, buildManagementCommit, buildRecoveryCommit } =
            await params.createBoundRecovery(binding)
          await buildManagementCommit('remove')
          const epoch = await responder.readEpoch()
          const roster = await responder.rosterEntries()
          const ledger = await responder.getLedger()
          const recovery = await buildRecoveryCommit()
          expect(
            await responder.processCommit({ commit: recovery.commit, context: recovery.context }),
          ).toMatchObject({
            advanced: false,
            refusal: 'binding',
          })
          expect(await responder.readEpoch()).toBe(epoch)
          expect(await responder.rosterEntries()).toEqual(roster)
          expect(await responder.getLedger()).toEqual(ledger)
        },
      )

      test.each(['removed', 'unavailable'] as const)(
        'a %s member root is refused on admission',
        async (authority) => {
          const { requester, buildManagementCommit, buildAdmission } =
            await params.createBoundAdmission()
          if (authority === 'removed') {
            const removal = await buildManagementCommit('remove')
            expect(
              await requester.processCommit({ commit: removal.commit, context: removal.context }),
            ).toMatchObject({
              advanced: true,
            })
          }
          const epoch = await requester.readEpoch()
          const roster = await requester.rosterEntries()
          const ledger = await requester.getLedger()
          const admission = await buildAdmission(authority)
          expect(
            await requester.processCommit({ commit: admission.commit, context: admission.context }),
          ).toMatchObject({
            advanced: false,
            refusal: 'binding',
          })
          expect(await requester.readEpoch()).toBe(epoch)
          expect(await requester.rosterEntries()).toEqual(roster)
          expect(await requester.getLedger()).toEqual(ledger)
        },
      )
      test('pending exporter agrees with survivors without adopting, and acceptance is idempotent', async () => {
        await withGroup(2, 'confirmation-exporter', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const before = await bob.mls.readEpoch()
          const request = await bob.mls.createRecoveryRequest({ requestID: 'confirm' })
          const pending = await bob.mls.applyRecovery({
            sealed: await alice.mls.sealGroupInfo(request),
            requestID: 'confirm',
          })
          if (pending == null || 'renewalRequired' in pending)
            throw new Error('No pending recovery')
          const deriving = pending.confirmationKey({ position: 'position', commitDigest: 'digest' })
          pending.markBindingUnusable()
          expect(await bob.mls.prepareRecovery()).toBe('ready')
          await expect(
            pending.confirmationKey({ position: 'other', commitDigest: 'digest' }),
          ).rejects.toThrow()
          const key = await deriving
          expect(key).toHaveLength(32)
          expect(await bob.mls.readEpoch()).toBe(before)
          expect(pending.epoch).toBe((await alice.mls.readEpoch()) + 1)
          const result = await alice.mls.processCommit({ commit: pending.commit, context: {} })
          expect(result.advanced).toBe(true)
          expect(
            await alice.mls.confirmationKey({ position: 'position', commitDigest: 'digest' }),
          ).toEqual({
            epoch: pending.epoch,
            key,
          })
          expect(
            (await alice.mls.confirmationKey({ position: 'position', commitDigest: 'other' })).key,
          ).not.toEqual(key)
          expect(
            (await alice.mls.confirmationKey({ position: 'other', commitDigest: 'digest' })).key,
          ).not.toEqual(key)
          await pending.onAccepted()
          await pending.onAccepted()
          expect(await bob.mls.readEpoch()).toBe(pending.epoch)
        })
      })
      test('sealed verdicts retain request keys, separate domains and bind the complete tuple', async () => {
        await withGroup(2, 'verdict-contract', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const request = await bob.mls.createRecoveryRequest({ requestID: 'verdict' })
          const reply = await alice.mls.sealGroupInfo(request)
          const pending = await bob.mls.applyRecovery({ sealed: reply, requestID: 'verdict' })
          if (pending == null || 'renewalRequired' in pending)
            throw new Error('No pending recovery')
          await pending.confirmationKey({ position: 'position', commitDigest: 'digest' })
          const verdict: ConformanceRecoveryVerdict = {
            groupID: group.groupID,
            requestID: 'verdict',
            position: 'position',
            commitDigest: 'digest',
            verdict: 'refused',
            reason: 'policy',
          }
          const sealed = await alice.mls.sealRecoveryVerdict({ request, verdict })
          const opened = await bob.mls.openRecoveryVerdict({ sealed, requestID: 'verdict' })
          expect(opened).toEqual({ signer: alice.did, verdict })
          expect(await bob.mls.openRecoveryVerdict({ sealed, requestID: 'verdict' })).toEqual(
            opened,
          )
          expect(await bob.mls.openRecoveryVerdict({ sealed, requestID: 'other' })).toBeNull()
          expect(
            await bob.mls.openRecoveryVerdict({ sealed: reply, requestID: 'verdict' }),
          ).toBeNull()
          expect(await bob.mls.openSealedLedger({ sealed, requestID: 'verdict' })).toBeNull()
          if (opened == null) throw new Error('No opened verdict')
          expect(await pending.judgeVerdict(opened)).toBe('authoritative')
          expect(await pending.judgeVerdict({ ...opened, signer: 'did:peer:unknown' })).toBe(
            'advisory',
          )
          expect(
            await pending.judgeVerdict({ ...opened, verdict: { ...verdict, position: 'other' } }),
          ).toBe('advisory')
        })
      })

      test.each([
        { verdict: 'unknown' },
        { verdict: 'refused', reason: 'unknown' },
        { verdict: 'refused' },
        { verdict: 'confirmed', epoch: -1, tag: 'tag' },
        { verdict: 'confirmed', epoch: 1.5, tag: 'tag' },
        { verdict: 'confirmed', epoch: 0, tag: 42 },
        { verdict: 'superseded', position: '' },
        { verdict: 'superseded', commitDigest: 42 },
      ])('malformed sealed verdicts are refused: %j', async (change) => {
        await withGroup(2, 'malformed-verdict', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const request = await bob.mls.createRecoveryRequest({ requestID: 'malformed' })
          const verdict = {
            groupID: group.groupID,
            requestID: 'malformed',
            position: 'position',
            commitDigest: 'digest',
            ...change,
          }
          const sealed = await group.sealVerdictPayload({ member: 0, request, verdict })
          expect(await bob.mls.openRecoveryVerdict({ sealed, requestID: 'malformed' })).toBeNull()
          await expect(
            alice.mls.sealRecoveryVerdict({
              request,
              verdict: verdict as ConformanceRecoveryVerdict,
            }),
          ).rejects.toThrow()
        })
      })

      test('a member answers another member, and the reply rebuilds a rejoin', async () => {
        await withGroup(2, 'recovery-round-trip', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const epochBefore = await bob.mls.readEpoch()
          expect(await bob.mls.prepareRecovery()).toBe('ready')
          expect(await bob.mls.readEpoch()).toBe(epochBefore)
          const request = await bob.mls.createRecoveryRequest({ requestID: 'req-1' })
          const sealed = await alice.mls.sealGroupInfo(request)
          const pending = await bob.mls.applyRecovery({ sealed, requestID: 'req-1' })

          // Narrowed rather than optional-chained: `expect` does not narrow, and a chain that
          // short-circuits would TypeError on `.length` instead of failing this assertion.
          if (pending == null || 'renewalRequired' in pending)
            throw new Error('applyRecovery returned no pending commit')
          expect(pending.commit).toBeInstanceOf(Uint8Array)
          expect(pending.commit.length).toBeGreaterThan(0)
        })
      })

      /**
       * AUTHORIZATION IS ROSTER-INTRINSIC, not a check a caller can forget. A removed member keeps
       * the rendezvous secret for life — it is epoch-independent by design, so a stranded peer on
       * any epoch can always reach the group — so the request it mints is indistinguishable from
       * an honest one. The only thing standing between it and the group's current GroupInfo is
       * that no responder holding its removal will answer.
       *
       * A double that answered anyway would make eviction cosmetic, and nothing else in the stack
       * would notice: the lane's job is to deliver the request, not to judge it.
       */
      test('a responder that has applied a removal refuses the removed member', async () => {
        await withGroup(2, 'recovery-refuses-removed', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          // Bob is removed. Alice applies it; Bob cannot, so he still holds a live handle and the
          // rendezvous secret — exactly the position an evicted member is in.
          const removal = await group.buildCommit({ removes: 1 })
          expect(
            await alice.mls.processCommit({ commit: removal.commit, context: removal.context }),
          ).toMatchObject({
            advanced: true,
          })
          expect(dids(await alice.mls.rosterEntries())).not.toContain(bob.did)

          const request = await bob.mls.createRecoveryRequest({ requestID: 'req-removed' })
          await expect(alice.mls.sealGroupInfo(request)).rejects.toThrow()
        })
      })

      test('a reply minted for another request does not open', async () => {
        await withGroup(2, 'recovery-wrong-request', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const request = await bob.mls.createRecoveryRequest({ requestID: 'req-a' })
          const sealed = await alice.mls.sealGroupInfo(request)

          // The same bytes, opened against a different request's key. `null` or a throw — the lane
          // reads both the same way — but never a PendingRecovery.
          await expect(
            bob.mls.applyRecovery({ sealed, requestID: 'req-b' }).catch(() => null),
          ).resolves.toBeNull()
        })
      })

      /**
       * The rendezvous topic must be reachable by a peer at ANY epoch, including one that has
       * fallen far behind — that is the whole point of a lane for peers that cannot follow the
       * group. A secret that moved with the epoch would strand exactly the peers it exists for.
       */
      test('the recovery secret does not move with the epoch', async () => {
        await withGroup(2, 'recovery-secret-stable', async (group) => {
          const alice = memberAt(group.members, 0)
          const before = await alice.mls.exportRecoverySecret()
          const commit = await group.buildCommit()
          await alice.mls.processCommit({ commit: commit.commit, context: commit.context })
          expect(await alice.mls.exportRecoverySecret()).toEqual(before)
        })
      })
    })

    /**
     * THE LEDGER GATHER. The ledger is the group's whole authority state — who is an admin, and so
     * who may add, remove, promote and demote. It travels on the same public secretless topic, so
     * every clause here is about a responder refusing, or a requester refusing to believe.
     */
    describe('the ledger gather', () => {
      test('a member seals its whole ordered ledger to another member, who opens it', async () => {
        await withGroup(2, 'ledger-round-trip', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const request = await bob.mls.createRecoveryRequest({ requestID: 'gather-1' })
          const sealed = await alice.mls.sealLedger(request)
          const opened = await bob.mls.openSealedLedger({ sealed, requestID: 'gather-1' })

          expect(opened).toEqual(await alice.mls.getLedger())
        })
      })

      /**
       * Same roster-intrinsic authorization as `sealGroupInfo`, and it matters more here: this
       * reply is the group's entire authority state, sealed to whatever key the requester put in
       * its own request. A responder that sealed without checking would hand every role and
       * promotion to any stranger who minted one.
       */
      test('a responder that has applied a removal refuses to seal its ledger', async () => {
        await withGroup(2, 'ledger-refuses-removed', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const removal = await group.buildCommit({ removes: 1 })
          await alice.mls.processCommit({ commit: removal.commit, context: removal.context })

          const request = await bob.mls.createRecoveryRequest({ requestID: 'gather-removed' })
          await expect(alice.mls.sealLedger(request)).rejects.toThrow()
        })
      })

      /**
       * THE KEY IS NOT CONSUMED, and the lane depends on it: every responder answers one gather,
       * so the requester opens reply after reply until one folds to its authenticated head. A port
       * that spent the key on the first open would leave a peer able to consider exactly one
       * responder — and the first reply may be the forged one.
       */
      test('opening one reply does not prevent opening the next', async () => {
        await withGroup(3, 'ledger-two-replies', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)
          const carol = memberAt(group.members, 2)

          const request = await carol.mls.createRecoveryRequest({ requestID: 'gather-many' })
          const fromAlice = await alice.mls.sealLedger(request)
          const fromBob = await bob.mls.sealLedger(request)

          expect(
            await carol.mls.openSealedLedger({ sealed: fromAlice, requestID: 'gather-many' }),
          ).not.toBeNull()
          expect(
            await carol.mls.openSealedLedger({ sealed: fromBob, requestID: 'gather-many' }),
          ).not.toBeNull()
        })
      })

      test('a reply sealed for another request does not open', async () => {
        await withGroup(2, 'ledger-wrong-request', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const request = await bob.mls.createRecoveryRequest({ requestID: 'gather-a' })
          const sealed = await alice.mls.sealLedger(request)
          await expect(
            bob.mls.openSealedLedger({ sealed, requestID: 'gather-b' }).catch(() => null),
          ).resolves.toBeNull()
        })
      })

      /**
       * OPENING PROVES NOTHING ABOUT WHO SEALED IT — the gather reply carries no attestation, and
       * an observer of the request can forge one that decrypts. The bound is `bootstrapLedger`'s
       * head check: a list reproducing the head this handle's OWN GroupContext attests to is the
       * group's whole ledger in order, and anything else is refused. A lying responder can
       * withhold; it can never rewrite.
       */
      test('bootstrapLedger refuses a ledger that does not fold to the head this handle attests to', async () => {
        await withGroup(2, 'ledger-head-check', async (group) => {
          const alice = memberAt(group.members, 0)
          const bob = memberAt(group.members, 1)

          const honest = await alice.mls.getLedger()
          if (honest.length === 0) {
            // Nothing to doctor: this implementation's groups carry no ledger entries, so the
            // clause has no subject. Stated rather than silently passing.
            expect(await bob.mls.getLedger()).toEqual([])
            return
          }

          // Genuinely signed tokens, one dropped. No forgery is required, which is the point.
          await expect(bob.mls.bootstrapLedger(honest.slice(0, -1))).rejects.toThrow()

          // And the honest list is accepted, so what refused above was the omission.
          await expect(bob.mls.bootstrapLedger(honest)).resolves.toBeUndefined()
          expect(await bob.mls.getLedger()).toEqual(honest)
        })
      })

      /**
       * `isLedgerComplete` is how a peer knows it must gather before it can be trusted to fold a
       * roster or judge a commit. A port that answered `true` for a handle holding nothing would
       * let a rejoined peer judge commits against an empty authority state.
       */
      test('reports completeness against the head the handle carries', async () => {
        await withGroup(2, 'ledger-complete', async (group) => {
          const alice = memberAt(group.members, 0)
          expect(await alice.mls.isLedgerComplete()).toBe(true)
        })
      })
    })
  })
}
