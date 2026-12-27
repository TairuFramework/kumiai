import type { Fetch } from '@sozai/runtime'

import { HubClientErrors } from './error-registry.js'

export type HubInfo = {
  did: string
  protocols: Record<string, string>
}

function isHubInfo(value: unknown): value is HubInfo {
  if (value == null || typeof value !== 'object') return false
  const candidate = value as Record<string, unknown>
  return (
    typeof candidate.did === 'string' &&
    candidate.did.length > 0 &&
    candidate.protocols !== null &&
    typeof candidate.protocols === 'object' &&
    !Array.isArray(candidate.protocols) &&
    Object.values(candidate.protocols).every((path) => typeof path === 'string')
  )
}

export type FetchHubInfoParams = {
  hubURL: string
  fetch: Fetch
  timeoutMs?: number
  signal?: AbortSignal
}

const DEFAULT_INFO_TIMEOUT_MS = 5000

function isTemporary(status: number): boolean {
  return (status >= 500 && status < 600) || status === 408 || status === 429
}

function parseJSON(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) }
  } catch {
    return undefined
  }
}

function parseHubInfo(text: string, infoURL: string): HubInfo {
  const parsed = parseJSON(text)
  if (parsed === undefined) {
    throw HubClientErrors.create('HUB_INFO_INVALID', {
      message: `hub /info at ${infoURL} returned invalid JSON`,
    })
  }
  if (!isHubInfo(parsed.value)) {
    throw HubClientErrors.create('HUB_INFO_INVALID', {
      message: `hub /info at ${infoURL} returned an unexpected shape`,
    })
  }
  return parsed.value
}

export async function fetchHubInfo(params: FetchHubInfoParams): Promise<HubInfo> {
  const infoURL = new URL('/info', params.hubURL).toString()
  const timeout = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_INFO_TIMEOUT_MS)
  const signal = params.signal == null ? timeout : AbortSignal.any([timeout, params.signal])
  const reach = async <TValue>(work: () => Promise<TValue>): Promise<TValue> => {
    try {
      return await work()
    } catch (cause) {
      if (signal.aborted) throw cause
      throw HubClientErrors.create('HUB_UNREACHABLE', {
        message: `Hub cannot be reached at ${infoURL}`,
        cause,
      })
    }
  }
  const response = await reach(() => params.fetch(infoURL, { signal }))
  if (
    new URL(infoURL).protocol === 'https:' &&
    response.url !== '' &&
    new URL(response.url).protocol !== 'https:'
  ) {
    throw HubClientErrors.create('HUB_INFO_INVALID', {
      message: 'hub /info redirected away from HTTPS',
    })
  }
  if (!response.ok) {
    const reason = isTemporary(response.status) ? 'HUB_INFO_UNAVAILABLE' : 'HUB_INFO_INVALID'
    throw HubClientErrors.create(reason, {
      message: `hub /info at ${infoURL} responded with status ${response.status}`,
    })
  }
  return parseHubInfo(await reach(() => response.text()), infoURL)
}
