import type { Address } from 'viem'
import { pinnedInputs, type ProtocolPins } from './protocol-pins'

export type PinCommitments = Record<
  string,
  Record<string, Record<string, Address>>
>

type Targets = Record<string, Record<string, Address>>

const ADDRESS = /^0x[0-9a-f]{40}$/
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function samePins(
  before: Record<string, Address>,
  current: Record<string, Address>,
): boolean {
  const entries = Object.entries(current)

  return (
    Object.keys(before).length === entries.length &&
    entries.every(([name, value]) => before[name] === value)
  )
}

export function readPinCommitments(value: unknown): PinCommitments {
  if (!isRecord(value)) throw new Error('Invalid release pin commitments')

  for (const [chain, rows] of Object.entries(value)) {
    if (!/^[1-9]\d*$/.test(chain) || !isRecord(rows)) {
      throw new Error(`Invalid release pin commitments for chain ${chain}`)
    }

    for (const [address, inputs] of Object.entries(rows)) {
      if (
        !ADDRESS.test(address) ||
        !isRecord(inputs) ||
        Object.keys(inputs).length === 0 ||
        Object.values(inputs).some(
          (input) => typeof input !== 'string' || !ADDRESS.test(input),
        )
      ) {
        throw new Error(`Invalid release pin commitment: ${chain} ${address}`)
      }
    }
  }

  return value as PinCommitments
}

/** Keeps retired bindings: bringing back a chain cannot change an occupied address's inputs. */
export function pinCommitments(
  previous: PinCommitments | undefined,
  targets: Targets,
  pins: ProtocolPins,
): PinCommitments {
  const history = previous === undefined ? {} : readPinCommitments(previous)
  const ledger = { ...history }

  for (const [chain, instances] of Object.entries(targets)) {
    const known = history[chain] ?? {}
    const added = Object.fromEntries(
      Object.entries(instances).flatMap(([name, address]) => {
        const inputs = pinnedInputs(pins, chain, name)
        if (Object.keys(inputs).length === 0) return []

        const key = address.toLowerCase()
        const last = known[key]
        if (last && !samePins(last, inputs)) {
          throw new Error(
            `${name} on chain ${chain}: release pins changed at ${address}; raise its salt to move the address`,
          )
        }

        return last ? [] : [[key, inputs]]
      }),
    )

    if (Object.keys(added).length > 0) ledger[chain] = { ...known, ...added }
  }

  return ledger
}

export function verifyPinCommitments(
  published: unknown,
  targets: Targets,
  pins: ProtocolPins,
): void {
  const ledger = readPinCommitments(published)
  const complete = pinCommitments(ledger, targets, pins)
  if (
    Object.keys(complete).some((chain) => ledger[chain] !== complete[chain])
  ) {
    throw new Error('Release pin commitments do not cover the current targets')
  }
}
