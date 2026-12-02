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

function contractProblems(
  config: ReleaseConfig,
  contract: string,
  args: Args,
): string[] {
  const whitelist = WHITELIST_PARAMETER[contract]
  const problems = whitelist
    ? whitelistProblems(whitelist, args[whitelist] ?? [])
    : []

  if (contract === 'AggregatorProver') {
    problems.push(...memberProblems(config, args.members ?? []))
  }
  if (contract === 'CCTPProver') {
    const capsSolana = entriesOf(args.maxPairsConfig).some(
      (cap) =>
        typeof cap === 'object' &&
        !Array.isArray(cap) &&
        Number(cap.domain) === SOLANA_CCTP_DOMAIN,
    )
    if (!capsSolana) {
      problems.push(
        `maxPairsConfig must cap domain ${SOLANA_CCTP_DOMAIN} (Solana)`,
      )
    }
  }
  if (contract === 'PolymerProver') {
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
