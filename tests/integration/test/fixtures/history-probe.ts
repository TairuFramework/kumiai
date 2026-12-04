import {
  createInception,
  createRotate,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import { createFullIdentity, createIdentity } from '@kokuin/token'
import {
  commitInvite,
  commitLedgerEntries,
  type GroupHandle,
  type KeyPackageBundle,
  verifyLedgerEntry,
} from '@kumiai/mls'
import { deriveEntryKey, sealEntries } from '@kumiai/mls-rpc'
import { sha256 } from '@noble/hashes/sha2.js'

import { snapshotForChain } from './controller-chain.js'

export const seed = new Uint8Array(32).fill(31)
export const inception = await createInception({ seed: seed, profile: 0 })
export const controllerID = didFromInception(inception.event)
export const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
export const historyBytes = (log: Array<SignedEvent>) =>
  log.reduce((n, event) => n + jsonBytes(event).length, 0)

export async function peer(byte: number) {
  return createIdentity({
    didMethod: 'peer:4',
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(byte) }],
  })
}

export async function buildLog(count: number, target: string, mixed = false) {
  const log: Array<SignedEvent> = [inception]
  // Carry the generated snapshot to avoid folding every prefix in this large measurement fixture.
  let snapshot = await snapshotForChain(controllerID, log)
  for (let i = 1; i < count; i++) {
    const prior = log.at(-1)
    if (prior == null) throw new Error('Missing prior')
    if (mixed && i % 4 === 0) {
      const subject = createFullIdentity({ privateKey: sha256(jsonBytes([target, i])) }).id
      snapshot = { ...snapshot, deny: [...snapshot.deny, subject] }
    }
    log.push(
      await createRotate({ seed, profile: 0, did: controllerID, prior: prior.event, snapshot }),
    )
  }
  return log
}

/** Commit adding `bundle` with `tokens` as the full ledger, and the handle after it. */
export async function buildCommit({
  group,
  bundle,
  tokens,
}: {
  group: GroupHandle
  bundle: KeyPackageBundle
  tokens: Array<string>
}) {
  const proofs: Array<string> = []
  for (const token of tokens) {
    const verified = await verifyLedgerEntry({ token })
    const value = verified?.entry.value
    if (
      verified?.entry.type === 'kumiai.device' &&
      value != null &&
      typeof value === 'object' &&
      'op' in value &&
      value.op === 'revoke'
    )
      proofs.push(token)
  }
  if (proofs.length > 0) group = (await commitLedgerEntries({ group, tokens: proofs })).newGroup
  const result = await commitInvite({
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite: {
      groupID: group.groupID,
      recipientDID: bundle.ownerDID,
      inviterID: group.credential.id,
      ledgerEntries: tokens,
    },
  })
  return { commit: result.commitMessage, welcome: result.welcomeMessage, derived: result.newGroup }
}

/** Build a real ledger attachment without exposing its exporter key. */
export async function sealHistoryEntries({
  group,
  entries,
}: {
  group: GroupHandle
  entries: Uint8Array
}): Promise<Uint8Array> {
  const key = await deriveEntryKey({ handle: group })
  try {
    return sealEntries({ key, entries })
  } finally {
    key.fill(0)
  }
}
