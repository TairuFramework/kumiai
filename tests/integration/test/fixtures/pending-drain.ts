import type { GroupPersistence, GroupTransaction } from '@kumiai/mls-rpc'
import { entryCapability } from '@kumiai/mls-rpc/testing'
import type { GroupKey, PendingAppFrames } from '@kumiai/rpc'

/** Reuse the production transaction and lifetime rows in recovery-only fixtures. */
export function storedPendingDrain<TTx extends GroupTransaction>(
  persistence: GroupPersistence<TTx>,
  key: GroupKey,
  boundEntry?: Pick<NonNullable<ReturnType<typeof entryCapability<TTx>>>, 'read' | 'run'>,
): Pick<PendingAppFrames, 'abandon' | 'exemptions' | 'listAppDrainNotices' | 'ackAppDrainNotice'> {
  const entry = boundEntry ?? entryCapability(persistence)
  if (entry === null) throw new Error('Missing pending drain entry capability')
  return {
    abandon: (input) =>
      entry.run(
        { groupID: key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: input }),
        async (stores, value) => {
          await stores.incarnation(key.incarnation).pending.abandon(value)
        },
      ),
    async exemptions(source) {
      if (source.groupID !== key.groupID || source.incarnation !== key.incarnation)
        throw new Error('Exemption source key mismatch')
      return await entry.read(key.groupID, (reads) => reads.appDrainExemptions(key.incarnation))
    },
    listAppDrainNotices: () => persistence.listAppDrainNotices(key.groupID),
    ackAppDrainNotice: (id) => persistence.ackAppDrainNotice(key.groupID, id),
  }
}
