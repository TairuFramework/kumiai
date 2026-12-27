import type { ProvedPosition } from './adoption-types.js'

export type Anchor = {
  secret: Uint8Array<ArrayBufferLike>
  epoch: number
}

export type AnchorSlot = {
  anchor: Anchor
  proved: ProvedPosition | null
  pending?: {
    epochBefore: number
    epochAfter: number
    rosterBefore: Array<string>
    admissionsBefore?: Array<string>
    recovery?: true
    forced: boolean
    advance: string
    cursor?: { from: string | null; to: string }
  }
}

export type AnchorStore = {
  load(): Promise<AnchorSlot | null>
  save(slot: AnchorSlot): Promise<void>
}
