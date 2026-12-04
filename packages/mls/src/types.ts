import type { ControllerLog } from '@kokuin/controller'
import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'
import type {
  Capabilities,
  CryptoProvider,
  GroupContextExtension,
  IncomingMessageCallback,
  KeyPackage,
  PrivateKeyPackage,
} from 'ts-mls'

import type { ControllerBinding } from './credential.js'
import type { VerifiedLedgerEntry } from './ledger.js'

export type { YieldOptions } from '@kokuin/token'

export type GroupOptions = {
  controller?: ControllerBinding
  controllerLog?: ControllerLog
  leafLifetime?: number
  trustedGrantLifetime?: number
  cryptoProvider?: CryptoProvider
  crypto?: KokuinCryptoProvider
  ciphersuiteName?: string
  extensions?: Array<GroupContextExtension>
  capabilities?: Capabilities
  commitPolicy?: IncomingMessageCallback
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
  publicPackage: KeyPackage
  privatePackage: PrivateKeyPackage
  ownerDID: string
}

export type GroupExtension = { type: number; data: Uint8Array }
export type ProposalSender = { kind: 'member'; leafIndex: number } | { kind: 'nonMember' }
export type PendingProposal =
  | { kind: 'remove'; removed: number; sender: ProposalSender }
  | { kind: 'groupContextExtensions'; extensions: Array<GroupExtension>; sender: ProposalSender }
  | { kind: 'psk' | 'reinit' | 'externalInit'; sender: ProposalSender }
  | { kind: 'other'; proposalType: number; sender: ProposalSender }
