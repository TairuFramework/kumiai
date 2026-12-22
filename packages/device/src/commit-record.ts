import type { SerializedGroupState } from '@kumiai/mls'
import type { CommitKind } from '@kumiai/rpc'
import { fromB64U, toB64U } from '@sozai/codec'

import type { DeviceControllerChains } from './device-types.js'

export type DeviceCommitRecord = {
  controllerChains?: DeviceControllerChains
  kind: CommitKind
  candidate: SerializedGroupState
  appData?: Uint8Array
  invite?: Uint8Array
  added: Array<string>
  removed: Array<string>
}

export function encodeCommitRecord(record: DeviceCommitRecord): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      ...record,
      version: 1,
      candidate: { ...record.candidate, mlsState: toB64U(record.candidate.mlsState) },
      appData: record.appData == null ? undefined : toB64U(record.appData),
      invite: record.invite == null ? undefined : toB64U(record.invite),
    }),
  )
}

function object(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function strings(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
}

function bytes(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw new Error('Invalid bytes')
  const decoded = fromB64U(value)
  if (toB64U(decoded) !== value) throw new Error('Non-canonical bytes')
  return decoded
}

function chains(value: unknown): value is DeviceControllerChains {
  return (
    Array.isArray(value) &&
    value.every(
      (chain: unknown) =>
        Array.isArray(chain) &&
        chain.every((signed: unknown) => {
          if (!object(signed) || !strings(signed.sigs) || !object(signed.event)) return false
          const event = signed.event
          return (
            event.v === 1 &&
            (event.t === 'icp' || event.t === 'rot') &&
            typeof event.g === 'number' &&
            typeof event.s === 'number' &&
            typeof event.crit === 'boolean' &&
            (event.i === undefined || typeof event.i === 'string') &&
            (event.p === undefined || typeof event.p === 'string') &&
            (signed.recoveryKey === undefined || typeof signed.recoveryKey === 'string')
          )
        }),
    )
  )
}

export function decodeCommitRecord(blob: Uint8Array): DeviceCommitRecord {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(blob))
    if (
      !object(value) ||
      value.version !== 1 ||
      (value.kind !== 'ledger' && value.kind !== 'invite' && value.kind !== 'remove') ||
      !strings(value.added) ||
      !strings(value.removed) ||
      !object(value.candidate) ||
      (value.controllerChains !== undefined && !chains(value.controllerChains))
    )
      throw new Error('Invalid record schema')
    const candidate = value.candidate
    if (
      typeof candidate.epoch !== 'number' ||
      !Number.isSafeInteger(candidate.epoch) ||
      candidate.epoch < 0 ||
      typeof candidate.credential !== 'string' ||
      typeof candidate.ledgerEntries !== 'string' ||
      typeof candidate.capabilityTokens !== 'string' ||
      typeof candidate.capabilityTokenHistory !== 'string'
    )
      throw new Error('Invalid candidate schema')
    return {
      kind: value.kind,
      ...(value.controllerChains === undefined ? {} : { controllerChains: value.controllerChains }),
      added: value.added,
      removed: value.removed,
      candidate: {
        mlsState: bytes(candidate.mlsState),
        epoch: candidate.epoch,
        credential: candidate.credential,
        ledgerEntries: candidate.ledgerEntries,
        capabilityTokens: candidate.capabilityTokens,
        capabilityTokenHistory: candidate.capabilityTokenHistory,
      },
      ...(value.appData === undefined ? {} : { appData: bytes(value.appData) }),
      ...(value.invite === undefined ? {} : { invite: bytes(value.invite) }),
    }
  } catch (cause) {
    throw new Error('Unreadable device commit record; group is blocked and record retained', {
      cause,
    })
  }
}
