import { isAddress, type Address, zeroAddress } from 'viem'
import { argsOn, TRON_CHAIN_ID, type ReleaseConfig } from './config'

export const PROTOCOL_PINS = 'protocol-pins.json'

export type ProtocolPins = {
  schema: 1
  chains: Record<
    string,
    {
      hyperlane?: { mailbox: Address }
      cctp?: {
        messageTransmitter: Address
        tokenMessenger: Address
        tokenMinter: Address
        usdc: Address
      }
    }
  >
}

type Topology = Record<string, { instances: string[] }>

function exactRecord(
  value: unknown,
  keys: string[],
  label: string,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}: expected an object`)
  }
  const actual = Object.keys(value)
  const missing = keys.filter((key) => !actual.includes(key))
  const unexpected = actual.filter((key) => !keys.includes(key))

  if (missing.length || unexpected.length) {
    throw new Error(
      `${label}: ${[
        missing.length && `missing ${missing.join(', ')}`,
        unexpected.length && `unexpected ${unexpected.join(', ')}`,
      ]
        .filter(Boolean)
        .join('; ')}`,
    )
  }

  return value as Record<string, unknown>
}

function pinAddress(value: unknown, label: string): Address {
  if (typeof value !== 'string' || !isAddress(value) || value === zeroAddress) {
    throw new Error(`${label}: expected a valid nonzero address`)
  }

  return value.toLowerCase() as Address
}

export function fixedTronMailbox(
  topology: Topology,
  config: ReleaseConfig,
  deployer: Address,
): Address | undefined {
  if (!topology[TRON_CHAIN_ID]?.instances.includes('HyperProverTron')) return

  const { mailbox } = argsOn(config.production.HyperProverTron, TRON_CHAIN_ID)
  return pinAddress(
    mailbox === '$deployer' ? deployer : mailbox,
    `${PROTOCOL_PINS}: ${TRON_CHAIN_ID}.hyperlane.mailbox from HyperProverTron args`,
  )
}

export function parseProtocolPins(
  raw: unknown,
  topology: Topology,
): ProtocolPins {
  return parsePins(raw, topology)
}

export function resolveProtocolPins(
  raw: unknown,
  topology: Topology,
  tronMailbox: Address | undefined,
): ProtocolPins {
  return parsePins(raw, topology, tronMailbox)
}

function parsePins(
  raw: unknown,
  topology: Topology,
  tronMailbox?: Address,
): ProtocolPins {
  const input = exactRecord(raw, ['schema', 'chains'], PROTOCOL_PINS)

  if (input.schema !== 1) throw new Error(`${PROTOCOL_PINS}: expected schema 1`)

  const coverage = Object.keys(topology)
    .sort()
    .map((chain) => {
      const { instances } = topology[chain]
      const fixed = chain === TRON_CHAIN_ID ? tronMailbox : undefined
      const hyperlane =
        instances.includes('HyperProver') ||
        instances.includes('HyperProverTron')
      const cctp = instances.includes('CCTPProver')
      const keys = [
        ...(hyperlane && !fixed ? ['hyperlane'] : []),
        ...(cctp ? ['cctp'] : []),
      ]
      return { chain, keys, fixed, hyperlane, cctp }
    })
  const source = exactRecord(
    input.chains,
    coverage.filter(({ keys }) => keys.length > 0).map(({ chain }) => chain),
    `${PROTOCOL_PINS}: chains`,
  )
  const chains: ProtocolPins['chains'] = {}

  for (const { chain, keys, fixed, hyperlane, cctp } of coverage) {
    if (!hyperlane && !cctp) continue

    const label = `${PROTOCOL_PINS}: chains.${chain}`
    const entry = keys.length ? exactRecord(source[chain], keys, label) : {}
    const pins: ProtocolPins['chains'][string] = {}

    if (hyperlane) {
      const hyperlaneLabel = `${label}.hyperlane`
      pins.hyperlane = {
        mailbox:
          fixed ??
          pinAddress(
            exactRecord(entry.hyperlane, ['mailbox'], hyperlaneLabel).mailbox,
            `${hyperlaneLabel}.mailbox`,
          ),
      }
    }

    if (cctp) {
      const cctpLabel = `${label}.cctp`
      const fields = [
        'messageTransmitter',
        'tokenMessenger',
        'tokenMinter',
        'usdc',
      ]
      const values = exactRecord(entry.cctp, fields, cctpLabel)
      pins.cctp = {
        messageTransmitter: pinAddress(
          values.messageTransmitter,
          `${cctpLabel}.messageTransmitter`,
        ),
        tokenMessenger: pinAddress(
          values.tokenMessenger,
          `${cctpLabel}.tokenMessenger`,
        ),
        tokenMinter: pinAddress(values.tokenMinter, `${cctpLabel}.tokenMinter`),
        usdc: pinAddress(values.usdc, `${cctpLabel}.usdc`),
      }
    }
    chains[chain] = pins
  }

  return { schema: 1, chains }
}
