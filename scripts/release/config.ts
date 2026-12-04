/**
 * The release inputs that define instances and their salts:
 *
 * - release/instances.json: which contracts a release contains and the
 *   constructor arguments that are fixed at release time.
 * - release/salts.json: one number per instance. Raising it gives that
 *   instance a new address in the next release.
 */

/** A constructor argument as written in release/instances.json */
export type ArgValue =
  string | number | boolean | ArgValue[] | { [key: string]: ArgValue }

export type Args = Record<string, ArgValue>

export interface InstanceConfig {
  /** `<source path>:<contract name>` */
  contract: string
  /** Uses native CREATE2 on Tron mainnet, not CreateX */
  tvm?: true
  /** Constructor arguments fixed by the release, by parameter name */
  args: Args
  /** Constructor parameters that the deployment supplies for each chain */
  deployArgs?: string[]
  /** Arguments that replace `args` entries on one chain */
  chains?: Record<string, { args: Args }>
}

export interface ReleaseConfig {
  schema: 1
  /** SVM release supplying the @svm prover peers */
  svmVersion?: string
  /** Interfaces whose ABI is released for integrators, like `contract` */
  interfaces?: string[]
  production: Record<string, InstanceConfig>
}

export interface SaltsConfig {
  schema: 1
  production: Record<string, { salt: number; chains?: Record<string, number> }>
}

/** A reference to this instance's own address */
export const SELF = '@self'
export const TRON_CHAIN_ID = '728126428'
/** The chain ID the provers' domain tables use for Solana mainnet */
export const SOLANA_CHAIN_ID = '1399811149'
export const PEER = '@peer:'
/** A 32-byte peer derived from the pinned SVM release's program, `@svm:<program>` */
export const SVM_PEER = '@svm:'

/**
 * Contracts that may have another address on one chain. No contract on
 * another chain refers to their address. A bridge prover whitelists its own
 * address as its peer on the other chains, and every prover is bound to the
 * Portal, so those must have one address everywhere.
 */
export const PER_CHAIN_CONTRACTS = [
  'AggregatorProver',
  'IntentChainer',
  'LocalProver',
]

export const contractName = (contract: string): string =>
  contract.slice(contract.indexOf(':') + 1)

export const sourcePath = (contract: string): string =>
  contract.slice(0, contract.indexOf(':'))

/**
 * `{ "$withoutOwnChain": [...] }` is a list from which a deployment drops the
 * entry whose `chainId` is the chain it deploys to. A strict domain table
 * lists every other chain, and CCTPProver rejects its own.
 */
export const WITHOUT_OWN_CHAIN = '$withoutOwnChain'

/** The entries of a list argument, whichever way it is written */
export function entriesOf(value: ArgValue | undefined): ArgValue[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'object' && Array.isArray(value[WITHOUT_OWN_CHAIN])) {
    return value[WITHOUT_OWN_CHAIN]
  }
  return []
}

/**
 * A whole number as written, or undefined. A JSON number above 2^53 is
 * refused: it was rounded when the file was read.
 */
export function integer(value: ArgValue | undefined): bigint | undefined {
  const exact =
    typeof value === 'number'
      ? Number.isSafeInteger(value)
      : typeof value === 'string' && /^(0x[0-9a-fA-F]+|-?\d+)$/.test(value)
  return exact ? BigInt(value as string | number) : undefined
}

/** What is wrong with how a value is written, wherever it is nested */
function valueProblems(value: ArgValue): string[] {
  if (value === null) return ['null is not a value']
  if (typeof value !== 'object') return []
  if (!Array.isArray(value) && WITHOUT_OWN_CHAIN in value) {
    const entries = value[WITHOUT_OWN_CHAIN]
    const wellFormed =
      Object.keys(value).length === 1 &&
      Array.isArray(entries) &&
      entries.every(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          !Array.isArray(entry) &&
          integer(entry.chainId) !== undefined,
      )
    if (!wellFormed) {
      return [
        `${WITHOUT_OWN_CHAIN} must be the only key and hold a list of entries that each have a chainId`,
      ]
    }
  }
  return Object.values(value).flatMap(valueProblems)
}

/** Every string inside an argument value, keys included */
function strings(value: ArgValue): string[] {
  if (typeof value === 'string') return [value]
  if (typeof value !== 'object' || value === null) return []
  return [
    ...(Array.isArray(value) ? [] : Object.keys(value)),
    ...Object.values(value).flatMap(strings),
  ]
}

/** The other instances whose addresses these arguments use, sorted */
export function references(args: Args): string[] {
  const names = strings(args)
    .filter(
      (value) =>
        value.startsWith('@') &&
        value !== SELF &&
        !value.startsWith(PEER) &&
        !value.startsWith(SVM_PEER),
    )
    .map((value) => value.slice(1))
  return Array.from(new Set(names)).sort()
}

/** Tron peers that depend on the EVM address, resolved after both addresses are derived */
export function peerReferences(args: Args): string[] {
  return Array.from(
    new Set(
      strings(args)
        .filter((value) => value.startsWith(PEER))
        .map((value) => value.slice(PEER.length)),
    ),
  ).sort()
}

/** The Solana programs (`@svm:<program>`) these arguments trust, sorted */
export function svmReferences(args: Args): string[] {
  return Array.from(
    new Set(
      strings(args)
        .filter((value) => value.startsWith(SVM_PEER))
        .map((value) => value.slice(SVM_PEER.length)),
    ),
  ).sort()
}

/** The deployment inputs (`$name`) these arguments use, sorted */
export function deployInputs(args: Args): string[] {
  const names = strings(args)
    .filter((value) => value.startsWith('$') && value !== WITHOUT_OWN_CHAIN)
    .map((value) => value.slice(1))
  return Array.from(new Set(names)).sort()
}

/**
 * Whether the constructor input is the same on every chain. It is not when a
 * parameter comes from the deployment or leaves out the chain deployed to, or
 * when the instance names itself: its address would then have to be known
 * before the code that determines it.
 */
export function isChainInvariant(
  instance: InstanceConfig,
  args: Args,
): boolean {
  return (
    (instance.deployArgs ?? []).length === 0 &&
    deployInputs(args).length === 0 &&
    peerReferences(args).length === 0 &&
    !strings(args).some(
      (value) => value === SELF || value === WITHOUT_OWN_CHAIN,
    )
  )
}

/** The arguments of an instance on one chain, or on every other chain */
export function argsOn(instance: InstanceConfig, chain?: string): Args {
  return chain === undefined
    ? instance.args
    : { ...instance.args, ...instance.chains?.[chain]?.args }
}

/** The chains on which an instance has its own arguments or its own salt */
export function chainsOf(
  config: ReleaseConfig,
  salts: SaltsConfig,
  name: string,
): string[] {
  const chains = [
    ...Object.keys(config.production[name].chains ?? {}),
    ...Object.keys(salts.production[name]?.chains ?? {}),
  ]
  return Array.from(new Set(chains)).sort((a, b) => Number(a) - Number(b))
}

/** Instance names with every instance after the instances it refers to */
export function instanceOrder(config: ReleaseConfig): string[] {
  const order: string[] = []
  const visiting = new Set<string>()

  function visit(name: string, path: string[]): void {
    if (order.includes(name)) return
    if (visiting.has(name)) {
      throw new Error(
        `release/instances.json: ${[...path, name].join(' -> ')} refer to each other`,
      )
    }
    visiting.add(name)
    const instance = config.production[name]
    const chains = Object.keys(instance.chains ?? {})
    const dependencies = [undefined, ...chains].flatMap((chain) =>
      references(argsOn(instance, chain)),
    )
    for (const dependency of dependencies) {
      if (config.production[dependency]) visit(dependency, [...path, name])
    }
    visiting.delete(name)
    order.push(name)
  }

  Object.keys(config.production).forEach((name) => visit(name, []))
  return order
}

const isCount = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) >= 0

const isChainId = (value: string): boolean => /^[1-9]\d*$/.test(value)

const isContractId = (value: string): boolean =>
  /^[\w./-]+\.sol:\w+$/.test(value)

function instanceProblems(
  config: ReleaseConfig,
  name: string,
  instance: InstanceConfig,
): string[] {
  const problems: string[] = []
  const perChain =
    !instance.tvm &&
    PER_CHAIN_CONTRACTS.includes(contractName(instance.contract))
  const deployArgs = instance.deployArgs ?? []

  if (!/^[A-Za-z]\w*$/.test(name)) {
    problems.push(`${name}: an instance name is letters, digits and _`)
  }
  if (!isContractId(instance.contract)) {
    problems.push(`${name}: contract must be "<source path>:<contract name>"`)
  }
  if (new Set(deployArgs).size !== deployArgs.length) {
    problems.push(`${name}: deployArgs lists a parameter twice`)
  }
  for (const parameter of deployArgs.filter((arg) => arg in instance.args)) {
    problems.push(`${name}: ${parameter} is in both args and deployArgs`)
  }
  if (instance.tvm !== undefined && instance.tvm !== true) {
    problems.push(`${name}: tvm must be true or omitted`)
  }
  if (
    instance.tvm &&
    (instance.chains ||
      deployArgs.length ||
      deployInputs(instance.args).some((key) => key !== 'deployer') ||
      strings(instance.args).includes(SELF))
  ) {
    problems.push(
      `${name}: Tron CREATE2 needs all arguments at release; it cannot use @self`,
    )
  }
  if (instance.chains && !perChain) {
    problems.push(
      `${name}: this contract must have one address on every chain, so it takes no per-chain arguments. Raise its salt in release/salts.json to move it on every chain`,
    )
  }
  for (const [chain, override] of Object.entries(instance.chains ?? {})) {
    if (!isChainId(chain)) problems.push(`${name}: ${chain} is not a chain id`)
    for (const parameter of Object.keys(override.args)) {
      if (!(parameter in instance.args)) {
        problems.push(
          `${name}: chain ${chain} overrides ${parameter}, which is not in args`,
        )
      }
    }
  }
  const chains = Object.keys(instance.chains ?? {})
  const written = [undefined, ...chains].flatMap((chain) =>
    valueProblems(argsOn(instance, chain)),
  )
  for (const problem of new Set(written)) problems.push(`${name}: ${problem}`)
  const referenced = [undefined, ...chains].flatMap((chain) =>
    references(argsOn(instance, chain)),
  )
  for (const dependency of new Set(referenced)) {
    const target = config.production[dependency]
    if (!target) {
      problems.push(`${name}: @${dependency} is not an instance`)
    } else if (PER_CHAIN_CONTRACTS.includes(contractName(target.contract))) {
      problems.push(
        `${name}: @${dependency} can have another address on one chain, so no instance may refer to it`,
      )
    } else if (
      target.tvm !== instance.tvm &&
      (!instance.tvm ||
        target.contract !== instance.contract ||
        !peerReferences(target.args).includes(name))
    ) {
      problems.push(`${name}: @${dependency} is not a reciprocal bridge peer`)
    }
  }
  for (const chain of [undefined, ...chains]) {
    for (const peer of peerReferences(argsOn(instance, chain))) {
      const target = config.production[peer]
      if (
        instance.tvm ||
        !target?.tvm ||
        target.contract !== instance.contract ||
        !references(target.args).includes(name)
      ) {
        problems.push(
          `${name}: ${PEER}${peer} must be a reciprocal Tron instance of the same contract`,
        )
      }
    }
  }
  return problems
}

function saltProblems(
  name: string,
  instance: InstanceConfig,
  entry: SaltsConfig['production'][string] | undefined,
): string[] {
  const perChain =
    !instance.tvm &&
    PER_CHAIN_CONTRACTS.includes(contractName(instance.contract))
  if (!entry) return [`${name}: no entry in release/salts.json`]

  const problems: string[] = []
  if (!isCount(entry.salt)) {
    problems.push(`${name}: salt must be a whole number, 0 or more`)
  }
  if (perChain && !entry.chains) {
    problems.push(
      `${name}: add "chains": {} in release/salts.json; this contract can have a salt per chain`,
    )
  }
  if (!perChain && entry.chains) {
    problems.push(
      `${name}: this contract must have one address on every chain, so it takes no per-chain salt. Raise its own salt to move it on every chain`,
    )
  }
  for (const [chain, salt] of Object.entries(entry.chains ?? {})) {
    if (!isChainId(chain)) problems.push(`${name}: ${chain} is not a chain id`)
    if (!isCount(salt)) {
      problems.push(
        `${name}: the salt of chain ${chain} must be a whole number, 0 or more`,
      )
    }
  }
  return problems
}

/** Everything wrong with the shape of the two files, in words */
export function configProblems(
  config: ReleaseConfig,
  salts: SaltsConfig,
): string[] {
  const problems: string[] = []

  if (config.schema !== 1) problems.push('release/instances.json: schema is 1')
  if (salts.schema !== 1) problems.push('release/salts.json: schema is 1')
  for (const contract of config.interfaces ?? []) {
    if (!isContractId(contract)) {
      problems.push(
        `interfaces: ${contract} must be "<source path>:<contract name>"`,
      )
    }
  }
  for (const [name, instance] of Object.entries(config.production)) {
    problems.push(
      ...instanceProblems(config, name, instance),
      ...saltProblems(name, instance, salts.production[name]),
    )
  }
  for (const name of Object.keys(salts.production)) {
    if (!config.production[name]) {
      problems.push(
        `${name}: release/salts.json names an instance that release/instances.json does not have`,
      )
    }
  }
  return problems
}
