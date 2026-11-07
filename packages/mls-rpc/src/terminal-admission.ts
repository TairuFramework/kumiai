import { PeerRemovedError, type SendAdmission } from '@kumiai/rpc'

/** Fast failure assertion; owned commands and primitive revocation enforce source exclusion. */
export function assertNotTerminal(access: { admission(): SendAdmission }): void {
  const admission = access.admission()
  if (!admission.admissible && admission.reason === 'terminal') throw new PeerRemovedError()
}
