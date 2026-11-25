import type { DurableClock } from './durable-clock.js'
import type { QuiesceLease } from './source-wire.js'
export type GroupCryptoExportSecretParams = {
  label: string
  length?: number
}

export type GroupCryptoWrapParams = {
  bytes: Uint8Array
  aad?: Uint8Array
}

export type GroupCryptoUnwrapParams = {
  bytes: Uint8Array
  expectedAAD?: Uint8Array
  frame?: PreOpenAppFrameRef
}

import type { AdmissionContext, AppDrainPrerequisite, EvictionInstallResult } from './admission.js'
import type { SafetyHold } from './control/safety.js'
import type {
  AdoptionExpected,
  AdoptionWriteFactory,
  EpochIdentity,
  GroupKey,
} from './control/types.js'
import { compareLogPositions, type LogPosition } from './cursor.js'
import type { CapturedRecoveryPort } from './recovery-types.js'

/**
 * Consumer-supplied MLS crypto port: epoch number, epoch-bound domain-separated exported secrets
 * (`exportSecret`), byte-level encrypt/decrypt (`wrap`/`unwrap`), and the ledger-entry seal
 * (`sealEntries`/`openEntries`). group-rpc never imports MLS.
 *
 * TWO SEALS, not interchangeable. `wrap`/`unwrap` are ratchet-backed: each open consumes a
 * message key and mutates the handle. `sealEntries`/`openEntries` use a key DERIVED from the
 * epoch, so opening is pure and may run from inside a commit's own apply — the one place it does
 * run, and which the ratchet-backed pair cannot serve.
 *
 * `epoch()` is a hint for display and logging; every decision uses the epoch a result reports.
 * `wrap`/`unwrap` close over the live group and always use current epoch state. `unwrap` returns
 * the authenticated sender (`senderDID`), REQUIRED — see {@link GroupUnwrapResult}.
 *
 * `wrap` takes an optional `aad`, so fixed-topic lanes adapt it to a `ByteTransform` closure, whilst
 * directed lanes pass it directly. `unwrap`'s optional `expectedAAD`
 * is compared PRE-OPEN, so a wrong-topic frame costs no ratchet generation.
 *
 * `unwrap` opens current and retained past epochs. Other readable epochs refuse with
 * {@link FrameEpochError} before decrypting.
 *
 * `unwrap` throwing is ORDINARY CONTROL FLOW on the read paths, not an error — it means "not my
 * epoch". Readers walk logs full of frames from epochs they don't hold and drop them without
 * treating them as corrupt.
 *
 * IMPLEMENTING THIS PORT OBLIGES RUNNING `@kumiai/rpc-conformance` AGAINST THE IMPLEMENTATION.
 * Not a recommendation: the suite is where this port's contract actually lives, and the clauses
 * exist because implementations got them wrong. A host that writes its own `GroupCrypto` and does
 * not run the suite has an untested crypto boundary, whatever else it tests.
 */
export type GroupCrypto = {
  durableClock?: DurableClock
  /** Construction snapshot of the number of past epochs whose receive keys are retained. */
  readonly keyRetention: number
  /** Published hint; decisions must use an epoch returned by the operation they await. */
  epoch(): number
  /**
   * An MLS exporter secret for THIS epoch, domain-separated by `label`: different labels at the
   * same epoch MUST derive different bytes (a conformance clause, not a suggestion).
   *
   * `label` IS REQUIRED, deliberately: an optional/ignored label type-checks against an
   * implementation that returns identical bytes for every purpose — silent cross-domain key
   * reuse, since nothing throws or type-errors. Required fails loudly instead. Do not make this
   * optional or give it a default.
   *
   * `length` defaults to the implementation's natural export length (32 bytes for every real
   * implementation here, matching XChaCha20-Poly1305's key size) and MAY be overridden. RFC 9420
   * binds `length` into the exporter's `KDFLabel` struct (§8.5), so a same-label export at a
   * different length is an INDEPENDENT key, not a truncation or extension of the default-length
   * one.
   *
   * THE METHOD HERE WHOSE MOST CONSEQUENTIAL FAILURE MODE IS SILENT. Derive these bytes from
   * anything a removed member keeps — a lifelong recovery secret, a group id, a constant — and
   * nothing fails: the group works, members talk, removals remove, the roster and epoch are
   * right, the health monitor is quiet. The single symptom is that an evicted member can still
   * name and read the app topic, because the topic derives from this. That is why the conformance
   * clause "is PER-EPOCH: the group rotates onto a different secret and the removed member keeps
   * the old one" is not optional for a hand-rolled implementation.
   *
   * `sealEntries`/`openEntries` below rest on the same per-epoch removal boundary and fail the
   * same silent way: key either off anything but this epoch's secret and a removed member opens
   * the ledger-entry blobs of every commit enacted after its removal, with nothing throwing to
   * say so.
   */
  exportSecret(
    params: GroupCryptoExportSecretParams,
  ): ExportSecretResult | Promise<ExportSecretResult>
  wrap(params: GroupCryptoWrapParams): Uint8Array | Promise<Uint8Array>
  /**
   * Open a sealed app frame and recover who sent it. Returns {@link GroupUnwrapResult}, whose
   * `senderDID` is REQUIRED: an implementation that cannot name the sender must throw, not return
   * the field missing. See {@link GroupUnwrapResult} for why.
   *
   * `expectedAAD` is compared PRE-OPEN: authenticating without opening defends against wrong-topic
   * frames that would otherwise burn a ratchet generation (DoS).
   * A readable frame outside current and retained epochs throws {@link FrameEpochError} before decrypting.
   */
  unwrap(params: GroupCryptoUnwrapParams): GroupUnwrapResult | Promise<GroupUnwrapResult>
  unwrapBatch?(frames: Array<OpenAppInput>): Promise<Array<OpenAppResult>>
  /** Cleartext app AAD for pre-open routing. Untrusted until unwrap authenticates it. Never throws. */
  frameAAD(bytes: Uint8Array): Uint8Array | null
  /** Present iff opened app frames and their consumed handle state are saved atomically. */
  pending?: PendingAppFrames
  /**
   * The epoch a sealed frame was sealed at, read from its own CLEARTEXT without opening it —
   * structural and pre-open, like {@link GroupMLS.readCommitHeader} is pre-apply. `null` for
   * bytes that are not a readable sealed frame. Must NOT throw: it is asked about every frame a
   * log holds, most of which are not this handle's to open.
   *
   * A frame sealed AHEAD can open once the reader catches up; one sealed BELOW needs retained keys. This
   * cleartext hint helps route frames before opening. A mismatched open reports the authoritative
   * direction in {@link FrameEpochError}.
   *
   * UNTRUSTED: it's the publisher's word, relayed by an untrusted hub. Use it only to decide what
   * to try, never to decide bytes are authentic — only `unwrap` is authoritative about opening.
   *
   * Real host: MLS carries the epoch in a PrivateMessage's cleartext; `@kumiai/mls` exports
   * `readMessageEpoch`.
   */
  frameEpoch(bytes: Uint8Array): number | null
  /**
   * Seal the ledger-entry blob a Commit carries, under a key derived from THIS epoch's exporter
   * secret. Its twin is {@link openEntries}.
   *
   * SEPARATE FROM `wrap`/`unwrap`: those consume a ratchet generation and mutate the handle on
   * open, so they can't serve an open that must run from inside the apply of the commit carrying
   * the blob. Derived-key sealing makes opening PURE — idempotent, re-entrant, no ratchet cost.
   *
   * PER-EPOCH: a different epoch derives a different key, so a removed member can't open entries
   * from a commit enacted after its removal.
   *
   * AGREED WITHOUT EXCHANGE: every member at an epoch derives the same key from state it already
   * holds — nothing transported, nothing to distribute or lose.
   *
   * The applying peer always holds the right key: a Commit is applied at the epoch it's framed
   * at, and its author sealed the blob at that same epoch (a host that has already advanced
   * cannot frame a commit) — so any peer in a position to apply it is, by construction, at the
   * sealing epoch, including a returning member replaying the log in order.
   *
   * Confidentiality from the hub is all this buys. The bodies are signed, content-addressed
   * tokens whose trust comes from their own signatures, which the MLS port re-verifies; the seal
   * authenticates nobody.
   */
  sealEntries(bytes: Uint8Array): SealEntriesResult | Promise<SealEntriesResult>
  /**
   * Open a blob {@link sealEntries} produced at THIS epoch. Throws for bytes sealed at any other
   * epoch, for a group this member is not in, or for bytes that aren't a sealed blob — the same
   * "not mine" `unwrap` throwing means, read the same way.
   *
   * PURE: opening the same bytes twice gives the same answer and changes no handle state.
   * Callers open from inside an apply.
   */
  openEntries(sealed: Uint8Array): Uint8Array | Promise<Uint8Array>
}

export type PreOpenAppFrameRef = GroupKey & {
  /** Stable identity derived from topic and ciphertext. */
  id: string
  topicID: string
  protocol: string
  /** App-lane anchor epoch of the frame's segment. */
  segment: number
  /** Position in this topic's log. */
  position: string
}

export type AppFrameRef = PreOpenAppFrameRef & { procedure: string }

export type OpenAppInput = {
  frame: PreOpenAppFrameRef
  ciphertext: Uint8Array
  expectedAAD?: Uint8Array
}

export type ExportSecretResult = { secret: Uint8Array; epoch: number }
export type SealEntriesResult = { sealed: Uint8Array; epoch: number }
export type RecoveryRefusalReason = 'binding' | 'lapse' | 'floor' | 'policy' | 'invalid'
export type RecoveryConfirmationBinding = {
  groupID: string
  requestID: string
  position: string
  commitDigest: string
}

export type RecoveryVerdict = {
  groupID: string
  requestID: string
  position: string
  commitDigest: string
} & (
  | { verdict: 'confirmed'; epoch: number; tag: string }
  | { verdict: 'superseded' }
  | {
      verdict: 'refused'
      reason: RecoveryRefusalReason
      refusalAuthority?: 'authenticated-commit'
    }
)
export type OpenedRecoveryVerdict = { signer: string; verdict: RecoveryVerdict }
export type RecoveryCommitValidation = {
  epoch: number
  /** A completed dry-run, safe to memoise within this epoch. */
  valid?: true
  refusal?: RecoveryRefusalReason
  refusalAuthority?: 'authenticated-commit'
}
export type ProcessCommitResult =
  | {
      applied: false
      advanced: false
      prerequisite: AppDrainPrerequisite
      epochBefore?: never
      epochAfter?: never
      refusal?: never
      validation?: never
    }
  | {
      prerequisite?: never
      /** The state was adopted and saved, including self-removal without an epoch advance. */
      applied: boolean
      advanced: boolean
      epochBefore: number
      epochAfter: number
      refusal?: RecoveryRefusalReason
      /** Unavailable requires no adoption, no advance and equal before/after epochs. */
      validation?: 'unavailable'
    }

export type FrameEpochErrorParams = {
  frameEpoch: number
  handleEpoch: number
}

/** A frame refused against the locked handle epoch, before spending a decrypt key. */
export class FrameEpochError extends Error {
  #frameEpoch: number
  #handleEpoch: number

  constructor({ frameEpoch, handleEpoch }: FrameEpochErrorParams) {
    super(`frame epoch ${frameEpoch} differs from handle epoch ${handleEpoch}`)
    this.name = 'FrameEpochError'
    this.#frameEpoch = frameEpoch
    this.#handleEpoch = handleEpoch
  }

  get frameEpoch(): number {
    return this.#frameEpoch
  }

  get handleEpoch(): number {
    return this.#handleEpoch
  }
}

export type OpenAppResult =
  | { kind: 'opened'; record: PendingAppFrame; handleEpoch: number }
  | { kind: 'refused'; frame: PreOpenAppFrameRef; reason: 'malformed-plaintext'; keyConsumed: true }
  | {
      kind: 'refused'
      frame: PreOpenAppFrameRef
      reason: 'invalid-ciphertext' | 'wrong-aad' | 'duplicate' | 'invalid-position'
      keyConsumed: false
    }
  | {
      kind: 'refused'
      frame: PreOpenAppFrameRef
      reason: 'past-epoch'
      keyConsumed: false
      frameEpoch: number
      handleEpoch: number
    }
  | {
      kind: 'held'
      frame: PreOpenAppFrameRef
      reason: 'future-epoch'
      frameEpoch: number
      handleEpoch: number
    }
  | { kind: 'held'; frame: PreOpenAppFrameRef; reason: 'unsupported-version' }

export type PendingAppFrame = {
  frame: AppFrameRef
  payload: Uint8Array
  senderDID: string
  epoch: number
  idempotencyKey: string
}

export type ExemptionScope =
  | {
      kind: 'topics'
      topics: Array<{
        protocol: string
        topicID: string
        after: string | null
        targetHead: string | null
      }>
    }
  | { kind: 'occurrence'; topicID: string; position: string; frameID: string }
  | { kind: 'unbounded'; topicID: string; after: string | null }
  | { kind: 'source'; key: GroupKey }

export type AppDrainExemption = {
  id: string
  key: GroupKey
  transition: string
  scope: ExemptionScope
  cause: 'skip' | 'abandon' | 'manual-recovery' | 'successor' | 'drop-frame' | 'replace' | 'delete'
  at: number
}

/** Owed independently of the decision's adoption or incarnation retirement. */
export type AppDrainNotice = {
  id: string
  exemption: Omit<AppDrainExemption, 'transition'> & { transition: string | null }
}

export type PendingAppFrames = {
  /**
   * Atomically save the decision, immutable notice and optional done/cursor coverage.
   * Without an open obligation, drop supplies notice (transition null) instead of exemption.
   * Drop always requires a matching occurrence scope and drop-frame cause. No transition is invented.
   * Identical replays write nothing, including after adoption and notice acknowledgement.
   * Reused IDs or consumed transitions with different payloads conflict.
   * Callers must refuse a first abandon for an already adopted transition, beyond the retained commit window too.
   */
  abandon(
    params:
      | {
          exemption: AppDrainExemption
          notice?: never
          drop?: { frameID: string; topicID: string; position: string }
        }
      | {
          exemption?: never
          notice: AppDrainNotice & {
            exemption: {
              transition: null
              cause: 'drop-frame'
              scope: { kind: 'occurrence'; frameID: string; topicID: string; position: string }
            }
          }
          drop: { frameID: string; topicID: string; position: string }
        },
  ): Promise<void>
  exemptions(key: GroupKey): Promise<Array<AppDrainExemption>>
  /** Managed notices remain available after source retirement. Ack removes only the notice. */
  listAppDrainNotices(): Promise<Array<AppDrainNotice>>
  ackAppDrainNotice(id: string): Promise<void>
  /** Every saved, uncompleted record in (segment, position) order. A completed ID is never listed again. */
  list(): Promise<Array<PendingAppFrame>>
  /** Unknown IDs resolve successfully. A completed ID must never be listed again. */
  complete(id: string): Promise<void>
}

/** A failed atomic handle-state and pending-record write; callers may retry the same frame. */
export class AppFrameStorageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AppFrameStorageError'
  }
}

/** Whether an open refused a frame sealed at an epoch the handle has not reached. */
// Both checks go by name: a host with two copies of this package still classifies correctly.
export function isFrameAhead(error: unknown): error is FrameEpochError {
  if (!(error instanceof Error) || error.name !== 'FrameEpochError') return false
  const { frameEpoch, handleEpoch } = error as FrameEpochError
  return (
    typeof frameEpoch === 'number' && typeof handleEpoch === 'number' && frameEpoch > handleEpoch
  )
}

export function isAppFrameStorageError(error: unknown): error is AppFrameStorageError {
  return error instanceof Error && error.name === 'AppFrameStorageError'
}

/** Pending frames follow segment and code-unit log-position order. */
export function sortPendingAppFrames<T extends PendingAppFrame>(frames: Array<T>): Array<T> {
  return [...frames].sort((a, b) => {
    if (a.frame.segment !== b.frame.segment) return a.frame.segment - b.frame.segment
    return compareLogPositions(a.frame.position, b.frame.position)
  })
}

/**
 * `GroupCrypto.unwrap`'s result: an opened app frame's plaintext and the AUTHENTICATED sender
 * recovered from it. rpc's OWN type, not `@kumiai/broadcast`'s `UnwrapResult` — deliberately,
 * though otherwise identical in shape.
 *
 * `senderDID` IS REQUIRED. Broadcast's `UnwrapResult` carries `senderDID?: string` because
 * broadcast also serves transports with no identity to recover; reusing it here would let an
 * implementation return a frame with no sender, and callers would silently treat
 * "unauthenticated" the same as "authenticated as nobody in particular". group-rpc's app lane is
 * always MLS-sealed, so there's no identity-less case to accommodate: a sender is either PRESENT
 * and CORRECT, or the open throws. Optional would type-check against an implementation that has
 * no sender to give and quietly returns one anyway. Do not widen this back to optional.
 * `epoch` is the locked handle epoch. `frameEpoch` is the authenticated sealing epoch.
 */
export type GroupUnwrapResult = {
  payload: Uint8Array
  senderDID: string
  epoch: number
  frameEpoch: number
}

/**
 * One occupied leaf of a group's ratchet tree. `rosterEntries()` yields these in ascending
 * `leafIndex` order.
 */
export type RosterEntry = {
  /** Normalized short DID of the member holding this leaf. */
  did: string
  /**
   * MLS ratchet-tree leaf index. Stable WHILE this leaf remains present — a commit that does not
   * remove this member does not move it. A remove-then-rejoin (external commit) MAY reassign it:
   * the rejoin takes the leftmost blank, which need not be the slot just vacated. Not a stable
   * per-member identity across a membership gap.
   */
  leafIndex: number
  /**
   * The leaf credential's long form when it carries one, else `id` (real impl:
   * `parsed.longForm ?? parsed.id`). Never absent — but NOT a dereferenceable/resolvable DID
   * guarantee: it is whatever the credential holds, and for an id with no long form it is the id.
   */
  longForm: string
  /**
   * Names the KeyPackage this leaf was Added from, for as long as the leaf still holds that
   * KeyPackage's leaf node — until the member's own first path or Update replaces it. Absent once
   * it has, and absent on a leaf that entered by external commit (its leaf node is path-made).
   * Opaque, compared only for equality; unique per KeyPackage (real impl: the leaf's HPKE
   * encryption key).
   *
   * Read around {@link GroupMLS.processCommit} it says whether the Commit ADDED a leaf: only an
   * Add puts a KeyPackage leaf node into the tree, so a value present after and absent before is
   * an Add — including one the `did` diff cannot see, a Remove and an Add of the SAME DID in one
   * Commit (a stale-leaf replacement). An ordinary path or Update commit only ever drops a value,
   * never brings one. See {@link "roster".detectLeafAdmission}.
   *
   * Optional for implementations that cannot read it; the lane then sees only `did` changes.
   */
  admission?: string
}

/**
 * What a Commit says about itself, readable WITHOUT applying it and without decrypting: the
 * epoch it's framed at, its author, and whether it's an external commit. All come from the
 * commit's own bytes, never from the frame's transport sender — that's the hub's word, and the
 * hub is not trusted.
 *
 * The two facts have different trust and availability — conflating them is a defect. The epoch
 * is CLEARTEXT: keyless, readable at any epoch, only the publisher's word. The committer is
 * AUTHENTICATED: recovering it needs the epoch's sender-data secret, so it's available only for
 * a commit framed at the reader's own current epoch. A header demanding both would be unreadable
 * for every commit but the reader's own — precisely the frame a peer that fell behind must read.
 */
export type CommitHeader = {
  /**
   * The epoch the Commit is framed at — the epoch every member that can apply it is at. Always
   * present: rides the message's cleartext, needs no key.
   *
   * UNAUTHENTICATED: use only to decide what to TRY, never to decide bytes are authentic.
   * Anything that can publish to the commit topic can claim any epoch here.
   */
  epoch: number
  /**
   * The MLS-authenticated author of the Commit. Not the publisher of the frame.
   *
   * ABSENT when it cannot be authenticated — for a member commit, every epoch but the reader's
   * own, since resolving it means decrypting sender-data with the epoch secret the reader holds
   * right now. Absent means "cannot vouch for who wrote this", NEVER "no one wrote it": never
   * substitute an unauthenticated committer for a missing one.
   */
  committerDID?: string
  /**
   * Whether this Commit is an EXTERNAL commit: its committer joined the group with the commit
   * itself rather than from a leaf it already held — a rejoin.
   *
   * The app-lane anchor rotates on it and CANNOT be told any other way: a rejoin by a member the
   * roster still holds changes no DID ({@link rosterEntries} reads the same `did` set before and
   * after) but MAY move that member's `leafIndex` (leftmost-blank, not necessarily the just-
   * vacated slot — RFC 9420 §12.4.3.2). A `did`-set diff can't see the rejoin either way, yet the
   * rejoiner's fresh handle would anchor where it booted while the group stayed put — so the
   * commit has to say so itself.
   *
   * Structural and pre-apply, like its neighbours: an external commit is a public message from a
   * non-member, readable from the frame without advancing state, carrying its committer's DID in
   * its own UpdatePath leaf (it has no pre-commit leaf to resolve one from). Absent — like
   * `false` — for an ordinary member commit.
   *
   * Structural means UNAUTHENTICATED: it says what shape the frame is, never that the rejoin is
   * genuine, so it must not be read as permission for anything the committer guards.
   */
  external?: boolean
}

/** Context delivered alongside a received Commit on the raw handshake lane. */
export type CommitContext = {
  /** Built from the staged state and committed with the adoption's state save. */
  adoption?: AdoptionWriteFactory
  /**
   * The hub-authenticated publisher of the frame — the transport sender, NOT the
   * MLS committer. Auxiliary (logging, rate-limiting), not an authorization boundary.
   */
  senderDID?: string
  /** The sealed ledger bodies carried by this delivered frame only. */
  sealedEntries?: Uint8Array
}

export type PendingRecoveryConfirmationKeyParams = {
  position: string
  commitDigest: string
}

/**
 * A speculative external rejoin. Publication alone never authorises adoption.
 * The caller confirms the target epoch before accepting it.
 */
export type LegacyPendingRecovery = {
  candidateIdentity: EpochIdentity
  epoch: number
  /** Mark an authoritative binding/lapse/floor refusal. Bounded memory survives ratchets, not restart. */
  markBindingUnusable(): void
  /** Bind judgement to the published tuple and derive from the speculative epoch. */
  confirmationKey(params: PendingRecoveryConfirmationKeyParams): Promise<Uint8Array>
  /** Call after confirmationKey resolves. Failed bindings or signer gates are advisory. */
  judgeVerdict(opened: OpenedRecoveryVerdict): Promise<'authoritative' | 'advisory'>
  /** The external-commit bytes, framed at the epoch the sealed GroupInfo described. */
  commit: Uint8Array
  /**
   * Adopt the confirmed handle once. Repeated calls share the same acceptance.
   * Standard groups still need ledger bootstrap after adoption.
   */
  onAccepted(
    write: AdoptionWriteFactory,
    admission?: AdmissionContext,
  ): Promise<EvictionInstallResult>
  /** Sealed restorable candidate. Managed facades return cached bytes after checking their original binding. */
  serialize(): Uint8Array
}

export type PendingRecovery = LegacyPendingRecovery

/** Restored adoption must co-commit its control changes with the candidate state. */
export type RestoredPendingRecovery = Omit<PendingRecovery, 'onAccepted'> & {
  onAccepted(
    write: AdoptionWriteFactory,
    admission?: AdmissionContext,
  ): Promise<EvictionInstallResult>
}

/** {@link GroupMLS.applyRecovery} result: a recovery to adopt, a renewal to run first, or nothing. */
export type AppliedRecovery = PendingRecovery | { renewalRequired: true } | null

export type SendAdmission =
  | { epoch: number; admissible: true }
  | {
      epoch: number
      admissible: false
      reason:
        | 'lapsed'
        | 'rotation-required'
        | 'stranded'
        | 'fork-halted'
        | 'terminal'
        | 'backup-restored'
        | 'recovery-unavailable'
        | 'spent-set-corrupt'
    }

/** The signed fields of a recovery ask that verified. */
export type VerifiedRecoveryRequest = {
  groupID: string
  requestID: string
  requesterDID: string
}

/** Confirmation key for an applied external commit, and the epoch it was derived at. */
export type RecoveryConfirmationKey = { epoch: number; key: Uint8Array }

export type GroupMLSConfirmationKeyParams = {
  position: string
  commitDigest: string
}

export type GroupMLSSealRecoveryVerdictParams = {
  request: Uint8Array
  verdict: RecoveryVerdict
}

export type GroupMLSOpenRecoveryVerdictParams = {
  requestKey: Uint8Array
  sealed: Uint8Array
  requestID: string
}

export type GroupMLSProcessCommitParams = {
  lease?: QuiesceLease
  admission?: AdmissionContext
  commit: Uint8Array
  context: CommitContext
}

export type GroupMLSCreateRecoveryRequestParams = {
  comparisonEpoch?: number
  requestID: string
  deadlineMs?: number
}

export type GroupMLSApplyRecoveryParams = {
  requestKey: Uint8Array
  sealed: Uint8Array
  requestID: string
}

export type GroupMLSOpenSealedLedgerParams = {
  requestKey: Uint8Array
  sealed: Uint8Array
  requestID: string
}

/**
 * Consumer-supplied MLS lifecycle port. Sibling to {@link GroupCrypto}: this drives the
 * handshake lane — applying Commits to advance the epoch, re-syncing a stranded peer. group-rpc
 * owns transport + orchestration; the consumer owns MLS state and any storage/atomicity below
 * this interface.
 *
 * Like {@link GroupCrypto}, implementing this port obliges running `@kumiai/rpc-conformance`
 * against the implementation. Eight of this port's members once had no clause at all, across the
 * recovery and ledger lanes, which carry the group's whole authority state — the gap was invisible
 * until the suite was made to cover the shape rather than a sample of it.
 */
export type GroupMLS = {
  quiesceSource?(transition: string): Promise<QuiesceLease>
  /** Total recognition digest of the re-encoded MLS commit, excluding its entry blob. */
  ownCommitDigest(commit: Uint8Array): string | null
  /** Dry-run the external commit on isolated current state. Faults and unavailable validation lack authority. */
  validateRecoveryCommit(commit: Uint8Array): Promise<RecoveryCommitValidation>
  capturedRecovery?: CapturedRecoveryPort
  /** Retained public obligations, available without restoring private MLS state. */
  getRecoveryLedger?(): Promise<Array<string>>
  /** Core incarnation-bound sink. Replays an existing hold synchronously and returns an unsubscribe. */
  onSafetyChanged?: (sink: (reason: SafetyHold) => void) => () => void
  onSafetyHold?: (latch: (reason: NonNullable<SafetyHold>) => void) => () => void
  /** Verify the signed ask without requiring its issuer to remain in the current tree. */
  /** Sign the saved publication tuple with the requester's identity key. */
  signRecoveryConfirmation(binding: RecoveryConfirmationBinding): Promise<Uint8Array>
  /** Public verification remains available after terminal and grants no recovery authority. */
  /** Verify the tuple and require the original signed request's issuer. */
  verifyRecoveryConfirmation(
    binding: RecoveryConfirmationBinding,
    signature: Uint8Array,
    requesterDID: string,
  ): Promise<boolean>
  /** Verify public request bytes against immutable group identity, including after terminal. */
  verifyRecoveryRequest(request: Uint8Array): Promise<VerifiedRecoveryRequest | null>
  confirmationKey(params: GroupMLSConfirmationKeyParams): Promise<RecoveryConfirmationKey>
  sealRecoveryVerdict(params: GroupMLSSealRecoveryVerdictParams): Promise<Uint8Array>
  openRecoveryVerdict(
    params: GroupMLSOpenRecoveryVerdictParams,
  ): Promise<OpenedRecoveryVerdict | null>
  /** Published with the epoch, without taking the handle lock. */
  sendAdmission(): SendAdmission
  /** Read the current handle epoch under the host's handle lock. */
  readEpoch(): Promise<number>
  /** Read the source identity under the host handle lock. */
  readRecoverySource(): Promise<AdoptionExpected>
  /**
   * The leaves this handle's ratchet tree currently holds, one {@link RosterEntry} per leaf, in
   * ascending `leafIndex` order. Purely local: reads no secret, advances nothing.
   *
   * Read around {@link processCommit} to tell a Commit that dropped a leaf from one that didn't:
   * a `did` present before and absent after means a Remove was enacted (robust to a Commit
   * carrying both an Add and a Remove). Compared as a set of `did` — order and `leafIndex` do not
   * matter to that diff (see {@link "roster".detectRosterChange}).
   *
   * Membership only: a rejoin by a member the roster still holds changes no `did` and is invisible
   * to a `did` diff — {@link CommitHeader.external} is what the lane rotates on for that. A
   * same-DID leaf replacement is invisible to it too, and {@link RosterEntry.admission} is what
   * the lane rotates on for that.
   */
  rosterEntries(): Promise<Array<RosterEntry>>
  /**
   * Read what a Commit says about itself — epoch, committer, and whether it's external — WITHOUT
   * advancing state. Lets the lane classify a frame (epoch = this peer's to apply? committer =
   * this peer's own? a rejoin?) before touching it; none of those may be answered by trying and
   * failing.
   *
   * `null` means ONE thing: these bytes are not a Commit at all — undecodable, truncated, or some
   * other message kind. It does NOT mean "a Commit I could not read": the lane files `null` as
   * poison and steps over it, so a port that returned `null` for every commit framed away from
   * its own epoch would make a peer that fell behind read the group's entire future as garbage
   * and report itself fully reconciled at a dead epoch.
   *
   * If the bytes are a Commit, always return its `epoch`. Return `committerDID` only when the
   * Commit itself authenticates one — leave it ABSENT rather than guessing, never fill it from
   * the frame's transport sender. Sender-data identification alone is insufficient: verify the
   * commit-content signature before reporting a member committer.
   *
   * Async and handle-bound: a real host recovers a member commit's committer by decrypting its
   * sender-data with the epoch secret and mapping the sender leaf to a DID against the ratchet
   * tree — both reachable only on the handle the host already holds, and only for a Commit
   * framed at the epoch that handle is at. That's why the committer is optional and the epoch is
   * not. An external commit needs neither: its committer's DID rides its own UpdatePath leaf
   * (which is also what makes it recognizable as external) — but the port must still check the
   * commit's own signature before reporting a committer; it must not report one it hasn't
   * authenticated. The port reaches its own handle internally; the lane awaits.
   */
  readCommitHeader(commit: Uint8Array): Promise<CommitHeader | null>
  /**
   * Apply a received Commit and durably persist the result with `context.adoption` when supplied.
   * Reports adoption separately from epoch advancement: self-removal is applied without advancing.
   *
   * A frame it cannot apply has `applied: false`, `advanced: false` and equal before/after epochs:
   * a throw leaves the cursor put
   * and re-reads the frame, wedging the lane on it forever (a late joiner would wedge on its own
   * add-commit, the first frame it reads). A Commit at another epoch, or one policy refuses, is
   * also `{ advanced: false }`.
   *
   * Copies the commit and delivered blob before awaiting. Missing named entries open lazily
   * from that frame. An absent blob supplies no bodies.
   *
   * Storage and provider failures propagate unchanged for local retry, without adopting state.
   * DeliveredEntryCopyError and missing bodies skip this copy with coverage uncertainty.
   * Unsupported entry versions also preserve the upgrade diagnostic. Delivery failure supplies
   * no membership refusal or authority to retire a live build.
   */
  processCommit(params: GroupMLSProcessCommitParams): Promise<ProcessCommitResult>
  /** Check lifecycle binding availability once before a recovery attempt requests GroupInfo. */
  prepareRecovery(): Promise<'ready' | 'renewal-required'>
  /** Dispose an in-flight request, then clear its reference (caller-owned raw key when unmanaged). */
  releaseRecoveryRequest(requestKey: Uint8Array): void
  /**
   * Mint the rendezvous request this peer publishes to ask the group for its state: an HPKE
   * keypair for this one request, public half in a token signed by this member's identity key.
   * Managed ports return an opaque `requestKey` reference. Unmanaged ports return the
   * caller-owned private half. The caller retains it for the attempt (durably for a recorded rejoin).
   */
  createRecoveryRequest(
    params: GroupMLSCreateRecoveryRequestParams,
  ): Promise<{ request: Uint8Array; requestKey: Uint8Array }>
  /**
   * Answer another member's request: verify the token, check the requester still holds a leaf in
   * THIS member's current ratchet tree, seal current GroupInfo to the ephemeral key inside the
   * signed request, AND vouch for it with a membership attestation signed by this member's DID
   * key, binding the group, the request, and the exact GroupInfo bytes. The seal itself is HPKE
   * base mode and authenticates no one; the attestation is what lets the requester tell this
   * member's reply from an observer's forgery.
   *
   * Authorization is roster-intrinsic: a removed member gets nothing from any responder that has
   * applied its removal. Throws for a request it refuses; the peer stays silent.
   */
  sealGroupInfo(request: Uint8Array): Promise<Uint8Array>
  /** Requires a complete reconciled prefix. Captures its committed cursor/identity atomically. */
  sealGroupInfo(request: Uint8Array, captureHead: LogPosition | null): Promise<Uint8Array>
  /**
   * Open a sealed reply with the key minted for `requestID` and BUILD the external commit that
   * rejoins this peer. Non-mutating: the rejoined handle is adopted only in
   * {@link PendingRecovery.onAccepted}, because the commit still has to win a compare-and-set at
   * the head AND obtain a counted member confirmation.
   *
   * `null` for bytes this peer cannot open OR cannot trust. HPKE base mode needs only the
   * requester's public ephemeral key, which rides the public request in the clear — so a
   * hub-injected or observer-forged reply may DECRYPT. What refuses it: the responder must sign
   * the reply with its DID key (the signer must hold a leaf in this peer's last-known tree), and
   * the offered GroupInfo's group id and genesis anchor must match the group being healed. A
   * reply the AEAD refuses, or one that fails either check, is `null`; a throw is tolerated and
   * read the same way.
   */
  applyRecovery(params: GroupMLSApplyRecoveryParams): Promise<AppliedRecovery>
  /** Restore the sealed candidate without adopting, rebuilding host callbacks and verdict judgement. */
  restoreRecovery(candidate: Uint8Array, requestKey: Uint8Array): Promise<RestoredPendingRecovery>
  /**
   * Whether the ledger this handle holds is the whole ledger its OWN GroupContext attests to: the
   * head folded from the entries it holds, against the authenticated head it carries. Purely
   * local. False means incomplete — {@link bootstrapLedger} must run before this handle can be
   * trusted to fold a roster or judge an incoming commit. A handle that rejoined by external
   * commit reads false: empty ledger against a live, non-genesis head.
   */
  isLedgerComplete(): Promise<boolean>
  /**
   * The WHOLE ordered ledger this handle holds, as signed tokens — what a peer about to rejoin
   * snapshots as entries it may still owe, and filters its re-enactment against once the group's
   * ledger is back. Purely local, never on the wire (a responder uses {@link sealLedger}).
   *
   * Order is load-bearing: the head is a chain digest, so a permuted list of the same tokens
   * folds to a different head and the requester rejects it.
   */
  getLedger(): Promise<Array<string>>
  /**
   * Answer another member's ledger gather: verify the token, check the requester still holds a
   * leaf in THIS member's current ratchet tree, and seal this handle's whole ordered ledger to
   * the ephemeral key inside the signed request.
   *
   * Same roster-intrinsic authorization as {@link sealGroupInfo}, not a nicety: the ledger is the
   * group's whole authority state on a public secretless topic, and a responder that sealed
   * without checking would hand every role and promotion to any stranger who minted a request.
   * Throws for a request it refuses; the peer stays silent.
   *
   * The seal is EPOCH-INDEPENDENT and must remain so: the requester can be at an older epoch than
   * every responder (it crashed between rejoin and bootstrap, and the lane gathers before it
   * pulls), and a reply sealed under the responder's current epoch would be unopenable by it.
   */
  sealLedger(request: Uint8Array): Promise<Uint8Array>
  /**
   * Open a sealed gather reply with the key minted for `requestID`, returning the responder's
   * whole ordered ledger as signed tokens.
   *
   * `null` when the AEAD refuses the bytes. It does NOT prove the sealer was a member: unlike the
   * GroupInfo reply, the ledger reply carries no attestation, and HPKE base mode authenticates no
   * one, so an observer of the request can forge a reply that decrypts. The key is NOT consumed:
   * every responder answers, and the requester must open the next reply after dropping one.
   *
   * Opening proves NOTHING about who sealed the tokens. The bound is {@link bootstrapLedger}'s
   * head check: a reply reproducing this group's authenticated head is its whole ledger in order;
   * a forged, lying, reordered or truncated one fails and is dropped — withhold, never rewrite. A
   * forged reply that merely decrypts costs one gather attempt: denial of service, not compromise.
   */
  openSealedLedger(params: GroupMLSOpenSealedLedgerParams): Promise<Array<string> | null>
  /**
   * Install a gathered ledger, verified against the authenticated head BEFORE a single entry is
   * folded. REPLACES the ledger this handle holds — sound because a list reproducing the head
   * this handle's own GroupContext carries IS the group's entire ledger, in order.
   *
   * Throws for a list whose recomputed head does not match — a lying responder can withhold,
   * never rewrite — and the peer drops that responder and folds the next reply instead.
   */
  bootstrapLedger(tokens: Array<string>): Promise<void>
  /**
   * The epoch-independent secret for the non-rotating handshake/recovery topic. Stable for the
   * group's whole life so a stranded peer on any epoch can always derive the rendezvous.
   * Managed derivation requires current non-terminal recovery admission throughout its crypto awaits.
   */
  exportRecoverySecret(): Uint8Array | Promise<Uint8Array>
}

/**
 * A delivered-copy failure from {@link GroupMLS.processCommit}: named bodies were unavailable
 * from this frame. The lane skips the copy with coverage uncertainty, retaining live builds.
 * Provider and storage exceptions keep their own identity and local retry policy.
 *
 * Matched by NAME, not class: the port is consumer-supplied and its error type is not this
 * package's to import. An error named anything else is treated as an unknown failure — so the
 * name is contract.
 */
export function isMissingLedgerEntries(error: unknown): boolean {
  return error instanceof Error && error.name === 'MissingLedgerEntriesError'
}
