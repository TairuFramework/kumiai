import {
  createInception,
  createReset,
  createRotate,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import { createFullIdentity, createIdentity } from '@kokuin/token'
import { sha256 } from '@noble/hashes/sha2.js'

import { foldChain } from '../../src/controller-log.js'
import { HISTORY_HORIZON } from '../../src/history.js'
import { snapshotForChain } from './controller-chain.js'

export function printTable(rows: Array<Record<string, unknown>>) {
  if (process.env.KUMIAI_PROBE_REPORT !== '1') return
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  process.stdout.write(`| ${keys.join(' | ')} |\n| ${keys.map(() => '---').join(' | ')} |\n`)
  for (const row of rows)
    process.stdout.write(`| ${keys.map((key) => String(row[key] ?? '')).join(' | ')} |\n`)
}

export const seed = new Uint8Array(32).fill(31)
export const inception = await createInception({ seed: seed, profile: 0 })
export const controllerID = didFromInception(inception.event)
export const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
export const historyBytes = (log: Array<SignedEvent>) =>
  log.reduce((n, event) => n + jsonBytes(event).length, 0)
export const base64Chars = (n: number) => 4 * Math.ceil(n / 3)

export async function peer(byte: number) {
  return createIdentity({
    didMethod: 'peer:4',
    keys: [{ purpose: 'sig', alg: 'EdDSA', privateKey: new Uint8Array(32).fill(byte) }],
  })
}

export type BuildLogParams = {
  count: number
  target: string
  mixed?: boolean
}

export async function buildLog({ count, target, mixed = false }: BuildLogParams) {
  const log: Array<SignedEvent> = [inception]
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

export async function logMeasurements() {
  const target = (await peer(71)).id
  const rows = []
  for (const mixed of [false, true]) {
    const log = await buildLog({ count: 256, target, mixed })
    const folded = await foldChain({ did: controllerID, chain: log })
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
      return running > HISTORY_HORIZON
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
      events: (Math.floor(HISTORY_HORIZON / prefix) + 1) * 50,
      historyBytes: (Math.floor(HISTORY_HORIZON / prefix) + 1) * prefix,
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
    [
      inception,
      (await buildLog({ count: 2, target }))[1],
      (await buildLog({ count: 5, target, mixed: true }))[4],
      reset,
    ].map((event) => ({
      event: event?.event.t,
      generation: event?.event.g,
      bytes: jsonBytes(event).length,
    })),
  )
  return rows
}
