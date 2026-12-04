import { isAddress, type Address, zeroAddress } from 'viem'
import { argsOn, TRON_CHAIN_ID, type ReleaseConfig } from './config'

export const PROTOCOL_PINS = 'protocol-pins.json'

export interface ChainProtocolPins {
  portal?: { nativeErc20: Address }
  hyperlane?: { mailbox: Address }
  cctp?: {
    messageTransmitter: Address
    tokenMessenger: Address
    tokenMinter: Address
    usdc: Address
  }
  ccip?: { router: Address }
  layerzero?: { endpoint: Address; delegate: Address }
}

export type ProtocolPins = {
  schema: 1
  chains: Record<string, ChainProtocolPins>
}

type PinGroup = keyof ChainProtocolPins

const INSTANCE_PINS: Record<
  string,
  {
    group: PinGroup
    inputs?: readonly (readonly [
      string,
      (pins: ChainProtocolPins) => Address | undefined,
    ])[]
  }
> = {
  Portal: {
    group: 'portal',
    inputs: [['nativeErc20', (p) => p.portal?.nativeErc20]],
  },
  HyperProver: {
    group: 'hyperlane',
    inputs: [['mailbox', (p) => p.hyperlane?.mailbox]],
  },
  HyperProverTron: { group: 'hyperlane' },
  CCTPProver: {
    group: 'cctp',
    inputs: [['transmitter', (p) => p.cctp?.messageTransmitter]],
  },
  CCIPProver: { group: 'ccip', inputs: [['router', (p) => p.ccip?.router]] },
  LayerZeroProver: {
    group: 'layerzero',
    inputs: [
      ['endpoint', (p) => p.layerzero?.endpoint],
      ['delegate', (p) => p.layerzero?.delegate],
    ],
  },
}

export function pinGroup(instance: string): PinGroup | undefined {
  return INSTANCE_PINS[instance]?.group
}

/** Constructor inputs the release owns, never operator-supplied values. */
export function pinnedInputs(
  pins: ProtocolPins,
  chain: string,
  instance: string,
): Record<string, Address> {
  const inputs = INSTANCE_PINS[instance]?.inputs
  if (!inputs) return {}

  const row = pins.chains[chain] ?? {}

  return Object.fromEntries(
    inputs.map(([key, get]) => {
      const value = get(row)
      if (!value) {
        throw new Error(
          `${PROTOCOL_PINS}: chain ${chain} ${instance} has no ${key} pin`,
        )
      }

      return [key, value]
    }),
  )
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

function pinAddress(value: unknown, label: string, allowZero = false): Address {
  if (
    typeof value !== 'string' ||
    !isAddress(value) ||
    (!allowZero && value === zeroAddress)
  ) {
    throw new Error(
      `${label}: expected a valid ${allowZero ? '' : 'nonzero '}address`,
    )
  }

  return value.toLowerCase() as Address
}

export function fixedTronMailbox(
  topology: Topology,
  config: ReleaseConfig,
  deployer: Address,
): Address | undefined {
  const instance = topology[TRON_CHAIN_ID]?.instances.find(
    (name) => pinGroup(name) === 'hyperlane',
  )
  if (!instance) return undefined

  const { mailbox } = argsOn(config.production[instance], TRON_CHAIN_ID)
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
  deployer?: Address,
): ProtocolPins {
  return parsePins(raw, topology, tronMailbox, deployer)
}

function parsePins(
  raw: unknown,
  topology: Topology,
  tronMailbox?: Address,
  deployer?: Address,
): ProtocolPins {
  const input = exactRecord(raw, ['schema', 'chains'], PROTOCOL_PINS)

  if (input.schema !== 1) throw new Error(`${PROTOCOL_PINS}: expected schema 1`)

  const coverage = Object.keys(topology)
    .sort()
    .map((chain) => {
      const { instances } = topology[chain]
      const fixed = chain === TRON_CHAIN_ID ? tronMailbox : undefined
      const groups = new Set(
        instances.flatMap((name) => {
          const group = pinGroup(name)

          return group ? [group] : []
        }),
      )
      const keys = [...groups].filter(
        (group) => group !== 'hyperlane' || !fixed,
      )

      return { chain, keys, fixed, groups }
    })
  const source = exactRecord(
    input.chains,
    coverage.filter(({ keys }) => keys.length > 0).map(({ chain }) => chain),
    `${PROTOCOL_PINS}: chains`,
  )
  const chains: ProtocolPins['chains'] = {}

  for (const { chain, keys, fixed, groups } of coverage) {
    if (groups.size === 0) continue

    const label = `${PROTOCOL_PINS}: chains.${chain}`
    const entry = keys.length ? exactRecord(source[chain], keys, label) : {}
    const pins: ChainProtocolPins = {}

    if (groups.has('portal')) {
      const where = `${label}.portal`
      pins.portal = {
        nativeErc20: pinAddress(
          exactRecord(entry.portal, ['nativeErc20'], where).nativeErc20,
          `${where}.nativeErc20`,
          true,
        ),
      }
    }

    if (groups.has('hyperlane')) {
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

    if (groups.has('cctp')) {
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

    if (groups.has('ccip')) {
      const where = `${label}.ccip`
      pins.ccip = {
        router: pinAddress(
          exactRecord(entry.ccip, ['router'], where).router,
          `${where}.router`,
        ),
      }
    }

    if (groups.has('layerzero')) {
      const where = `${label}.layerzero`
      const keys = deployer ? ['endpoint'] : ['endpoint', 'delegate']
      const values = exactRecord(entry.layerzero, keys, where)
      pins.layerzero = {
        endpoint: pinAddress(values.endpoint, `${where}.endpoint`),
        delegate: pinAddress(deployer ?? values.delegate, `${where}.delegate`),
      }
    }
    chains[chain] = pins
  }

  return { schema: 1, chains }
}
