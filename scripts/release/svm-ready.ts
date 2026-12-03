import {
  Connection,
  PublicKey,
  SystemProgram,
  type AccountInfo,
} from '@solana/web3.js'
import { readFileSync } from 'fs'
import { join } from 'path'
import { pad, type Address } from 'viem'
import { entriesOf, integer, TRON_CHAIN_ID, type ReleaseConfig } from './config'
import {
  readProgramId,
  RESOLVED_INSTANCES,
  SVM_PROGRAM_IDS,
  type ProgramIds,
} from './svm'

// The first field of each Anchor account is a Borsh vector of immutable peers.
const ACCOUNT_LAYOUTS = [
  {
    name: 'hyper_prover',
    instance: 'HyperProver',
    seed: 'config',
    discriminator: '9b0caae01efacc82',
    width: 32,
    limit: 20,
    tail: 0,
  },
  {
    name: 'layerzero_prover',
    instance: 'LayerZeroProver',
    seed: 'Store',
    discriminator: '8230f7f4b6bf1e1a',
    width: 44,
    limit: 32,
    tail: 32,
  },
  {
    name: 'cctp_prover',
    instance: 'CCTPProver',
    seed: 'config',
    discriminator: '9b0caae01efacc82',
    width: 44,
    limit: 32,
    tail: 0,
  },
] as const

type Layout = (typeof ACCOUNT_LAYOUTS)[number]
type ChainAddresses = Record<string, Record<string, Address>>

/** A binary can already exist; an immutable peer account can only be reused if it matches. */
export async function checkSvmReadiness(
  config: ReleaseConfig,
  chains: ChainAddresses,
  programs: ProgramIds,
  readAccounts: (keys: PublicKey[]) => Promise<(AccountInfo<Buffer> | null)[]>,
): Promise<string[]> {
  const checks = ACCOUNT_LAYOUTS.flatMap((layout) => {
    const expected = expectedRows(config, chains, layout)
    if (expected.length === 0) return []
    const program = readProgramId(programs, layout.name)
    const [key] = PublicKey.findProgramAddressSync(
      [Buffer.from(layout.seed)],
      program,
    )
    return [{ layout, expected, program, key }]
  })
  if (!checks.length) return []

  const accounts = await readAccounts(checks.map(({ key }) => key))
  if (accounts.length !== checks.length) {
    throw new Error('Solana RPC returned an incomplete peer account response')
  }
  return checks.map(({ layout, expected, program }, index) => {
    const account = accounts[index]
    if (
      account === null ||
      (!account.executable &&
        account.data.length === 0 &&
        account.owner.equals(SystemProgram.programId))
    ) {
      return `${layout.name}: not initialized`
    }

    const actual = accountRows(layout, program, account)
    if (
      actual.length !== expected.length ||
      actual.some((peer, i) => peer !== expected[i])
    ) {
      throw new Error(
        `SVM v${config.svmVersion}: ${layout.name} is initialized with different peers. Publish fresh SVM program IDs and update svmVersion before releasing.`,
      )
    }
    return `${layout.name}: initialized with matching peers`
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

function accountRows(
  layout: Layout,
  program: PublicKey,
  account: AccountInfo<Buffer>,
): string[] {
  const { data, executable, owner } = account
  const invalid = () =>
    new Error(`Solana RPC returned an invalid ${layout.name} config`)
  if (
    executable ||
    !owner.equals(program) ||
    data.length < 12 ||
    data.subarray(0, 8).toString('hex') !== layout.discriminator
  ) {
    throw invalid()
  }
  const count = data.readUInt32LE(8)
  if (
    count > layout.limit ||
    data.length < 12 + count * layout.width + layout.tail
  ) {
    throw invalid()
  }
  return Array.from({ length: count }, (_, i) => {
    const offset = 12 + i * layout.width
    return data.subarray(offset, offset + layout.width).toString('hex')
  }).sort()
}

if (require.main === module) {
  const directory = process.argv[2]
  if (!directory)
    throw new Error(
      'Usage: tsx scripts/release/svm-ready.ts <release assets directory>',
    )

  const read = (file: string): string =>
    readFileSync(join(directory, file), 'utf8')
  const connection = new Connection('https://api.mainnet-beta.solana.com', {
    commitment: 'finalized',
    disableRetryOnRateLimit: true,
    fetch: (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }),
  })
  checkSvmReadiness(
    JSON.parse(read(RESOLVED_INSTANCES)),
    JSON.parse(read('service-addresses.json')).chains,
    JSON.parse(read(SVM_PROGRAM_IDS)),
    (keys) => connection.getMultipleAccountsInfo(keys),
  ).then(
    (statuses) => statuses.forEach((status) => console.log(status)),
    (error) => {
      console.error(error)
      process.exitCode = 1
    },
  )
}
