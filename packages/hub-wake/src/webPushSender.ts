import type { WakeSender, WakeSendParams, WakeVerdict } from '@kumiai/hub-protocol'
import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { toB64U } from '@sozai/codec'
import { createRuntime, type Runtime } from '@sozai/runtime'

export type VapidParams = {
  subject: string
  privateKey: Uint8Array
  publicKey: Uint8Array
}

export type WebPushSenderParams = {
  vapid: VapidParams
  ttl?: number
  runtime?: Runtime
  jwtLifetime?: number
  allowEndpoint?: (url: URL) => boolean
}

function isHTTPSEndpoint(url: URL): boolean {
  return url.protocol === 'https:'
}

type VapidTokenParams = {
  vapid: VapidParams
  audience: string
  lifetime: number
}

function vapidToken({ vapid, audience, lifetime }: VapidTokenParams): string {
  const header = toB64U(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = toB64U(
    new TextEncoder().encode(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + lifetime,
        sub: vapid.subject,
      }),
    ),
  )
  const signingInput = `${header}.${claims}`
  const digest = sha256(new TextEncoder().encode(signingInput))
  const signature = p256.sign(digest, vapid.privateKey, { prehash: false })
  return `${signingInput}.${toB64U(signature)}`
}

export function createWebPushSender(params: WebPushSenderParams): WakeSender {
  const { fetch: fetchImpl } = params.runtime ?? createRuntime()
  const ttl = params.ttl ?? 86_400
  const jwtLifetime = params.jwtLifetime ?? 43_200
  const allowEndpoint = params.allowEndpoint ?? isHTTPSEndpoint

  return {
    async send({ registration, body }: WakeSendParams): Promise<WakeVerdict> {
      let response: Response
      try {
        const url = new URL(registration.endpoint)
        if (!allowEndpoint(url)) return 'retry'
        response = await fetchImpl(registration.endpoint, {
          method: 'POST',
          headers: {
            authorization: `vapid t=${vapidToken({ vapid: params.vapid, audience: url.origin, lifetime: jwtLifetime })}, k=${toB64U(params.vapid.publicKey)}`,
            'content-encoding': 'aes128gcm',
            'content-type': 'application/octet-stream',
            ttl: String(ttl),
          },
          body: body as BodyInit,
        })
      } catch {
        return 'retry'
      }
      if (response.status === 404 || response.status === 410) return 'gone'
      if (response.status >= 200 && response.status < 300) return 'delivered'
      return 'retry'
    },
  }
}
