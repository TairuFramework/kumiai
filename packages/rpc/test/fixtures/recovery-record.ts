import type { RecoveryRecord } from '../../src/recovery-journal.js'
import { decodeOwedIntent, openRecoveryRecord } from '../../src/recovery-record.js'

export function readRecoveryRecord(record: RecoveryRecord | null | undefined) {
  return record == null ? null : openRecoveryRecord(record)
}

export function readOwedIntent(bytes: Uint8Array | null | undefined) {
  return bytes == null ? null : decodeOwedIntent(bytes)
}
