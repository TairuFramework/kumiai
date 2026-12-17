export type RegistrationStore = {
  get(): Promise<Uint8Array | null>
  put(signedGenesis: Uint8Array): Promise<void>
  clear(): Promise<void>
}
