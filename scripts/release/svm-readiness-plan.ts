import { PublicKey } from '@solana/web3.js'
import { pad, type Address } from 'viem'
import { entriesOf, integer, TRON_CHAIN_ID, type ReleaseConfig } from './config'
import { readProgramId, type ProgramIds } from './svm'

const ACCOUNT_LAYOUTS = [
  {
    name: 'hyper_prover',
    instance: 'HyperProver',
    seed: 'config',
    width: 32,
    limit: 20,
  },
  {
    name: 'layerzero_prover',
    instance: 'LayerZeroProver',
    seed: 'Store',
    width: 44,
    limit: 32,
  },
  {
    name: 'cctp_prover',
    instance: 'CCTPProver',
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

function expectedRows(
  config: ReleaseConfig,
  chains: ChainAddresses,
  layout: Layout,
): string[] {
  const domains = new Map(
    entriesOf(config.production[layout.instance]?.args.domainConfig).map(
      (entry) => {
        if (typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`${layout.instance}: invalid domainConfig entry`)
        }
        return [integer(entry.chainId)?.toString(), integer(entry.domain)]
      },
    ),
  )
  const rows = new Set<string>()
  for (const [chain, instances] of Object.entries(chains)) {
    const name =
      chain === TRON_CHAIN_ID ? `${layout.instance}Tron` : layout.instance
    const address = instances[name]
    if (!address) continue

    const sender = Buffer.from(pad(address).slice(2), 'hex')
    if (layout.name === 'hyper_prover') {
      rows.add(sender.toString('hex'))
      continue
    }
    const domain = domains.get(chain)
    if (domain === undefined)
      throw new Error(`${name}: no Solana peer domain for chain ${chain}`)

    const row = Buffer.alloc(layout.width)
    row.writeUInt32LE(Number(domain))
    if (layout.name === 'layerzero_prover') {
      sender.copy(row, 4)
      row.writeBigUInt64LE(BigInt(chain), 36)
    } else {
      row.writeBigUInt64LE(BigInt(chain), 4)
      sender.copy(row, 12)
    }
    rows.add(row.toString('hex'))
  }
  if (rows.size > layout.limit) {
    throw new Error(
      `The release needs more than ${layout.limit} ${layout.name} peers`,
    )
  }
  return [...rows].sort()
}
