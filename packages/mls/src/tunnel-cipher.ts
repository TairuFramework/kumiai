import { chacha20poly1305 } from '@noble/ciphers/chacha.js'

import {
  decodeTunnelFrame,
  encodeTunnelFrame,
  frameAssociatedData,
  frameNonce,
  type TunnelDirection,
} from './tunnel-encoding.js'
import { TunnelSecretScope } from './tunnel-keys.js'

export const TUNNEL_FRAME_LIMIT: number = 2 ** 32

export type SealedTunnelFrame = {
  number: number
  frame: Uint8Array
}

export type OpenedTunnelFrame = {
  number: number
  plaintext: Uint8Array
}

export type TunnelCipherParams = {
  sendKey: Uint8Array
  receiveKey: Uint8Array
  sendDirection: TunnelDirection
  limit?: number
}

export class TunnelCipher {
  #scope = new TunnelSecretScope()
  #sendKey: Uint8Array
  #receiveKey: Uint8Array
  #sendDirection: TunnelDirection
  #receiveDirection: TunnelDirection
  #limit: number
  #next = 0

  constructor(params: TunnelCipherParams) {
    this.#sendKey = this.#scope.own(params.sendKey)
    this.#receiveKey = this.#scope.own(params.receiveKey)
    this.#sendDirection = params.sendDirection
    this.#receiveDirection = params.sendDirection === 0 ? 1 : 0
    this.#limit = params.limit ?? TUNNEL_FRAME_LIMIT
  }

  seal(plaintext: Uint8Array): SealedTunnelFrame {
    this.#scope.assertLive()
    if (this.#next >= this.#limit) throw new Error('Tunnel session has no frame numbers left')
    const number = this.#next++
    const cipher = chacha20poly1305(
      this.#sendKey,
      frameNonce(number),
      frameAssociatedData(this.#sendDirection, number),
    )
    return { number, frame: encodeTunnelFrame({ number, ciphertext: cipher.encrypt(plaintext) }) }
  }

  open(frame: Uint8Array): OpenedTunnelFrame | null {
    this.#scope.assertLive()
    const parts = decodeTunnelFrame(frame)
    if (parts == null || parts.number >= this.#limit) return null
    const cipher = chacha20poly1305(
      this.#receiveKey,
      frameNonce(parts.number),
      frameAssociatedData(this.#receiveDirection, parts.number),
    )
    try {
      return { number: parts.number, plaintext: cipher.decrypt(parts.ciphertext) }
    } catch {
      return null
    }
  }

  dispose(): void {
    this.#scope.dispose()
  }
}
