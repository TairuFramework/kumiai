import type { Fetch } from '@sozai/runtime'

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
    typeof candidate.protocols === 'object'
  )
}

export type FetchHubInfoParams = {
  hubURL: string
  fetch: Fetch
  timeoutMs?: number
  signal?: AbortSignal
}

const DEFAULT_INFO_TIMEOUT_MS = 5000

export async function fetchHubInfo(params: FetchHubInfoParams): Promise<HubInfo> {
  const infoURL = new URL('/info', params.hubURL).toString()
  const timeout = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_INFO_TIMEOUT_MS)
  const response = await params.fetch(infoURL, {
    signal: params.signal == null ? timeout : AbortSignal.any([timeout, params.signal]),
  })
  if (
    new URL(infoURL).protocol === 'https:' &&
    response.url !== '' &&
    new URL(response.url).protocol !== 'https:'
  ) {
    throw new Error('hub /info redirected away from HTTPS')
  }
  if (!response.ok) {
    throw new Error(`hub /info at ${infoURL} responded with status ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!isHubInfo(body)) {
    throw new Error(`hub /info at ${infoURL} returned an unexpected shape`)
  }
  return body
}
