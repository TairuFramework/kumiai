import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { getRetryDelay } from '@sozai/async'
import { expect, test } from 'vitest'

// Evaluate only the production arithmetic, leaving retry drivers and timers untouched.
function expressions(source: string): Array<string> {
  const found: Array<string> = []
  for (const match of source.matchAll(/(?:Math\.min|getRetryDelay)\(/g)) {
    const start = match.index
    let end = start + match[0].length
    let depth = 1
    while (depth > 0) {
      if (source[end] === '(') depth++
      if (source[end] === ')') depth--
      end++
    }
    const expression = source.slice(start, end)
    if (expression.startsWith('getRetryDelay') || /\* 2|\*\*/.test(expression)) {
      found.push(expression)
    }
  }
  return found
}

const sites = [
  {
    file: 'device-cleanup.ts',
    site: 0,
    binding: 'attempts',
    initial: 500,
    cap: 60000,
    counted: true,
    formula: 'Math.min(1000 * 2 ** (attempts - 1), 60_000)',
    expected: [500, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'auto-rotation.ts',
    site: 0,
    binding: 'backoff',
    initial: 250,
    cap: 15000,
    counted: false,
    formula: 'Math.min(backoff * 2, 15_000)',
    expected: [250, 500, 1000, 2000, 4000, 8000, 15000, 15000],
  },
  {
    file: 'checkpoint.ts',
    site: 0,
    binding: 'retryDelay',
    initial: 30000,
    cap: 600000,
    counted: false,
    formula: 'Math.min(retryDelay * 2, 600000)',
    expected: [30000, 60000, 120000, 240000, 480000, 600000, 600000],
  },
  {
    file: 'registry-peer.ts',
    site: 0,
    binding: 'retry',
    initial: 250,
    cap: 15000,
    counted: false,
    formula: 'Math.min(retry * 2, 15_000)',
    expected: [250, 500, 1000, 2000, 4000, 8000, 15000, 15000],
  },
  {
    file: 'registry-peer.ts',
    site: 1,
    binding: 'readabilityBackoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(readabilityBackoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'registry-peer.ts',
    site: 2,
    binding: 'backoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(backoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'control-build.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'control-build.ts',
    site: 1,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'control-build.ts',
    site: 2,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'memory-transaction.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'memory-group-persistence.ts',
    site: 0,
    binding: 'milliseconds',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(milliseconds * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'memory-group-persistence.ts',
    site: 1,
    binding: 'milliseconds',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(milliseconds * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'registry/registry.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'registry/source-control-commands.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'registry/live-send.ts',
    site: 0,
    binding: 'backoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(backoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'registry/live-send.ts',
    site: 1,
    binding: 'backoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(backoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'registry/live-send.ts',
    site: 2,
    binding: 'backoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(backoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'registry/source-cleanup.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'owner-queue.ts',
    site: 0,
    binding: 'milliseconds',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(milliseconds * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'record-delivery-adapter.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 1000,
    counted: false,
    expression: 'Math.min(1000, delay * 2)',
    formula: 'Math.min(delay * 2, 1000)',
    expected: [100, 200, 400, 800, 1000, 1000],
  },
  {
    file: 'record-delivery-adapter.ts',
    site: 1,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    expression: `getRetryDelay(
      { maxAttempts: 1, backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false }, },
      2,
    )`,
    formula: 'Math.min(delay * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
]

test.each(sites)('$file arithmetic site $site (cap $cap)', (site) => {
  const source = readFileSync(new URL(`../src/${site.file}`, import.meta.url), 'utf8')
  const expression = expressions(source)[site.site]
  if (expression === undefined) throw new Error('Missing backoff expression')
  if (site.expression !== undefined)
    expect(expression.replace(/\s/g, '')).toBe(site.expression.replace(/\s/g, ''))
  let value = site.initial
  for (const [attempt, expected] of site.expected.entries()) {
    const context: Record<string, unknown> = {
      getRetryDelay,
      APP_CONTINUATION_BACKOFF_MAX_MS: 1000,
      mls: site.cap === 15000 ? { capturedRecovery: {} } : {},
    }
    const input = site.counted ? attempt : value
    const [object, property] = site.binding.split('.')
    if (object === undefined) throw new Error('Missing backoff binding')
    context[object] = property === undefined ? input : { [property]: input }
    const actual = site.counted || attempt > 0 ? runInNewContext(expression, context) : value
    const original = site.counted || attempt > 0 ? runInNewContext(site.formula, context) : value
    expect(original, `original attempt ${attempt}`).toBe(expected)
    expect(actual, `production attempt ${attempt}`).toBe(expected)
    value = actual
  }
})

test.each([...new Set(sites.map((site) => site.file))])(
  '%s pins every retry expression',
  (file) => {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    expect(expressions(source)).toHaveLength(sites.filter((site) => site.file === file).length)
  },
)
