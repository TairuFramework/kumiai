import type { OwnIdentity } from '@kokuin/token'
import { normalizeDID } from '@kokuin/token'
import {
  checkpointKeyHash,
  checkpointSignatureInput,
  createNobleCryptoProvider,
  decodeEpochCheckpoint,
  decodeEpochRosterFact,
  encodeEpochCheckpoint,
  type GroupOptions,
  verifyCheckpointPair,
} from '@kumiai/mls'
import type { CheckpointPort } from '@kumiai/rpc'

import { copyBytes } from '../bytes.js'
import { provenCheckpointFacts } from '../checkpoint-store.js'
import { type EntryCapability, type EntryReads, entryReadsAttempt } from '../entry-capability.js'
import { GroupStateConflictError } from '../persistence-errors.js'
import type { GroupKey, GroupTransaction } from '../persistence-types.js'
import { sourceCryptoScope } from './source-crypto-commands.js'
import type { SourceCommand } from './source-executor-types.js'

export type CheckpointCommands = {
  'checkpoint.signInstalled': SourceCommand<
    Parameters<CheckpointPort['signInstalled']>,
    Awaited<ReturnType<CheckpointPort['signInstalled']>>
  >
}

export async function signInstalledCheckpoint(params: {
  entry: EntryCapability<GroupTransaction>
  key: GroupKey
  identity: OwnIdentity
  options: GroupOptions
  input: Parameters<CheckpointPort['signInstalled']>
  assertCurrent(): void
  admit(reads: EntryReads): Promise<void>
}): Promise<Awaited<ReturnType<CheckpointPort['signInstalled']>>> {
  const { key, identity } = params
  const [factID] = params.input
  const sameKey = (other: GroupKey) =>
    other.groupID === key.groupID && other.incarnation === key.incarnation
  const mutationID = crypto.randomUUID()
  return params.entry.run(
    { groupID: key.groupID, mutationID },
    async (reads) => {
      params.assertCurrent()
      const lifetime = await reads.lifetime()
      if (lifetime?.activeIncarnation !== key.incarnation)
        throw new GroupStateConflictError('Checkpoint worker is retired')
      await params.admit(reads)
      const scope = sourceCryptoScope(entryReadsAttempt(reads), params.assertCurrent)
      const records = await reads.checkpoints()
      const record = provenCheckpointFacts(records, key.groupID).find(
        (row) => row.id === factID && sameKey(row.key),
      )
      const debt = records.find(
        (row) => row.kind === 'publication' && row.factID === factID && sameKey(row.key),
      )
      if (record === undefined || debt?.kind !== 'publication')
        return { expected: lifetime, value: null }
      const fact = decodeEpochRosterFact(record.canonical)
      const member = fact.members.find(
        (member) =>
          normalizeDID(member.signerDID) === normalizeDID(identity.id) &&
          member.keyHash === checkpointKeyHash(identity.publicKey),
      )
      if (member === undefined) return { expected: lifetime, value: null }
      const body = {
        v: 1 as const,
        type: 'kumiai/checkpoint/v1' as const,
        groupID: key.groupID,
        genesisHash: fact.genesisHash,
        ciphersuite: fact.ciphersuite,
        epoch: fact.epoch,
        authHash: fact.authHash,
        parentAuthHash: fact.parentAuthHash,
        keyHash: member.keyHash,
        leafIndex: member.leafIndex,
      }
      const savedFrame = debt.frame
      if (savedFrame !== null) {
        const saved = decodeEpochCheckpoint(savedFrame).body
        const verified = await scope.call(() =>
          verifyCheckpointPair({
            crypto: params.options.crypto,
            first: savedFrame,
            second: savedFrame,
            localRosterFact: record.canonical,
          }),
        )
        if (
          verified.kind !== 'agreement' ||
          verified.keyHash !== member.keyHash ||
          saved.leafIndex !== member.leafIndex ||
          saved.parentAuthHash !== fact.parentAuthHash
        )
          throw new GroupStateConflictError('Saved checkpoint does not match installation')
        return { expected: lifetime, value: { debt, frame: savedFrame } }
      }
      const provider =
        params.options.cryptoProvider ??
        createNobleCryptoProvider({ crypto: params.options.crypto })
      const suite = await scope.call(() => provider.getCiphersuiteImpl(fact.ciphersuite))
      scope.assertLive()
      const frame = encodeEpochCheckpoint(
        body,
        await scope.call(() =>
          suite.signature.sign(identity.privateKey, checkpointSignatureInput(body)),
        ),
      )
      scope.assertLive()
      return { expected: lifetime, value: { debt, frame } }
    },
    async (stores, prepared) => {
      params.assertCurrent()
      if (prepared === null) return null
      await stores.checkpoints.put({
        ...prepared.debt,
        frame: prepared.frame,
        publishID: prepared.debt.publishID ?? crypto.randomUUID(),
      })
      params.assertCurrent()
      return copyBytes(prepared.frame)
    },
  )
}
