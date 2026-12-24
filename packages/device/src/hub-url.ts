import { isLoopbackHost, parseIPv4, parseIPv6 } from '@sozai/http-util'

import { DeviceErrors } from './error-registry.js'
import { HubAddressMissingError } from './errors.js'

export type HubAddressesParams = {
  allowPrivateHTTP?: boolean
  resolveHubURL?: (storedURL: string) => string | Array<string> | Promise<string | Array<string>>
}

export type HubAddresses = {
  hasResolver?: boolean
  canonical(url: string): string
  dialAll(storedURL: string): Promise<Array<string>>
  dial(storedURL: string): Promise<string>
}

function ipv4Address(hostname: string): number | undefined {
  const bytes =
    parseIPv4(hostname) ??
    (/^\[::ffff:[\da-f]+:[\da-f]+\]$/.test(hostname) ? parseIPv6(hostname)?.subarray(12) : null)
  return bytes == null
    ? undefined
    : new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
}

export function isLoopbackHubURL(url: URL): boolean {
  const address = ipv4Address(url.hostname)
  return isLoopbackHost(url.hostname) || (address != null && Math.floor(address / 16777216) === 127)
}

function isPrivateHost(hostname: string): boolean {
  const address = ipv4Address(hostname)
  if (address != null) {
    return (
      Math.floor(address / 16777216) === 10 ||
      address >>> 20 === 0xac1 ||
      address >>> 16 === 0xc0a8 ||
      address >>> 16 === 0xa9fe
    )
  }
  if (hostname.startsWith('[')) {
    const first = Number.parseInt(hostname.slice(1, hostname.indexOf(':')), 16)
    return (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf)
  }
  return hostname.length > '.local'.length && hostname.endsWith('.local')
}

export function assertHubDialAddress(address: string): string {
  const hostname = new URL(address).hostname.replace(/\.+$/, '')
  if (hostname === 'invalid' || hostname.endsWith('.invalid'))
    throw new HubAddressMissingError(address)
  return address
}

export function createHubAddresses(params: HubAddressesParams = {}): HubAddresses {
  const canonical = (input: string): string => {
    const url = new URL(input)
    if (url.username !== '' || url.password !== '')
      throw DeviceErrors.create('HUB_URL_INVALID', { message: 'Hub URL refuses credentials' })
    url.hash = ''
    const allowHTTP =
      isLoopbackHubURL(url) || (params.allowPrivateHTTP === true && isPrivateHost(url.hostname))
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowHTTP))
      throw DeviceErrors.create('HUB_URL_INVALID', { message: 'Hub URL requires HTTPS' })
    return url.toString()
  }
  const dialAll = async (storedURL: string): Promise<Array<string>> => {
    const stored = canonical(storedURL)
    const mapped = params.resolveHubURL == null ? stored : await params.resolveHubURL(stored)
    const values = [
      ...new Set((typeof mapped === 'string' ? [mapped] : mapped).map(canonical)),
    ].filter((address) => {
      try {
        assertHubDialAddress(address)
        return true
      } catch {
        return false
      }
    })
    if (values.length === 0) throw new HubAddressMissingError(stored)
    return values
  }
  return {
    hasResolver: params.resolveHubURL != null,
    canonical,
    dialAll,
    dial: async (storedURL) => {
      const first = (await dialAll(storedURL))[0]
      if (first == null) throw new HubAddressMissingError(storedURL)
      return first
    },
  }
}

export function canonicalHubURL(input: string): string {
  return createHubAddresses().canonical(input)
}
