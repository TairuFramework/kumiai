import { createHistoryProbe } from '../../src/testing.js'

export const { buildLog, historyBytes, logMeasurements } = await createHistoryProbe({
  report: printTable,
})

function printTable(rows: Array<Record<string, unknown>>) {
  if (process.env.KUMIAI_PROBE_REPORT !== '1') return
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))]
  process.stdout.write(`| ${keys.join(' | ')} |\n| ${keys.map(() => '---').join(' | ')} |\n`)
  for (const row of rows)
    process.stdout.write(`| ${keys.map((key) => String(row[key] ?? '')).join(' | ')} |\n`)
}
