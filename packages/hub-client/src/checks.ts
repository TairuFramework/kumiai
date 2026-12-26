import type { ChannelCall, RequestCall } from '@enkaku/client'
import type { DataOf } from '@enkaku/protocol'
import { type HubProtocol, hubProtocol } from '@kumiai/hub-protocol'
import { createLazyValidator } from '@sozai/schema'
import { transform } from '@sozai/stream'

import { HubProtocolError } from './errors.js'

export type ReceiveMessage = DataOf<HubProtocol['hub/v1/receive']['receive']>

const resultValidators = new Map(
  Object.entries(hubProtocol).map(([procedure, definition]) => [
    procedure,
    createLazyValidator(definition.result, { allErrors: true }),
  ]),
)
const validateReceive = createLazyValidator(hubProtocol['hub/v1/receive'].receive, {
  allErrors: true,
})

export function checkHubCall<Result>(call: RequestCall<Result>): RequestCall<Result> {
  const validate = resultValidators.get(call.procedure)
  return Object.assign(
    call.then((result) => {
      if (validate == null) throw new Error(`Unknown hub procedure: ${call.procedure}`)
      const validation = validate(result)
      if (validation.issues != null) {
        const label =
          call.procedure === 'hub/v1/topic/fetch'
            ? 'topic fetch'
            : call.procedure === 'hub/v1/keypackage/fetch'
              ? 'key package fetch'
              : call.procedure
        throw new HubProtocolError({
          procedure: call.procedure,
          message: `Invalid ${label} response`,
          issues: validation.issues,
        })
      }
      return result
    }),
    {
      id: call.id,
      abort: call.abort,
      signal: call.signal,
      type: call.type,
      procedure: call.procedure,
    },
  )
}

export function checkReceiveMessage(frame: ReceiveMessage): ReceiveMessage {
  const validation = validateReceive(frame)
  if (validation.issues != null) {
    throw new HubProtocolError({
      procedure: 'hub/v1/receive',
      message: 'Invalid receive frame',
      issues: validation.issues,
    })
  }
  return frame
}

export function checkHubReceive<Send, Result>(
  channel: ChannelCall<ReceiveMessage, Send, Result>,
): ChannelCall<ReceiveMessage, Send, Result> {
  const readable = channel.readable.pipeThrough(
    transform<ReceiveMessage, ReceiveMessage>((frame, controller) => {
      controller.enqueue(checkReceiveMessage(frame))
    }),
  )
  return Object.assign(checkHubCall(channel), {
    readable,
    writable: channel.writable,
    send: channel.send,
    close: channel.close,
    dispose: channel.dispose,
  })
}
