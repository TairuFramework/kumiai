import { nobleCrypto } from '@kokuin/crypto'
import type * as SozaiAsync from '@sozai/async'
import { expect, onTestFinished, test, vi } from 'vitest'

const timers = vi.fn((callback: () => void) => {
  setTimeout(callback, 0)
})

for (const policy of [{ yield: false }, {}, { yield: true }]) {
  test(`applyCommit yield=${policy.yield} preserves acceptance and resolver errors`, async () => {
    vi.resetModules()
    vi.doMock('@sozai/async', async () => {
      const original = await vi.importActual<typeof SozaiAsync>('@sozai/async')
      return {
        ...original,
        maybeYield: original.createYielder({ budgetMs: 0, schedule: timers }).maybeYield,
      }
    })
    onTestFinished(() => {
      vi.doUnmock('@sozai/async')
      vi.resetModules()
    })
    const {
      commitLedgerEntries,
      ledgerEntryDigest,
      MissingLedgerEntriesError,
      restoreGroup,
      signLedgerEntry,
    } = await import('@kumiai/mls')
    const { applyCommit } = await import('../src/apply-commit.js')
    const { createRealGroup } = await import('./fixtures/real-group.js')
    const f = await createRealGroup(1, 'yield-policy')
    const self = f.members[0]
    if (self == null) throw new Error('Missing recipient')
    const token = await signLedgerEntry({
      identity: f.committer.identity,
      entry: {
        type: 'app.note',
        groupID: self.handle.groupID,
        subject: self.identity.id,
        value: 'hello',
      },
    })
    f.bodies.set(ledgerEntryDigest(token), token)
    const built = await commitLedgerEntries({ group: f.committer.handle, tokens: [token] })
    const params = {
      commit: built.commitMessage,
      entrySlot: self.slot,
      ownDID: self.identity.id,
      senderDID: f.committer.identity.id,
      ...policy,
    }
    const handle = await restoreGroup({
      state: structuredClone(self.handle.state),
      credential: self.handle.credential,
      ledgerEntries: self.handle.ledgerTokens,
      options: { crypto: { ...nobleCrypto }, resolveLedgerEntries: self.slot.resolve },
    })
    const before = structuredClone(handle.state)
    timers.mockClear()
    await expect(
      applyCommit({
        ...params,
        handle: handle,
        resolveLedgerEntries: async () => ['invalid'],
      }),
    ).rejects.toBeInstanceOf(MissingLedgerEntriesError)
    expect(handle.state).toEqual(before)
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
    timers.mockClear()
    const result = await applyCommit({
      ...params,
      handle: handle,
      resolveLedgerEntries: f.resolveLedgerEntries,
    })
    expect(result).toMatchObject({
      applied: true,
      advanced: true,
      epochAfter: Number(built.epoch),
      surfacedEntries: [{ entry: { value: 'hello' } }],
    })
    expect(timers.mock.calls.length > 0).toBe(policy.yield !== false)
  })
}
