import type { LogHub } from '@kumiai/hub-tunnel'

export type RecordingHub = {
  hub: LogHub
  calls: () => Array<string>
  start: () => void
}

export function createRecordingHub(inner: LogHub): RecordingHub {
  let recording = false
  const calls: Array<string> = []
  const record = (call: string): void => {
    if (recording) calls.push(call)
  }
  return {
    hub: {
      ...(inner.info == null ? {} : { info: inner.info.bind(inner) }),
      publish: (params) => {
        record(`publish:${params.topicID}`)
        return inner.publish(params)
      },
      subscribe: ({ subscriberDID, topicID, ...options }) => {
        record(`subscribe:${topicID}`)
        return inner.subscribe({ subscriberDID, topicID, ...options })
      },
      unsubscribe: ({ subscriberDID, topicID }) => {
        record(`unsubscribe:${topicID}`)
        return inner.unsubscribe?.({ subscriberDID, topicID })
      },
      receive: ({ subscriberDID, ...options }) => {
        record('receive')
        return inner.receive({ subscriberDID, ...options })
      },
      fetchTopic: (params) => {
        record(`fetchTopic:${params.topicID}`)
        return inner.fetchTopic(params)
      },
    },
    calls: () => [...calls],
    start: () => {
      recording = true
    },
  }
}
