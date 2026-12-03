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
  peerReferences,
  references,
  SOLANA_CHAIN_ID,
  svmReferences,
  TRON_CHAIN_ID,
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

/** Chain ID → the instances deployed there, as release/topology.json lists them */
export type TopologyInstances = Record<string, { instances: string[] }>

const sorted = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort()

const sameList = (left: string[], right: string[]): boolean =>
  JSON.stringify(left) === JSON.stringify(right)

/** The chain IDs a domain table lists, sorted */
const tableChains = (table: ArgValue | undefined): string[] =>
  sorted(
    fieldsOf(table).flatMap((entry) => {
      const chain = integer(entry.chainId)

      return chain === undefined ? [] : [chain.toString()]
    }),
  )

const isContract = (
  config: ReleaseConfig,
  name: string,
  contract: string,
): boolean => contractName(config.production[name].contract) === contract

/** An aggregator's members on one chain must be exactly the chain's bridge provers */
function memberDrift(
  config: ReleaseConfig,
  chain: string,
  instances: string[],
): string[] {
  const bridges = sorted(
    instances.filter(
      (name) =>
        contractName(config.production[name].contract) in WHITELIST_PARAMETER,
    ),
  )

  return instances
    .filter((name) => isContract(config, name, 'AggregatorProver'))
    .flatMap((name) => {
      const members = sorted(
        entriesOf(argsOn(config.production[name], chain).members).map(
          (member) => String(member).replace(/^@/, ''),
        ),
      )

      if (sameList(members, bridges)) return []

      return [
        `${name} on chain ${chain}: members [${members.join(', ')}] are not the chain's bridge provers [${bridges.join(', ')}]`,
      ]
    })
}

/**
 * An EVM prover's domain table must list exactly the chains that host it,
 * Tron when its Tron peer is hosted, and Solana when it trusts a Solana
 * program. A Tron prover's table must be its EVM peer's without Tron.
 */
function laneDrift(
  config: ReleaseConfig,
  name: string,
  hostsOf: (name: string) => string[],
): string[] {
  const instance = config.production[name]
  const lanes = tableChains(instance.args.domainConfig)

  if (instance.tvm) {
    const evmPeer = references(instance.args).find(
      (other) =>
        config.production[other].contract === instance.contract &&
        !config.production[other].tvm,
    )

    if (!evmPeer) {
      return [
        `${name}: trusts no EVM ${contractName(instance.contract)} to mirror`,
      ]
    }

    const expected = tableChains(
      config.production[evmPeer].args.domainConfig,
    ).filter((chain) => chain !== TRON_CHAIN_ID)

    if (sameList(lanes, expected)) return []

    return [
      `${name}: domain table [${lanes.join(', ')}] does not mirror ${evmPeer}'s without Tron [${expected.join(', ')}]`,
    ]
  }

  const tron = peerReferences(instance.args).some((peer) =>
    hostsOf(peer).includes(TRON_CHAIN_ID),
  )
  const solana = svmReferences(instance.args).length > 0
  const expected = sorted([
    ...hostsOf(name),
    ...(tron ? [TRON_CHAIN_ID] : []),
    ...(solana ? [SOLANA_CHAIN_ID] : []),
  ])

  if (sameList(lanes, expected)) return []

  return [
    `${name}: domain table [${lanes.join(', ')}] does not list exactly its lanes [${expected.join(', ')}]`,
  ]
}

/**
 * Where hand-edited lists must agree with the topology, so that hosting a
 * prover without its lanes or members, or leaving a stale lane, fails the
 * build. Takes the configuration as written: `@svm:` references are what
 * mark a Solana lane. Only hosted instances are checked.
 */
export function topologyProblems(
  config: ReleaseConfig,
  topology: TopologyInstances,
): string[] {
  const hostsOf = (name: string): string[] =>
    Object.entries(topology)
      .filter(([, { instances }]) => instances.includes(name))
      .map(([chain]) => chain)

  return [
    ...Object.entries(topology).flatMap(([chain, { instances }]) =>
      memberDrift(config, chain, instances),
    ),
    ...Object.keys(config.production)
      .filter(
        (name) =>
          hostsOf(name).length > 0 &&
          HAS_DOMAIN_TABLE.includes(
            contractName(config.production[name].contract),
          ),
      )
      .flatMap((name) => laneDrift(config, name, hostsOf)),
  ]
}
