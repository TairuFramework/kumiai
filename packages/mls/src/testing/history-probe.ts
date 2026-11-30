import {
  createInception,
  createReset,
  createRotate,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import { createFullIdentity, createIdentity } from '@kokuin/token'
import { sha256 } from '@noble/hashes/sha2.js'
import { createCommit, defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'

import { foldChain } from '../controller-log.js'
import { encodeControlEnvelope } from '../envelope.js'
import { deriveGroup, type GroupHandle } from '../group-handle.js'
import { buildLedgerHeadExtension, computeHead } from '../head.js'
import { ledgerEntryDigest } from '../ledger.js'
import type { KeyPackageBundle } from '../types.js'
import { denyEffects, revokeChain, snapshotForChain } from './controller-chain.js'

export type CreateHistoryProbeParams = {
  report?: (rows: Array<Record<string, unknown>>) => void
}

export async function createHistoryProbe({
  report: printTable = () => {},
}: CreateHistoryProbeParams = {}) {
  const seed = new Uint8Array(32).fill(31)
  const inception = await createInception({ seed: seed, profile: 0 })
  const controllerID = didFromInception(inception.event)
  const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
  const historyBytes = (log: Array<SignedEvent>) =>
    log.reduce((n, event) => n + jsonBytes(event).length, 0)
  const base64Chars = (n: number) => 4 * Math.ceil(n / 3)

  async function peer(byte: number) {
    return createIdentity({
      didMethod: 'peer:4',
      keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(byte) }],
    })
  }

  async function buildLog(count: number, target: string, mixed = false) {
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

  async function logMeasurements() {
    const target = (await peer(71)).id
    const rows = []
    for (const mixed of [false, true]) {
      const log = await buildLog(1000, target, mixed)
      const folded = await foldChain(controllerID, log)
      if (!folded.ok) throw new Error(folded.reason)
      for (const count of [10, 50, 100, 256]) {
        const bytes = historyBytes(log.slice(0, count))
        rows.push({
          kind: mixed ? 'mixed (3 rotations/revoke)' : 'rotation-only',
          events: count,
          historyBytes: bytes,
          average: bytes / count,
        })
      }
      let running = 0
      const firstOver = log.findIndex((event) => {
        running += jsonBytes(event).length
        return running > 393216
      })
      const prefix = historyBytes(log.slice(0, 50))
      rows.push({
        kind: mixed ? 'mixed maximum within horizon' : 'rotation maximum within horizon',
        events: firstOver,
        historyBytes: historyBytes(log.slice(0, firstOver)),
        average: historyBytes(log.slice(0, firstOver)) / firstOver,
      })
      rows.push({
        kind: mixed ? 'mixed 10 agents x 50' : 'rotation 10 agents x 50',
        events: 500,
        historyBytes: 10 * prefix,
        average: prefix / 50,
      })
      rows.push({
        kind: mixed
          ? 'mixed copies x 50 first over horizon'
          : 'rotation copies x 50 first over horizon',
        events: (Math.floor(393216 / prefix) + 1) * 50,
        historyBytes: (Math.floor(393216 / prefix) + 1) * prefix,
        average: prefix / 50,
      })
    }
    const reset = await createReset({ seed: seed, profile: 0, gen: 1 })
    rows.push({
      kind: '[icp, reset]',
      events: 2,
      historyBytes: historyBytes([inception, reset]),
      average: historyBytes([inception, reset]) / 2,
    })
    printTable(rows)
    printTable(
      [inception, (await buildLog(2, target))[1], (await buildLog(5, target, true))[4], reset].map(
        (event) => ({
          event: event?.event.t,
          generation: event?.event.g,
          bytes: jsonBytes(event).length,
        }),
      ),
    )
    return rows
  }

  async function buildCommit({
    group,
    bundle,
    tokens,
  }: {
    group: GroupHandle
    bundle: KeyPackageBundle
    tokens: Array<string>
  }) {
    const groupID = group.groupID
    const ids = tokens.map(ledgerEntryDigest)
    const head = buildLedgerHeadExtension(computeHead({ groupID, entryIDs: ids }))
    const result = await createCommit({
      context: group.context,
      state: group.state,
      ratchetTreeExtension: true,
      authenticatedData: encodeControlEnvelope({ v: 1, entries: ids }),
      extraProposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: {
            extensions: group.state.groupContext.extensions.map((ext) =>
              ext.extensionType === head.extensionType ? head : ext,
            ),
          },
        },
      ],
    })
    if (result.welcome == null) throw new Error('Missing Welcome')
    const commit = encode(mlsMessageEncoder, result.commit)
    const welcome = encode(mlsMessageEncoder, result.welcome)

    const derived = await deriveGroup(group, result.newState)
    await derived.bootstrapLedger({ tokens })
    return { commit, welcome, derived }
  }
  return {
    seed,
    inception,
    controllerID,
    jsonBytes,
    historyBytes,
    base64Chars,
    peer,
    buildLog,
    logMeasurements,
    snapshotForChain,
    revokeChain,
    denyEffects,
    buildCommit,
  }
}
