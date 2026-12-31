import type { TransportType } from '@enkaku/transport'
import type { LogHub } from '@kumiai/hub-tunnel'
import type { TunnelPeer, TunnelSession } from '@kumiai/mls'
import { defer } from '@sozai/async'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import { TunnelClosedError } from './errors.js'
import {
  createTunnelFrameWindow,
  decodeTunnelContent,
  encodeEmptyFrame,
  encodeEndFrame,
  encodeTunnelMessage,
} from './tunnel-frames.js'
import {
  CLEAN_END_TIMEOUT_MS,
  CLOCK_CHECK_MS,
  CONFIRM_REPEAT_MS,
  CONFIRM_REPLY_MS,
  CONFIRM_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  ERROR_END_TIMEOUT_MS,
  GAP_TIMEOUT_MS,
  SESSION_LIFETIME_MS,
} from './tunnel-limits.js'
import { createTunnelSender } from './tunnel-sender.js'
import { createTunnelStreams } from './tunnel-transport.js'

export type TunnelSessionClose =
  { kind: 'clean' } | { kind: 'error'; error: unknown; notify: boolean }
export type TunnelSessionEnd = 'local' | 'remote' | 'error'
export type DeviceTunnelSession = {
  peer: TunnelPeer
  transport: TransportType<unknown, unknown>
  receive(frame: Uint8Array): void
  confirm(): Promise<void>
  close(end: TunnelSessionClose): void
  ended: Promise<TunnelSessionEnd>
  read: Promise<void>
  closed: Promise<void>
}
export type CreateTunnelSessionParams = {
  role: 'opener' | 'acceptor'
  keys: TunnelSession
  hub: LogHub
  localDID: string
  runtime: Runtime
  idleTimeoutMs?: number
  logger?: Logger
  isConnected(): boolean
  release(): Promise<void>
  onConfirmed?(): void
}

type Timer = ReturnType<typeof setTimeout>
type TimerName = 'repeat' | 'peer' | 'gap' | 'clock' | 'end'

export function createTunnelSession(params: CreateTunnelSessionParams): DeviceTunnelSession {
  const { keys, hub, localDID, runtime, logger } = params
  const idleMs = params.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const window = createTunnelFrameWindow()
  const ended = defer<TunnelSessionEnd>()
  const closed = defer<void>()
  const timers = new Map<TimerName, Timer>()
  const createdAt = { now: runtime.now(), monotonic: runtime.monotonicNow() }
  let end: TunnelSessionEnd | undefined
  let endError: unknown
  let finished = false
  let confirming: Promise<void> | undefined
  let firstFrame: Uint8Array | undefined
  let firstFrameAt = 0
  let isOpen = false
  let activeAt = createdAt.monotonic
  let sentAt = createdAt.monotonic
  let unansweredAt: number | undefined
  let owesFrame = false
  let unreadable = 0

  type SetTimerParams = { name: TimerName; delay: number; fn: () => void }
  const setTimer = ({ name, delay, fn }: SetTimerParams) => {
    clearTimeout(timers.get(name))
    timers.set(
      name,
      setTimeout(
        () => {
          timers.delete(name)
          fn()
        },
        Math.max(0, Math.ceil(delay)),
      ),
    )
  }
  const clearTimer = (name: TimerName) => {
    clearTimeout(timers.get(name))
    timers.delete(name)
  }
  const clearTimers = () => {
    for (const name of [...timers.keys()]) clearTimer(name)
  }

  const sender = createTunnelSender({
    seal: (plaintext) => keys.seal(plaintext).frame,
    publish: (frame) =>
      hub.publish({ senderDID: localDID, topicID: keys.sendTopicID, payload: frame }),
    sending: (message) => {
      sentAt = runtime.monotonicNow()
      owesFrame = false
      if (message) {
        activeAt = sentAt
        unansweredAt ??= sentAt
      }
      watch()
    },
    failed: (error) => fail(error, false),
  })
  const streams = createTunnelStreams({
    write: async (value) => {
      if (end != null && end !== 'local') throw endError
      let plaintext: Uint8Array
      try {
        plaintext = encodeTunnelMessage(value)
      } catch (error) {
        fail(error, true)
        throw error
      }
      await sender.send({ plaintext, message: true })
      activeAt = runtime.monotonicNow()
      watch()
    },
    close: () => {
      closeCleanly()
      return closed.promise
    },
  })
  const stopStatus = hub.events?.on('status', (status) => {
    if (status.type === 'connected') sender.retryNow()
  })
  const stopDisposing = streams.transport.events.on('disposing', () => {
    closeCleanly()
    return closed.promise
  })

  const finish = () => {
    if (finished) return
    finished = true
    clearTimers()
    sender.stop()
    stopStatus?.()
    stopDisposing()
    keys.dispose()
    void params.release()
    closed.resolve()
  }
  const settle = (kind: TunnelSessionEnd) => {
    end = kind
    clearTimers()
    ended.resolve(kind)
  }
  const fail = (error: unknown, notify: boolean) => {
    if (finished || (end != null && end !== 'local')) return
    endError = error
    settle('error')
    sender.clear(error)
    streams.fail(error)
    if (!notify || !params.isConnected()) {
      finish()
      return
    }
    setTimer({ name: 'end', delay: ERROR_END_TIMEOUT_MS, fn: finish })
    void sender.send({ plaintext: encodeEndFrame(false) }).then(finish, finish)
    sender.start()
    sender.retryNow()
  }
  const closeCleanly = () => {
    if (end != null) return
    settle('local')
    streams.endReading()
    if (confirming == null) void confirm().catch(() => {})
    setTimer({
      name: 'end',
      delay: CLEAN_END_TIMEOUT_MS,
      fn: () => {
        logger?.warn('A tunnel ended before its last messages were sent')
        fail(new TunnelClosedError('hub'), true)
      },
    })
    void (async () => {
      await streams.stopWriting()
      if (end !== 'local') return
      await sender.send({ plaintext: encodeEndFrame(true) })
      if (end !== 'local') return
      streams.failWriting(new TunnelClosedError('ended'))
      finish()
    })().catch(() => {})
  }
  const endFromPeer = () => {
    const error = new TunnelClosedError('ended')
    endError = error
    settle('remote')
    sender.clear(error)
    streams.endReading()
    streams.failWriting(error)
    finish()
  }

  const watch = () => {
    if (end != null) return
    const now = runtime.monotonicNow()
    const age = Math.max(now - createdAt.monotonic, runtime.now() - createdAt.now)
    if (age >= SESSION_LIFETIME_MS) {
      fail(new TunnelClosedError('expired'), true)
      return
    }
    const idleAt = Math.min(activeAt, unansweredAt ?? activeAt) + idleMs
    if (isOpen && now >= idleAt) {
      fail(new TunnelClosedError('idle'), true)
      return
    }
    const owedAt = sentAt + idleMs / 3
    const owes = owesFrame && sender.isIdle()
    if (owes && now >= owedAt) {
      void sender.send({ plaintext: encodeEmptyFrame() }).catch(() => {})
      return
    }
    const next = [
      now + CLOCK_CHECK_MS,
      now + SESSION_LIFETIME_MS - age,
      ...(isOpen ? [idleAt] : []),
      ...(owes ? [owedAt] : []),
    ]
    setTimer({ name: 'clock', delay: Math.min(...next) - now, fn: watch })
  }
  const open = () => {
    if (isOpen) return
    isOpen = true
    activeAt = runtime.monotonicNow()
    if (unansweredAt != null) unansweredAt = activeAt
    watch()
  }
  const repeatFirstFrame = () => {
    if (firstFrame == null) return
    firstFrameAt = runtime.monotonicNow()
    sender.repeat(firstFrame)
  }
  const keepConfirming = () => {
    setTimer({
      name: 'repeat',
      delay: CONFIRM_REPEAT_MS,
      fn: () => {
        if (sender.isIdle()) repeatFirstFrame()
        keepConfirming()
      },
    })
  }
  const confirm = (): Promise<void> => {
    confirming ??= (async () => {
      if (end != null && end !== 'local') throw endError
      if (params.role === 'acceptor') open()
      const sent = sender.send({ plaintext: encodeEmptyFrame(), first: true })
      sender.start()
      firstFrame = await sent
      firstFrameAt = runtime.monotonicNow()
      if (params.role === 'opener' && end == null && window.expected() === 0) {
        keepConfirming()
        setTimer({
          name: 'peer',
          delay: CONFIRM_TIMEOUT_MS,
          fn: () => fail(new TunnelClosedError('peer'), true),
        })
      }
    })()
    return confirming
  }

  const handleFirstFrame = () => {
    clearTimer('repeat')
    clearTimer('peer')
    if (params.role === 'opener') open()
    params.onConfirmed?.()
  }
  const handle = (plaintext: Uint8Array, isFirst: boolean) => {
    const content = decodeTunnelContent(plaintext)
    if (content == null || (isFirst && content.kind === 'message')) {
      fail(new TunnelClosedError('invalid'), true)
      return
    }
    if (content.kind === 'end') {
      if (content.clean) endFromPeer()
      else fail(new TunnelClosedError('peer'), false)
      return
    }
    if (isFirst) handleFirstFrame()
    if (content.kind === 'empty') return
    owesFrame = true
    activeAt = runtime.monotonicNow()
    if (!streams.push(content.value, content.size)) fail(new TunnelClosedError('overflow'), true)
  }
  const receive = (frame: Uint8Array) => {
    if (end != null) return
    const opened = keys.open(frame)
    if (opened == null) {
      if (++unreadable === 1) logger?.warn('A tunnel dropped a frame that does not open')
      return
    }
    const expected = window.expected()
    const added = window.add(opened)
    if (added === 'old') {
      const repliedAgo = runtime.monotonicNow() - firstFrameAt
      if (
        opened.number === 0 &&
        params.role === 'acceptor' &&
        firstFrame != null &&
        repliedAgo >= CONFIRM_REPLY_MS
      )
        repeatFirstFrame()
      return
    }
    unansweredAt = undefined
    if (added === 'full') {
      fail(new TunnelClosedError('missing'), true)
      return
    }
    while (end == null) {
      const isFirst = window.expected() === 0
      const plaintext = window.take()
      if (plaintext == null) break
      handle(plaintext, isFirst)
    }
    if (end != null) return
    if (window.waiting() === 0) clearTimer('gap')
    else if (window.expected() > expected || !timers.has('gap'))
      setTimer({
        name: 'gap',
        delay: GAP_TIMEOUT_MS,
        fn: () => fail(new TunnelClosedError('missing'), true),
      })
    watch()
  }

  watch()
  return {
    peer: keys.peer,
    transport: streams.transport,
    read: streams.read,
    ended: ended.promise,
    closed: closed.promise,
    receive,
    confirm,
    close: (request) => {
      if (request.kind === 'clean') closeCleanly()
      else fail(request.error, request.notify)
    },
  }
}
