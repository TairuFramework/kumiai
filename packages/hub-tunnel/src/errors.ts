import { CodedError } from '@sozai/error'

import { TunnelErrors } from './error-registry.js'

export class FrameDecodeError extends Error {
  override name = 'FrameDecodeError'
}

export class EnvelopeDecodeError extends Error {
  override name = 'EnvelopeDecodeError'
}

export class DecryptError extends Error {
  override name = 'DecryptError'
}

export class DuplicateFrameError extends CodedError {
  override name = 'DuplicateFrameError'
  constructor(message = '', options?: ErrorOptions) {
    super(TunnelErrors.params('FRAME_DUPLICATE', { ...options, message }))
  }
}

export class ExpiredFrameError extends CodedError {
  override name = 'ExpiredFrameError'
  constructor(message = '', options?: ErrorOptions) {
    super(TunnelErrors.params('FRAME_EXPIRED', { ...options, message }))
  }
}

export class RetiredFrameError extends CodedError {
  override name = 'RetiredFrameError'
  constructor(message = '', options?: ErrorOptions) {
    super(TunnelErrors.params('FRAME_RETIRED', { ...options, message }))
  }
}

export class EncryptError extends Error {
  override name = 'EncryptError'
}

export class BackpressureError extends Error {
  override name = 'BackpressureError'
}

export class HubReconnectingError extends Error {
  override name = 'HubReconnectingError'
}

export class SessionNotEstablishedError extends Error {
  override name = 'SessionNotEstablishedError'
}
