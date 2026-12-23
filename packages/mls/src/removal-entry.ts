export const REMOVAL_ENTRY_TYPE = 'kumiai.removal'

export type RemovalValue = 'removed'

export function isRemovalValue(value: unknown): value is RemovalValue {
  return value === 'removed'
}
