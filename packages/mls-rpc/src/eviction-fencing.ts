import type { UnmanagedControlHandleAccess } from './access.js'
import { SubmissionFenceError } from './persistence-errors.js'
import { admissionAccess } from './registry/admission-configuration.js'

const fenced = new WeakSet<object>()

/** Declare the host's write-boundary contract, after composing the exported eviction helpers. */
export function bindEvictionFencing<
  TAccess extends Pick<UnmanagedControlHandleAccess, 'replace' | 'mutate'>,
>(access: TAccess): TAccess {
  fenced.add(access.replace)
  fenced.add(access.mutate)
  return access
}

/** An old access must fail before it can persist, rather than only after replacement returns. */
export function requireEvictionFencing(
  access: UnmanagedControlHandleAccess,
  operation: 'replace' | 'mutate',
): void {
  if (admissionAccess(access).mode === 'portable-obligated' && !fenced.has(access[operation]))
    throw new SubmissionFenceError('Custom access must bind its eviction fencing implementation')
}
