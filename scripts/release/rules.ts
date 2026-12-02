/**
 * What a release configuration must satisfy before anything is built.
 *
 * The contract rules below were checks in scripts/Deploy.s.sol. They run when
 * the release is built because every value they cover is immutable once
 * deployed, and a published release cannot be corrected.
 */
import {
  argsOn,
  configProblems,
  contractName,
  entriesOf,
  instanceOrder,
  integer,
  WITHOUT_OWN_CHAIN,
  type Args,
  type ArgValue,
  type ReleaseConfig,
  type SaltsConfig,
} from './config'

/** MAX_WHITELIST_SIZE in contracts/libs/Whitelist.sol */
const MAX_WHITELIST_SIZE = 20

/** MAX_MEMBERS in contracts/prover/AggregatorProver.sol */
const MAX_MEMBERS = 8

/** Circle's CCTP domain of Solana */
const SOLANA_CCTP_DOMAIN = 5

/** MAX_LOG_DATA_SIZE_GUARD in contracts/prover/PolymerProver.sol */
const MAX_LOG_DATA_SIZE = 32 * 1024

/** The provers whose constructor registers `domainConfig` */
const HAS_DOMAIN_TABLE = [
  'HyperProver',
  'LayerZeroProver',
  'MetaProver',
  'CCIPProver',
  'CCTPProver',
]

/**
 * The whitelist parameter of each prover whose proofs carry a destination
 * that its bridge attests. Only these may be aggregator members: LocalProver
 * attests nothing.
 */
const WHITELIST_PARAMETER: Record<string, string> = {
  HyperProver: 'provers',
  LayerZeroProver: 'provers',
  MetaProver: 'provers',
  CCIPProver: 'provers',
  CCTPProver: 'provers',
  PolymerProver: '_proverAddresses',
}

/**
 * HyperProver and MetaProver read an unlisted domain as its own chain id, so
 * a missing lane records a wrong destination instead of failing. CCIPProver
 * is strict, but its 64-bit selectors cannot be enumerated to check it. As
 * aggregator members all three need their lanes written out.
 */
const NEEDS_DOMAIN_CONFIG = ['HyperProver', 'MetaProver', 'CCIPProver']

function whitelistProblems(parameter: string, value: ArgValue): string[] {
  if (!Array.isArray(value)) return [`${parameter} must be a list`]
  const entries = value.map((entry) => JSON.stringify(entry).toLowerCase())
  return [
    ...(entries.length > MAX_WHITELIST_SIZE
      ? [`${parameter} has more than ${MAX_WHITELIST_SIZE} entries`]
      : []),
    ...(new Set(entries).size !== entries.length
      ? [`${parameter} lists an entry twice`]
      : []),
  ]
}

function memberProblems(config: ReleaseConfig, members: ArgValue): string[] {
  if (!Array.isArray(members)) return ['members must be a list']
  const problems = whitelistProblems('members', members)
  if (members.length === 0 || members.length > MAX_MEMBERS) {
    problems.push(`members must have 1 to ${MAX_MEMBERS} entries`)
  }
  for (const member of members) {
    const target =
      typeof member === 'string' && member.startsWith('@')
        ? config.production[member.slice(1)]
        : undefined
    const contract = target ? contractName(target.contract) : ''
    if (!target) {
      problems.push(
        `member ${JSON.stringify(member)} must be an instance of this release, written @Name`,
      )
    } else if (!(contract in WHITELIST_PARAMETER)) {
      problems.push(
        `member ${member} is a ${contract}, whose proofs carry no bridge-attested destination`,
      )
    } else if (
      NEEDS_DOMAIN_CONFIG.includes(contract) &&
      entriesOf(target.args.domainConfig).length === 0
    ) {
      problems.push(`member ${member} needs a non-empty domainConfig`)
    }
  }
  return problems
}

/** The fields of a list's entries; an entry that is no object has none */
const fieldsOf = (list: ArgValue | undefined): Record<string, ArgValue>[] =>
  entriesOf(list).map((entry) =>
    typeof entry === 'object' && entry !== null && !Array.isArray(entry)
      ? entry
      : {},
  )

const twice = (numbers: (bigint | undefined)[]): boolean => {
  const known = numbers.filter((number) => number !== undefined)
  return new Set(known).size !== known.length
}

/**
 * What the constructor's loop over the domain table reverts on. The build
 * only encodes the table, so without this a release would publish and then
 * fail to deploy.
 */
function tableProblems(contract: string, table?: ArgValue): string[] {
  const cctp = contract === 'CCTPProver'
  const domains = fieldsOf(table).map((entry) => integer(entry.domain))
  const chainIds = fieldsOf(table).map((entry) => integer(entry.chainId))
  const checks: [boolean, string][] = [
    [
      [...domains, ...chainIds].includes(undefined),
      'every domainConfig entry needs a whole-number domain and chainId',
    ],
    [twice(domains), 'domainConfig lists a domain twice'],
    [twice(chainIds), 'domainConfig lists a chainId twice'],
    [chainIds.includes(0n), 'domainConfig has chainId 0'],
    // Circle's domain of Ethereum is 0
    [!cctp && domains.includes(0n), 'domainConfig has domain 0'],
    [
      cctp && domains.some((domain) => (domain ?? 0n) > 0xffffffffn),
      'a CCTP domain has at most 32 bits',
    ],
    [
      cctp && Array.isArray(table) && table.length > 0,
      `domainConfig must be written { "${WITHOUT_OWN_CHAIN}": [...] }: CCTPProver rejects its own domain`,
    ],
  ]
  return checks.filter(([found]) => found).map(([, problem]) => problem)
}

function contractProblems(
  config: ReleaseConfig,
  contract: string,
  args: Args,
): string[] {
  const whitelist = WHITELIST_PARAMETER[contract]
  const problems = whitelist
    ? whitelistProblems(whitelist, args[whitelist] ?? [])
    : []

  if (HAS_DOMAIN_TABLE.includes(contract)) {
    problems.push(...tableProblems(contract, args.domainConfig))
  }
  if (contract === 'AggregatorProver') {
    problems.push(...memberProblems(config, args.members ?? []))
  }
  if (contract === 'CCTPProver') {
    const caps = fieldsOf(args.maxPairsConfig)
    const capped = caps.map((cap) => integer(cap.domain))
    if (!capped.includes(BigInt(SOLANA_CCTP_DOMAIN))) {
      problems.push(
        `maxPairsConfig must cap domain ${SOLANA_CCTP_DOMAIN} (Solana)`,
      )
    }
    if (twice(capped)) problems.push('maxPairsConfig caps a domain twice')
    if (caps.some((cap) => !((integer(cap.maxPairs) ?? 0n) > 0n))) {
      problems.push('every maxPairs must be 1 or more')
    }
  }
  if (contract === 'PolymerProver') {
    const size = integer(args._maxLogDataSize) ?? 0n
    if (size < 1n || size > BigInt(MAX_LOG_DATA_SIZE)) {
      problems.push(`_maxLogDataSize must be 1 to ${MAX_LOG_DATA_SIZE}`)
    }
    for (const parameter of ['_solanaPolymerChainId', '_solanaChainId']) {
      if (!(Number(args[parameter]) > 0)) {
        problems.push(`${parameter} must be set and not 0`)
      }
    }
  }
  return problems
}

/** What the contract rules find wrong, each prefixed with its instance */
function ruleProblems(config: ReleaseConfig): string[] {
  return Object.entries(config.production).flatMap(([name, instance]) =>
    [undefined, ...Object.keys(instance.chains ?? {})].flatMap((chain) =>
      contractProblems(
        config,
        contractName(instance.contract),
        argsOn(instance, chain),
      ).map(
        (problem) =>
          `${name}${chain === undefined ? '' : ` on chain ${chain}`}: ${problem}`,
      ),
    ),
  )
}

/** Throws one error that lists everything wrong with the two files */
export function validateConfig(
  config: ReleaseConfig,
  salts: SaltsConfig,
): void {
  const shape = configProblems(config, salts)
  const problems = shape.length > 0 ? shape : ruleProblems(config)
  if (problems.length > 0) {
    throw new Error(
      `Invalid release configuration:\n- ${problems.join('\n- ')}`,
    )
  }
  instanceOrder(config)
}
