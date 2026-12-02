/**
 * Conformance suites for the two consumer ports of `@kumiai/rpc`: `GroupCrypto` and `GroupMLS`.
 *
 * ```ts
 * import { testGroupCryptoConformance, testGroupMLSConformance } from '@kumiai/rpc-conformance'
 * ```
 *
 * Both ports are supplied by the host, and both had exactly one implementation apiece for most of
 * their life — a test double. Six defects in one session had one root cause: **a double answered
 * where its real port refuses.** The worst two made the app lane fail to deliver a single message
 * over real MLS while 288 tests stayed green. Every clause in here is one of those, or something
 * found by running the two implementations against each other.
 *
 * The suites take a HARNESS rather than an implementation: a `GroupCrypto` alone cannot be asked
 * what happens at another epoch, because moving between epochs is `GroupMLS`'s job and, on a real
 * handle, a whole MLS commit. So each suite asks for a group it can rotate.
 *
 * @module rpc-conformance
 */

export {
  type AnchorStoreConformanceParams,
  type ConformanceAnchorSlot,
  type ConformanceAnchorStore,
  testAnchorStoreConformance,
} from './anchor-store.js'
export {
  type AppOutboxConformanceParams,
  type ConformanceAppOutbox,
  type ConformanceAppOutboxEntry,
  type ConformanceCommitCursor,
  testAppOutboxConformance,
} from './app-outbox.js'
export type { ConformanceCommitJournalMarkAcceptedParams } from './commit-journal.js'
export {
  type ConformanceCommitJournal,
  type ConformanceJournalEntry,
  testCommitJournalConformance,
} from './commit-journal.js'
export type {
  ConformanceGroupCryptoExportSecretParams,
  ConformanceGroupCryptoUnwrapParams,
  ConformanceGroupCryptoWrapParams,
  GroupCryptoConformanceParamsCreateGroupParams,
} from './group-crypto.js'
export {
  type ConformanceCryptoGroup,
  type ConformanceCryptoMember,
  type ConformanceGroupCrypto,
  type ConformanceUnwrapResult,
  type GroupCryptoConformanceParams,
  testGroupCryptoConformance,
} from './group-crypto.js'
export type {
  ConformanceGroupMLSApplyRecoveryParams,
  ConformanceGroupMLSConfirmationKeyParams,
  ConformanceGroupMLSCreateRecoveryRequestParams,
  ConformanceGroupMLSOpenRecoveryVerdictParams,
  ConformanceGroupMLSOpenSealedLedgerParams,
  ConformanceGroupMLSProcessCommitParams,
  ConformanceGroupMLSSealRecoveryVerdictParams,
  ConformanceMLSGroupSealVerdictPayloadParams,
  GroupMLSConformanceParamsCreateGroupParams,
} from './group-mls.js'
export {
  type ConformanceCommit,
  type ConformanceCommitContext,
  type ConformanceCommitHeader,
  type ConformanceGroupMLS,
  type ConformanceMLSGroup,
  type ConformanceMLSMember,
  type GroupMLSConformanceParams,
  testGroupMLSConformance,
} from './group-mls.js'
export {
  type ConformanceGroupState,
  type ConformanceGroupStateStore,
  type ConformanceGroupStateVersion,
  type ConformanceStoredGroupState,
  type GroupStateStoreConformanceParams,
  testGroupStateStoreConformance,
} from './group-state-store.js'
export { createMemoryAppOutbox, type MemoryAppOutbox } from './memory-app-outbox.js'
export {
  createMemoryGroupStateStore,
  type MemoryGroupStateStore,
} from './memory-group-state-store.js'
export type { PendingCryptoUnwrapParams } from './pending-group-crypto.js'
export {
  type ConformanceAppFrameRef,
  type ConformancePendingAppFrame,
  type PendingCrypto,
  type PendingCryptoConformanceParams,
  type PendingCryptoFixture,
  testPendingGroupCryptoConformance,
} from './pending-group-crypto.js'
