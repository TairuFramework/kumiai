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
    file: 'app-lane.ts',
    site: 0,
    binding: 'continuationBackoff',
    initial: 100,
    cap: 1000,
    counted: false,
    formula: 'Math.min(continuationBackoff * 2, APP_CONTINUATION_BACKOFF_MAX_MS)',
    expected: [100, 200, 400, 800, 1000, 1000],
  },
  {
    file: 'app-lane.ts',
    site: 1,
    binding: 'retryBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(retryBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'app-lane.ts',
    site: 2,
    binding: 'retryBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(retryBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'app-lane.ts',
    site: 3,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'log-delivery.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'log-delivery.ts',
    site: 1,
    binding: 'backoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(backoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 0,
    binding: 'appPullBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(appPullBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 1,
    binding: 'appPullBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(appPullBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 2,
    binding: 'ledgerRetryBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(ledgerRetryBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 3,
    binding: 'recoveryBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula:
      'Math.min(\n      recoveryBackoff * 2,\n      mls?.capturedRecovery === undefined ? 60_000 : 15_000,\n    )',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
    capturedExpected: [1000, 2000, 4000, 8000, 15000, 15000],
  },
  {
    file: 'peer.ts',
    site: 4,
    binding: 'attempts',
    initial: 50,
    cap: 1000,
    counted: true,
    formula: 'Math.min(100 * 2 ** (attempts - 1), 1000)',
    expected: [50, 100, 200, 400, 800, 1000, 1000],
  },
  {
    file: 'peer.ts',
    site: 5,
    binding: 'appPullBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(appPullBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 6,
    binding: 'controlPrepareBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(controlPrepareBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 7,
    binding: 'appPullBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(appPullBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 8,
    binding: 'controlFetchBackoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(controlFetchBackoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 9,
    binding: 'internalRetryDelay',
    initial: 250,
    cap: 15000,
    counted: false,
    formula: 'Math.min(internalRetryDelay * 2, 15_000)',
    expected: [250, 500, 1000, 2000, 4000, 8000, 15000, 15000],
  },
  {
    file: 'peer.ts',
    site: 10,
    binding: 'welcomeBackoff',
    initial: 1000,
    cap: 15000,
    counted: false,
    formula: 'Math.min(welcomeBackoff * 2, 15_000)',
    expected: [1000, 2000, 4000, 8000, 15000, 15000],
  },
  {
    file: 'peer.ts',
    site: 11,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'peer.ts',
    site: 12,
    binding: 'controlSlotBackoff',
    initial: 1000,
    cap: 15000,
    counted: false,
    formula: 'Math.min(controlSlotBackoff * 2, 15_000)',
    expected: [1000, 2000, 4000, 8000, 15000, 15000],
  },
  {
    file: 'peer.ts',
    site: 13,
    binding: 'operationBackoff',
    initial: 1000,
    cap: 15000,
    counted: false,
    formula: 'Math.min(operationBackoff * 2, 15_000)',
    expected: [1000, 2000, 4000, 8000, 15000, 15000],
  },
  {
    file: 'peer.ts',
    site: 14,
    binding: 'backoff',
    initial: 1000,
    cap: 60000,
    counted: false,
    formula: 'Math.min(backoff * 2, 60_000)',
    expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000],
  },
  {
    file: 'peer.ts',
    site: 15,
    binding: 'evidenceBackoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(evidenceBackoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'peer.ts',
    site: 16,
    binding: 'anchorBackoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(anchorBackoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'control/store.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(delay * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'drain-coordinator.ts',
    site: 0,
    binding: 'backoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(backoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'drain-coordinator.ts',
    site: 1,
    binding: 'backoff',
    initial: 100,
    cap: 15000,
    counted: false,
    formula: 'Math.min(backoff * 2, 15_000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
  },
  {
    file: 'record-delivery-executor.ts',
    site: 0,
    binding: 'delay',
    initial: 100,
    cap: 15000,
    counted: false,
    expression: 'Math.min(retry.finishMaxMs, delay * 2)',
    formula: 'Math.min(delay * 2, 15000)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
    variants: [],
  },
  {
    file: 'record-delivery-executor.ts',
    site: 1,
    binding: 'discoveryDelay',
    initial: 100,
    cap: 15000,
    counted: false,
    expression: 'Math.min(policy.maxMs, discoveryDelay * 2)',
    formula: 'Math.min(discoveryDelay * 2, policy.maxMs)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
    variants: [
      { initial: 1000, cap: 60000, expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000] },
    ],
  },
  {
    file: 'record-delivery-executor.ts',
    site: 2,
    binding: 'dispatchDelay',
    initial: 100,
    cap: 15000,
    counted: false,
    expression: 'Math.min(policy.maxMs, dispatchDelay * 2)',
    formula: 'Math.min(dispatchDelay * 2, policy.maxMs)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
    variants: [
      { initial: 1000, cap: 60000, expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000] },
    ],
  },
  {
    file: 'record-delivery-executor.ts',
    site: 3,
    binding: 'discoveryDelay',
    initial: 100,
    cap: 15000,
    counted: false,
    expression: 'Math.min(policy.maxMs, discoveryDelay * 2)',
    formula: 'Math.min(discoveryDelay * 2, policy.maxMs)',
    expected: [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000],
    variants: [
      { initial: 1000, cap: 60000, expected: [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000] },
    ],
  },
]

test.each(sites)('$file arithmetic site $site (cap $cap)', (site) => {
  const source = readFileSync(new URL(`../src/${site.file}`, import.meta.url), 'utf8')
  const expression = expressions(source)[site.site]
  if (expression === undefined) throw new Error('Missing backoff expression')
  if (site.expression !== undefined)
    expect(expression.replace(/\s/g, '')).toBe(site.expression.replace(/\s/g, ''))
  const variants = [
    { initial: site.initial, cap: site.cap, expected: site.expected },
    ...(site.capturedExpected === undefined
      ? []
      : [{ initial: site.initial, cap: 15000, expected: site.capturedExpected }]),
    ...(site.variants ?? []),
  ]
  for (const variant of variants) {
    let value = variant.initial
    for (const [attempt, expected] of variant.expected.entries()) {
      const context: Record<string, unknown> = {
        getRetryDelay,
        policy: { maxMs: variant.cap },
        retry: { finishMaxMs: variant.cap },
        APP_CONTINUATION_BACKOFF_MAX_MS: 1000,
        mls: variant.cap === 15000 ? { capturedRecovery: {} } : {},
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
  }
})

test.each([...new Set(sites.map((site) => site.file))])(
  '%s pins every retry expression',
  (file) => {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    expect(expressions(source)).toHaveLength(sites.filter((site) => site.file === file).length)
  },
)

test.each([
  { file: 'app-lane.ts', dispatchInitialMs: 1000, dispatchMaxMs: 60_000 },
  {
    file: '../../mls-rpc/src/record-delivery-adapter.ts',
    dispatchInitialMs: 100,
    dispatchMaxMs: 15_000,
  },
])(
  'live executor configuration pins dispatch and finishing literals in $file',
  ({ file, dispatchInitialMs, dispatchMaxMs }) => {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    const configs = [
      ...source.matchAll(
        /retry:\s*\{\s*dispatchInitialMs:\s*([\d_]+),\s*dispatchMaxMs:\s*([\d_]+),\s*finishInitialMs:\s*([\d_]+),\s*finishMaxMs:\s*([\d_]+),?\s*\}/g,
      ),
    ]
    expect(configs).toHaveLength(1)
    expect(configs[0]?.slice(1).map((value) => Number(value.replaceAll('_', '')))).toEqual([
      dispatchInitialMs,
      dispatchMaxMs,
      100,
      15_000,
    ])
  },
)
