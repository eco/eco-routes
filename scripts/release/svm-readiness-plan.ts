import { PublicKey } from '@solana/web3.js'
import { pad, type Address } from 'viem'
import { contractName, entriesOf, integer, type ReleaseConfig } from './config'
import { readProgramId, type ProgramIds } from './svm'

/**
 * The Solana config account of each bridge program and the EVM/Tron contract
 * whose deployments are its peers. A chain's peer is the instance of that
 * contract deployed there, whatever the instance is called.
 */
const ACCOUNT_LAYOUTS = [
  {
    name: 'hyper_prover',
    contract: 'HyperProver',
    seed: 'config',
    width: 32,
    limit: 20,
  },
  {
    name: 'layerzero_prover',
    contract: 'LayerZeroProver',
    seed: 'Store',
    width: 44,
    limit: 32,
  },
  {
    name: 'cctp_prover',
    contract: 'CCTPProver',
    seed: 'config',
    width: 44,
    limit: 32,
  },
] as const

type Layout = (typeof ACCOUNT_LAYOUTS)[number]
type ChainAddresses = Record<string, Record<string, Address>>

export interface SvmReadinessCheck {
  name: Layout['name']
  key: string
  expected: string[]
}

export function planSvmReadiness(
  config: ReleaseConfig,
  chains: ChainAddresses,
  programs: ProgramIds,
): SvmReadinessCheck[] {
  return ACCOUNT_LAYOUTS.flatMap((layout) => {
    const expected = expectedRows(config, chains, layout)
    if (expected.length === 0) return []
    const program = readProgramId(programs, layout.name)
    const [key] = PublicKey.findProgramAddressSync(
      [Buffer.from(layout.seed)],
      program,
    )
    return [{ name: layout.name, key: key.toBase58(), expected }]
  })
}

/** The one instance among `names` that is a deployment of the layout's contract, if any */
function instanceOf(
  config: ReleaseConfig,
  layout: Layout,
  names: string[],
  where: string,
): string | undefined {
  const matching = names.filter(
    (name) =>
      contractName(config.production[name].contract) === layout.contract,
  )

  if (matching.length > 1) {
    throw new Error(
      `${layout.name}: ${where} has more than one ${layout.contract}: ${matching.join(', ')}`,
    )
  }

  return matching[0]
}

function expectedRows(
  config: ReleaseConfig,
  chains: ChainAddresses,
  layout: Layout,
): string[] {
  const evm = instanceOf(
    config,
    layout,
    [
      ...new Set(
        Object.values(chains).flatMap((instances) => Object.keys(instances)),
      ),
    ].filter((name) => !config.production[name].tvm),
    'the EVM topology',
  )
  const domains = new Map(
    entriesOf(evm && config.production[evm].args.domainConfig).map((entry) => {
      if (typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`${evm}: invalid domainConfig entry`)
      }

      return [integer(entry.chainId)?.toString(), integer(entry.domain)]
    }),
  )
  const rows = new Set<string>()

  for (const [chain, instances] of Object.entries(chains)) {
    const name = instanceOf(
      config,
      layout,
      Object.keys(instances),
      `chain ${chain}`,
    )

    if (!name) continue

    rows.add(peerRow(layout, instances[name], chain, domains, name))
  }

  if (rows.size > layout.limit) {
    throw new Error(
      `The release needs more than ${layout.limit} ${layout.name} peers`,
    )
  }

  return [...rows].sort()
}

/** The bytes the Solana config holds for one chain's peer, as hex */
function peerRow(
  layout: Layout,
  address: Address,
  chain: string,
  domains: Map<string | undefined, bigint | undefined>,
  name: string,
): string {
  const sender = Buffer.from(pad(address).slice(2), 'hex')

  if (layout.name === 'hyper_prover') return sender.toString('hex')

  const domain = domains.get(chain)

  if (domain === undefined) {
    throw new Error(`${name}: no Solana peer domain for chain ${chain}`)
  }

  const row = Buffer.alloc(layout.width)
  row.writeUInt32LE(Number(domain))

  if (layout.name === 'layerzero_prover') {
    sender.copy(row, 4)
    row.writeBigUInt64LE(BigInt(chain), 36)

    return row.toString('hex')
  }

  row.writeBigUInt64LE(BigInt(chain), 4)
  sender.copy(row, 12)

  return row.toString('hex')
}
