import type { HubProtocol } from '@kumiai/hub-protocol'

export function createCall<Result>(procedure: string, reply: Promise<Result>) {
  const controller = new AbortController()
  return Object.assign(reply, {
    id: 'request-1',
    type: procedure === ('hub/v1/receive' satisfies keyof HubProtocol) ? 'channel' : 'request',
    procedure,
    signal: controller.signal,
    abort: (reason?: string) => controller.abort(reason),
  })
}
