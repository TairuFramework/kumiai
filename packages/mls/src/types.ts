import type { ControllerLog } from '@kokuin/controller'
import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'

import type { ControllerBinding } from './credential.js'
import type { KeyPackageBytes, PrivateKeyPackageBytes } from './engine/key-package-codec.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import type { CommitPolicyContext } from './policy.js'

export type { YieldOptions } from '@kokuin/token'

export type GroupOptions = {
  /** Creator or key-package leaf binding. Creates a lifecycle group when passed to createGroup. */
  controller?: ControllerBinding
  /** Authoritative creator log. Required when creating a lifecycle group. */
  controllerLog?: ControllerLog
  /** Lifecycle leaf lifetime in seconds. Defaults to 86,400; maximum 604,800. */
  leafLifetime?: number
  /** Lifecycle trusted grant lifetime in seconds. Defaults to 2,592,000; maximum 31,536,000. */
  trustedGrantLifetime?: number
  /** Kokuin provider for tokens, capabilities, controllers and MLS signatures. */
  crypto?: KokuinCryptoProvider
  /** Ciphersuite name. Defaults to MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519. */
  ciphersuiteName?: string
  /** Group extensions. */
  extensions?: Array<GroupExtension>
  /**
   * Leaf capability codepoints. At createGroup, overrides the
   * auto-derived capabilities; at createKeyPackageBundle, sets the invitee
   * leaf's capabilities (default: controlCapabilities()).
   */
  capabilities?: LeafCapabilities
  /**
   * Default commit policy for the resulting GroupHandle. Invoked during
   * processMessage for each incoming commit or standalone proposal; return
   * 'reject' to refuse it (the handle stays at its pre-commit epoch and
   * processMessage throws CommitRejectedError). Overridable per call.
   *
   * Replaces the default role rules after mandatory credential and lifecycle gates accept.
   * A caller policy cannot admit a change rejected by those gates. To extend the default
   * role rules, call defaultCommitPolicy from the callback.
   */
  commitPolicy?: CommitPolicy
  /**
   * Fetch control-ledger entry bodies the local ledger lacks. Invoked in the
   * commit pre-pass with the content ids an incoming commit's envelope names but
   * the handle does not hold. Returns signed tokens; the pre-pass keeps only a
   * token whose content-addressed digest matches the requested id and whose
   * signature verifies, so the resolver is untrusted. When absent, a commit that
   * names an unheld entry throws MissingLedgerEntriesError.
   */
  resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
  /**
   * Surface the notarized non-`kumiai.role` ledger entries an accepted commit
   * carried, in envelope order. Never read by kumiai — `kumiai.role` entries fold
   * into the roster, everything else is handed to the consumer here.
   */
  onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
}

export type Invite = {
  /** Group ID the invite is for */
  groupID: string
  /** Intended recipient DID. */
  recipientDID: string
  /** Inviter's DID */
  inviterID: string
  /** The group's whole signed control ledger, in application order, so the joiner
   *  folds the same control state as everyone else. */
  ledgerEntries: Array<string>
}

export type KeyPackageBundle = {
  /** MLS key package (binary) */
  publicPackage: KeyPackageBytes
  /** Private key material (keep secret) */
  privatePackage: PrivateKeyPackageBytes
  /** The DID of the key package owner */
  ownerDID: string
}

export type LeafCapabilities = {
  versions: Array<number>
  ciphersuites: Array<number>
  extensions: Array<number>
  proposals: Array<number>
  credentials: Array<number>
}

export type GroupExtension = { type: number; data: Uint8Array }
// ts-mls keeps only a leaf index, or none, for a proposal's sender.
export type ProposalSender = { kind: 'member'; leafIndex: number } | { kind: 'nonMember' }
export type PendingProposal =
  | { kind: 'remove'; removed: number; sender: ProposalSender }
  | { kind: 'groupContextExtensions'; extensions: Array<GroupExtension>; sender: ProposalSender }
  | { kind: 'psk' | 'reinit' | 'externalInit'; sender: ProposalSender }
  | { kind: 'other'; proposalType: number; sender: ProposalSender }

export type IncomingProposal =
  | { kind: 'add'; identity: Uint8Array; sender: ProposalSender }
  | { kind: 'update'; leafIndex: number; identity: Uint8Array; sender: ProposalSender }
  | PendingProposal
export type IncomingChange =
  | { kind: 'commit'; committer: ProposalSender | null; proposals: Array<IncomingProposal> }
  | { kind: 'proposal'; proposal: PendingProposal }
export type CommitPolicy = (
  change: IncomingChange,
  context: CommitPolicyContext,
) => 'accept' | 'reject'
