import type { HubClient } from '../src/index.js'

export async function readFetchedTransition(client: HubClient): Promise<void> {
  const result = await client.fetchTopic({ topicID: 'commit-topic' })
  for (const message of result.messages) {
    const rotation: string | undefined = message.transition?.rotation
    const handover: string | undefined = message.transition?.handover
    const delegation: string | undefined = message.transition?.delegation
    void [rotation, handover, delegation]
  }
}

export async function readReceivedTransition(client: HubClient): Promise<void> {
  const channel = client.receive()
  const reader = channel.readable.getReader()
  try {
    const message = await reader.read()
    if (!message.done) {
      const rotation: string | undefined = message.value.transition?.rotation
      const handover: string | undefined = message.value.transition?.handover
      const delegation: string | undefined = message.value.transition?.delegation
      void [rotation, handover, delegation]
    }
  } finally {
    reader.releaseLock()
  }
}
