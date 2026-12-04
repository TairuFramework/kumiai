declare const logPositionBrand: unique symbol
declare const deliveryPositionBrand: unique symbol

export type LogPosition = string & { readonly [logPositionBrand]: true }

export type DeliveryPosition = string & { readonly [deliveryPositionBrand]: true }

export function asLogPosition(sequenceID: string): LogPosition {
  return sequenceID as LogPosition
}

export function assertForwardPage(
  after: LogPosition | null,
  messages: ReadonlyArray<{ sequenceID: string }>,
): void {
  let previous = after
  for (const message of messages) {
    const position = asLogPosition(message.sequenceID)
    if (previous != null && position <= previous) {
      throw new Error('hub returned non-increasing log positions')
    }
    previous = position
  }
}

export function asDeliveryPosition(sequenceID: string): DeliveryPosition {
  return sequenceID as DeliveryPosition
}
