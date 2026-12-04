export type WakeRegistration = {
  did: string
  kind: string
  endpoint: string
  publicKey: string
  authSecret: string
  expiresAt?: number
}

export type WakeRegistry = {
  put(registration: WakeRegistration): Promise<void>
  get(did: string): Promise<WakeRegistration | null>
  delete(did: string): Promise<void>
}

export type WakeVerdict = 'delivered' | 'gone' | 'retry'

export type WakeSendParams = {
  registration: WakeRegistration
  body: Uint8Array
}

export type WakeSender = {
  send(params: WakeSendParams): Promise<WakeVerdict>
}
