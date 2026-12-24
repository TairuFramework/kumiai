import { concatBytes } from '@sozai/bytes'
import { fromUTF, toUTF } from '@sozai/codec'

import { DeviceErrors } from './error-registry.js'
import { WAITING_FRAME_BYTES, WAITING_FRAMES } from './tunnel-limits.js'

const MESSAGE = 0
const EMPTY = 1
const END = 2
const CLEAN = 0
const FAILED = 1

export type TunnelFrame =
  | { kind: 'message'; value: unknown; size: number }
  | { kind: 'empty' }
  | { kind: 'end'; clean: boolean }

export function encodeTunnelMessage(value: unknown): Uint8Array {
  let text: string | undefined
  let failure: ErrorOptions = {}
  try {
    text = JSON.stringify(value)
  } catch (cause) {
    failure = { cause }
  }
  if (text === undefined)
    throw DeviceErrors.create('TUNNEL_VALUE_INVALID', {
      ...failure,
      message: 'A tunnel message must be a JSON value',
    })
  return concatBytes([Uint8Array.of(MESSAGE), fromUTF(text)])
}

export function encodeEmptyFrame(): Uint8Array {
  return Uint8Array.of(EMPTY)
}

export function encodeEndFrame(clean: boolean): Uint8Array {
  return Uint8Array.of(END, clean ? CLEAN : FAILED)
}

export function decodeTunnelContent(bytes: Uint8Array): TunnelFrame | null {
  const [kind, end] = bytes
  if (kind === MESSAGE) {
    try {
      const value: unknown = JSON.parse(toUTF(bytes.subarray(1)))
      return { kind: 'message', value, size: bytes.length - 1 }
    } catch {
      return null
    }
  }
  if (kind === EMPTY && bytes.length === 1) return { kind: 'empty' }
  if (kind === END && bytes.length === 2 && (end === CLEAN || end === FAILED))
    return { kind: 'end', clean: end === CLEAN }
  return null
}

export type AddFrameParams = { number: number; plaintext: Uint8Array }
export type TunnelFrameWindow = {
  add(frame: AddFrameParams): 'old' | 'added' | 'full'
  take(): Uint8Array | undefined
  expected(): number
  waiting(): number
}

export function createTunnelFrameWindow(): TunnelFrameWindow {
  const frames = new Map<number, Uint8Array>()
  let expected = 0
  let bytes = 0
  return {
    expected: () => expected,
    waiting: () => frames.size,
    add: ({ number, plaintext }) => {
      if (number < expected || frames.has(number)) return 'old'
      if (
        number > expected &&
        (frames.size >= WAITING_FRAMES || bytes + plaintext.length > WAITING_FRAME_BYTES)
      )
        return 'full'
      frames.set(number, plaintext)
      bytes += plaintext.length
      return 'added'
    },
    take: () => {
      const plaintext = frames.get(expected)
      if (plaintext == null) return undefined
      frames.delete(expected)
      bytes -= plaintext.length
      expected++
      return plaintext
    },
  }
}
