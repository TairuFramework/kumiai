import type { Fetch } from '@sozai/runtime'

/**
 * What a hub advertises at `GET /info`: the DID its tokens must name, and where its protocols are
 * mounted. A device serves the same shape for its peer surface.
 */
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
    typeof candidate.protocols === 'object'
  )
}

export type FetchHubInfoParams = {
  hubURL: string
  fetch: Fetch
  timeoutMs?: number
  /** Caller's own signal, e.g. a connection being disposed mid-discovery. */
  signal?: AbortSignal
}

const DEFAULT_INFO_TIMEOUT_MS = 5000

/**
 * Read a hub's `/info`, resolved against the origin so a relay mount path works too. Throws on an
 * unreachable hub, a non-2xx reply, or an unexpected body.
 */
export async function fetchHubInfo(params: FetchHubInfoParams): Promise<HubInfo> {
  const infoURL = new URL('/info', params.hubURL).toString()
  const timeout = AbortSignal.timeout(params.timeoutMs ?? DEFAULT_INFO_TIMEOUT_MS)
  const response = await params.fetch(infoURL, {
    signal: params.signal == null ? timeout : AbortSignal.any([timeout, params.signal]),
  })
  if (!response.ok) {
    throw new Error(`hub /info at ${infoURL} responded with status ${response.status}`)
  }
  const body: unknown = await response.json()
  if (!isHubInfo(body)) {
    throw new Error(`hub /info at ${infoURL} returned an unexpected shape`)
  }
  return body
}
