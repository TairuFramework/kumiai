import type { WakeSender, WakeSendParams, WakeVerdict } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'
import { createRuntime, type Runtime } from '@sozai/runtime'

export type ExpoSenderParams = {
  accessToken?: string
  runtime?: Runtime
  placeholderTitle?: string
}

type ExpoTicket = { status?: string; details?: { error?: string } }

const EXPO_ENDPOINT = 'https://exp.host/--/api/v2/push/send'

export function createExpoSender(params: ExpoSenderParams = {}): WakeSender {
  const { fetch: fetchImpl } = params.runtime ?? createRuntime()
  const title = params.placeholderTitle ?? 'New activity'

  return {
    async send({ registration, body }: WakeSendParams): Promise<WakeVerdict> {
      try {
        const response = await fetchImpl(EXPO_ENDPOINT, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            ...(params.accessToken != null
              ? { authorization: `Bearer ${params.accessToken}` }
              : {}),
          },
          body: JSON.stringify({
            to: registration.endpoint,
            title,
            mutableContent: true,
            contentAvailable: true,
            data: { w: toB64U(body) },
          }),
        })
        if (!response.ok) return 'retry'
        const payload = (await response.json()) as { data?: Array<ExpoTicket> } | null
        const ticket = payload?.data?.[0]
        if (ticket?.status === 'ok') return 'delivered'
        if (ticket?.details?.error === 'DeviceNotRegistered') return 'gone'
        return 'retry'
      } catch {
        return 'retry'
      }
    },
  }
}
