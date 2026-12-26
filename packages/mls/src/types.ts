import type { ControllerLog } from '@kokuin/controller'
import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'

import type { ControllerBinding, ResolveControllerChain } from './credential.js'
import type { KeyPackageBytes, PrivateKeyPackageBytes } from './engine/key-package-codec.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import type { CommitPolicyContext } from './policy.js'

export type { YieldOptions } from '@kokuin/token'

export type GroupOptions = {
  resolveControllerChain?: ResolveControllerChain
  capabilityTokens?: Array<string>
  resolveCarriedTokens?: () => Promise<Array<string>>
  controller?: ControllerBinding
  controllerLog?: ControllerLog
  leafLifetime?: number
  trustedGrantLifetime?: number
  directGrantsOnly?: true
  crypto?: KokuinCryptoProvider
  ciphersuiteName?: string
  extensions?: Array<GroupExtension>
  capabilities?: LeafCapabilities
  commitPolicy?: CommitPolicy
  resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
  onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
}

export type Invite = {
  groupID: string
  recipientDID: string
  inviterID: string
  ledgerEntries: Array<string>
}

export type KeyPackageBundle = {
  publicPackage: KeyPackageBytes
  privatePackage: PrivateKeyPackageBytes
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
