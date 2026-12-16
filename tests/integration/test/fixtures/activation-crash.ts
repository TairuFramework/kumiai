import type { OwnIdentity } from '@kokuin/token'
import { commitLedgerEntries, signLedgerEntry } from '@kumiai/mls'
import type { HandleAccess } from '@kumiai/mls-rpc'
import { guardedReplace, withRotationSigner } from '@kumiai/mls-rpc'
import type { GroupPeer } from '@kumiai/rpc'
import { afterEach, vi } from 'vitest'

import type { Protocols } from '../app-lane-e2e.js'
import { encodeJournal } from '../app-lane-e2e.js'

type CommitBoundary =
  | 'obligation.put'
  | 'journal.put'
  | 'publish'
  | 'markAccepted'
  | 'adopt'
  | 'prove'
  | 'slot.save'
  | 'journal.clear'
  | 'app.open'
  | 'cursor.save'
  | 'pending.complete'
  | 'slot.pending'
  | 'slot.capture'
  | 'slot.keep'

type FaultTiming = 'before' | 'landed'

export class CommitBoundaryFault extends Error {
  override name = 'CommitBoundaryFault'
}

export class CommitFault {
  #active = false
  #hits = 0
  #boundary: CommitBoundary
  #timing: FaultTiming
  constructor(params: { boundary: CommitBoundary; timing: FaultTiming }) {
    this.#boundary = params.boundary
    this.#timing = params.timing
  }
  arm(): void {
    this.#active = true
  }
  disarm(): void {
    this.#active = false
  }
  get hits(): number {
    return this.#hits
  }
  get active(): boolean {
    return this.#active
  }
  async invoke<TResult>(
    boundary: CommitBoundary,
    operation: () => Promise<TResult>,
  ): Promise<TResult> {
    if (!this.#active || boundary !== this.#boundary) return operation()
    this.#hits++
    if (this.#timing === 'landed') await operation()
    throw new CommitBoundaryFault(`${boundary} ${this.#timing}`)
  }
}

export const cleanup: Array<() => Promise<unknown>> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
})

type CommitMember = {
  identity: OwnIdentity
  access: HandleAccess
  peer: Pick<GroupPeer<Protocols>, 'commit'>
}

export async function advance(member: CommitMember): Promise<void> {
  const token = await signLedgerEntry({
    identity: member.identity,
    entry: {
      type: 'activation.crash',
      groupID: await member.access.read((handle) => handle.groupID),
      subject: member.identity.id,
      value: crypto.randomUUID(),
    },
  })
  await member.peer.commit({
    build: () =>
      member.access.read(async (parent) => {
        const result = await commitLedgerEntries({ group: parent, tokens: [token], yield: false })
        return withRotationSigner({
          parent,
          child: result.newGroup,
          pending: {
            commit: result.commitMessage,
            bodies: [token],
            tokens: result.carriedTokens,
            kind: 'ledger',
            journal: encodeJournal(result.newGroup),
            onAccepted: () => guardedReplace({ access: member.access, next: result.newGroup }),
          },
        })
      }),
  })
}
