// @kumiai/hub-tunnel — peer-to-peer Enkaku transport over the hub relay
export {
  createEncryptedHubTunnelTransport,
  type EncryptedHubTunnelTransportParams,
} from './encrypted-transport.js'
export type { Encryptor } from './encryptor.js'
export {
  decodeEnvelope,
  encodeEnvelope,
  TUNNEL_ENVELOPE_VERSION,
  type TunnelEnvelope,
  tunnelEnvelopeSchema,
} from './envelope.js'
export {
  BackpressureError,
  DecryptError,
  DuplicateFrameError,
  EncryptError,
  EnvelopeDecodeError,
  ExpiredFrameError,
  FrameDecodeError,
  HubReconnectingError,
  SessionNotEstablishedError,
} from './errors.js'
export type {
  FrameDroppedReason,
  ObservabilityEvent,
  ObservabilityEventListener,
} from './events.js'
export {
  decodeFrame,
  encodeFrame,
  HUB_FRAME_VERSION,
  type HubFrame,
  type HubFrameMessageBody,
  hubFrameSchema,
} from './frame.js'
export { precedesSequenceID } from './sequence.js'
export { createSharedHub, type SharedHub, type SharedHubParams } from './shared-hub.js'
export type {
  HubBaseReceiveParams,
  HubBaseSubscribeParams,
  HubBaseUnsubscribeParams,
} from './transport.js'
export {
  createHubTunnelTransport,
  type HubBase,
  type HubFetchTopicParams,
  type HubFetchTopicResult,
  type HubPublishParams,
  type HubReceiveOptions,
  type HubReceiveSubscription,
  type HubSubscribeOptions,
  type HubTunnelSessionID,
  type HubTunnelTransportParams,
  type LogHub,
  type MailboxHub,
  type MailboxHubEvent,
  type MailboxHubEvents,
  type MailboxPublishParams,
} from './transport.js'
