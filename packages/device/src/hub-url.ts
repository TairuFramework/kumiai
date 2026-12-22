export function canonicalHubURL(input: string): string {
  const url = new URL(input)
  if (url.username !== '' || url.password !== '') throw new Error('Hub URL refuses credentials')
  url.hash = ''
  const local =
    url.hostname === 'localhost' ||
    url.hostname === '[::1]' ||
    /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    throw new Error('Hub URL requires HTTPS')
  return url.toString()
}
