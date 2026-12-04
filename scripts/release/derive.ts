/**
 * Fixes the address of every instance of a release, for every chain.
 *
 * An address is a function of the instance's identity: its contract's bytes
 * as compiled with the placeholder version, its release arguments, the
 * addresses it refers to, and its salt. Nothing about a chain enters it, so
 * an instance has one address everywhere, and an instance whose identity did
 * not change has the address it had in the previous release.
 */
import {
  concat,
  encodeAbiParameters,
  getAddress,
  isAddress,
  keccak256,
  slice,
  zeroAddress,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import { constructorInputs, encodeArgs } from './args'
import {
  argsOn,
  chainsOf,
  instanceOrder,
  isChainInvariant,
  peerReferences,
  references,
  TRON_CHAIN_ID,
  type Args,
  type ReleaseConfig,
  type SaltsConfig,
} from './config'
import type { PinCommitments } from './pin-ledger'
import { validateConfig } from './rules'

/** Changing this string moves every address */
export const DERIVATION_DOMAIN = 'eco-routes/instance/v1'

export const ENVIRONMENT = 'production'

/** Every address starts with 0x, then this */
export const VANITY_PREFIX = 'ec0'

/** CreateX, the one factory. Its code is checked on each chain at deploy. */
export const CREATEX = {
  address: '0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed',
  runtimeCodeHash:
    '0xbd8a7ea8cfca7b4e5f5041d7d4b17bc317c5ce42cfbc42066a00cf26b43eb53f',
} as const

/** Tron mainnet's existing Create2Factory_Tron. */
export const TRON_CREATE2 = {
  chainId: TRON_CHAIN_ID,
  address: '0xadbad184d33775a855eb40008752a23d5da34db0',
  runtimeCodeHash:
    '0x723c1bf028a0759ebbb4ac80e0b8a20d337f959e0a93e6814b1a547945a37941',
} as const

const TRON_DERIVATION_DOMAIN = 'eco-routes/tron-instance/v1'

/** keccak256 of the proxy that CreateX's deployCreate3 creates first */
export const CREATE3_PROXY_INIT_CODE_HASH =
  '0x21c35dbe1b344a2488cf3321d6ce542f8e9f305544ff09e4993a62319a497c1f'

/**
 * create2: the address commits to the init code, which is the same on every
 * chain. create3: the address is independent of the init code, for instances
 * whose constructor input differs by chain.
 */
export type Kind = 'create2' | 'create3' | 'tron-create2'

/** One contract as built for this release */
export interface ContractBuild {
  abi: Abi
  /** keccak256 of the creation code with the placeholder version */
  placeholderCodeHash: Hex
  /** Creation code with the version this release gives the contract */
  creationCode: Hex
  /** The release in which this contract's code last changed */
  codeVersion: string
}

export interface InstanceRecord {
  contract: string
  codeVersion: string
  kind: Kind
  address: Address
  /** The salt passed to the factory */
  salt: Hex
  /** The lowest counter whose address has the vanity prefix */
  grindCounter: number
  identity: Hex
  placeholderCodeHash: Hex
  creationCodeHash: Hex
  /** CREATE2 only: hash of creation code and constructor arguments */
  initCodeHash?: Hex
  releaseArgsHash: Hex
  dependencies: Record<string, Address>
  /** Reciprocal Tron peers, filled after both sides have addresses */
  peers?: Record<string, Address>
  /** The instance's number in release/salts.json */
  saltNumber: number
  /** Its number for this chain, 0 for the address of every other chain */
  chainSaltNumber: number
}

/** An instance that moved although its contract's bytes did not change */
export interface ReleaseException {
  instance: string
  chain?: string
  /** E1 a dependency moved, E2 a release argument changed, E3 a salt raise */
  rule: 'E1' | 'E2' | 'E3' | 'derivation'
  cause: string
}

export interface AddressesFile {
  schema: 1
  version: string
  previousVersion: string | null
  deployer: Address
  createx: Address
  vanityPrefix: string
  production: Record<
    string,
    InstanceRecord & { chains: Record<string, InstanceRecord> }
  >
  exceptions: ReleaseException[]
  /** Includes retired chain/address rows so re-adding a target cannot rewrite its pins. */
  pinCommitments?: PinCommitments
}

export interface DeriveInput {
  config: ReleaseConfig
  salts: SaltsConfig
  version: string
  /**
   * The one account that deploys every instance. It is not in the repository:
   * the release workflow derives it from the key the deployment signs with.
   */
  deployer: Address
  /** By `<source path>:<contract name>` */
  contracts: Record<string, ContractBuild>
  /** Release-owned EVM constructor inputs by instance then chain. */
  constructorPins?: Record<string, Record<string, Args>>
  previous?: AddressesFile
  prefix?: string
}

/** JSON with sorted keys, so equal values always hash the same */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const fields = Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, field]) => `${JSON.stringify(key)}:${canonical(field)}`)
    return `{${fields.join(',')}}`
  }
  return JSON.stringify(value)
}

const addressOf = (hash: Hex): Address => getAddress(slice(hash, 12))

/**
 * The salt CreateX is called with: the deployer, so nobody else can take the
 * address; a zero byte, so the chain id is not mixed in; then 11 bytes that
 * depend on the identity and the grind counter.
 */
export function createxSalt(
  deployer: Address,
  identity: Hex,
  counter: number,
): Hex {
  const seed = keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }],
      [identity, BigInt(counter)],
    ),
  )
  return concat([deployer.toLowerCase() as Hex, '0x00', slice(seed, 0, 11)])
}

/** What CreateX turns such a salt into before it creates anything */
export function guardedSalt(deployer: Address, salt: Hex): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'bytes32' }],
      [deployer, salt],
    ),
  )
}

/** Where CreateX's deployCreate2 puts init code with this hash */
export function create2Address(guarded: Hex, initCodeHash: Hex): Address {
  return addressOf(
    keccak256(concat(['0xff', CREATEX.address, guarded, initCodeHash])),
  )
}

/** The CreateX proxy whose first CREATE deploys the instance. */
export function create3ProxyAddress(guarded: Hex): Address {
  return addressOf(
    keccak256(
      concat(['0xff', CREATEX.address, guarded, CREATE3_PROXY_INIT_CODE_HASH]),
    ),
  )
}

/** Where CreateX's deployCreate3 puts any init code */
export function create3Address(guarded: Hex): Address {
  // The address of the first contract the proxy creates: rlp([proxy, 1])
  return addressOf(
    keccak256(concat(['0xd694', create3ProxyAddress(guarded), '0x01'])),
  )
}

function grind(
  deployer: Address,
  identity: Hex,
  prefix: string,
  addressFor: (guarded: Hex) => Address,
  tvm: boolean,
): Pick<InstanceRecord, 'address' | 'salt' | 'grindCounter'> {
  for (let grindCounter = 0; ; grindCounter++) {
    const salt = createxSalt(deployer, identity, grindCounter)
    const guarded = guardedSalt(deployer, salt)
    const address = addressFor(guarded)
    if (address.slice(2).toLowerCase().startsWith(prefix)) {
      return {
        address,
        salt: tvm ? guarded : salt,
        grindCounter,
      }
    }
  }
}

// Commit to the Tron init code inputs without the EVM address being derived.
function tronPeerCommitment(
  input: DeriveInput,
  name: string,
  counterpart: string,
): Hex {
  const instance = input.config.production[name]
  if (!instance.tvm) {
    throw new Error(
      `${counterpart}: Tron peer depends on unrelated EVM instance ${name}`,
    )
  }
  return keccak256(
    stringToHex(
      canonical({
        domain: TRON_DERIVATION_DOMAIN,
        factory: TRON_CREATE2,
        name,
        instance,
        creationCodeHash: keccak256(
          input.contracts[instance.contract].creationCode,
        ),
        salt: input.salts.production[name].salt,
        dependencies: references(instance.args)
          .filter((dependency) => dependency !== counterpart)
          .map((dependency) =>
            tronPeerCommitment(input, dependency, counterpart),
          ),
      }),
    ),
  )
}

/** One instance on one chain, or on every chain without an entry of its own */
function deriveRecord(
  input: DeriveInput,
  name: string,
  chain: string | undefined,
  addresses: Record<string, Address>,
): InstanceRecord {
  const { config, salts } = input
  const instance = config.production[name]
  const tvm = instance.tvm === true
  const build = input.contracts[instance.contract]
  if (!build) throw new Error(`${name}: ${instance.contract} was not built`)

  const args = argsOn(instance, chain)
  const deployArgs = instance.deployArgs ?? []
  const constructorPins = input.constructorPins?.[name]
  const inputs = constructorInputs(build.abi)
  const parameters = inputs.map((parameter) => parameter.name ?? '')
  const supplied = [...Object.keys(args), ...deployArgs]
  const missing = parameters.filter((key) => !supplied.includes(key))
  const pinned = Object.values(constructorPins ?? {}).flatMap(Object.keys)
  const unknown = Array.from(new Set([...supplied, ...pinned])).filter(
    (key) => !parameters.includes(key),
  )
  if (missing.length > 0 || unknown.length > 0) {
    throw new Error(
      `${name}: the constructor of ${instance.contract} takes (${parameters.join(', ')}). ` +
        `In neither args nor deployArgs: ${missing.join(', ') || 'none'}. ` +
        `Not a constructor parameter: ${unknown.join(', ') || 'none'}`,
    )
  }

  const dependencies = Object.fromEntries(
    references(args).map((dependency) => [dependency, addresses[dependency]]),
  )
  const peerNames = peerReferences(args)
  const releaseArgsHash = keccak256(
    stringToHex(
      canonical({
        contract: instance.contract,
        args,
        deployArgs,
        ...(constructorPins && { constructorPins }),
        ...(peerNames.length
          ? {
              peerCommitments: peerNames.map((peer) =>
                tronPeerCommitment(input, peer, name),
              ),
            }
          : {}),
      }),
    ),
  )
  const saltNumber = salts.production[name].salt
  const chainSaltNumber =
    chain === undefined ? 0 : (salts.production[name].chains?.[chain] ?? 0)
  const prefix = input.prefix ?? VANITY_PREFIX
  const identity = keccak256(
    encodeAbiParameters(
      [
        { type: 'string' },
        { type: 'string' },
        { type: 'string' },
        { type: 'address' },
        { type: 'address' },
        { type: 'string' },
        { type: 'bytes32' },
        { type: 'bytes32' },
        { type: 'address[]' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [
        tvm ? TRON_DERIVATION_DOMAIN : DERIVATION_DOMAIN,
        ENVIRONMENT,
        name,
        input.deployer,
        tvm ? TRON_CREATE2.address : CREATEX.address,
        prefix,
        // The released bytes, version included. A contract that returns to
        // earlier code gets a new version, so with only the placeholder bytes
        // here it would return to the address that holds the earlier bytes.
        keccak256(build.creationCode),
        releaseArgsHash,
        Object.values(dependencies),
        BigInt(saltNumber),
        BigInt(chainSaltNumber),
      ],
    ),
  )

  const kind: Kind = tvm
    ? 'tron-create2'
    : isChainInvariant(instance, args)
      ? 'create2'
      : 'create3'
  const encode = (self?: Address): Hex => {
    try {
      // A create3 instance is checked with what the release knows: the
      // deployment's own parameters are left out and its inputs are zero
      const known = inputs.filter((parameter) => (parameter.name ?? '') in args)
      return encodeArgs(known, args, {
        addresses: peerNames.length
          ? {
              ...addresses,
              ...Object.fromEntries(
                peerNames.map((peer) => [peer, zeroAddress]),
              ),
            }
          : addresses,
        self,
        ...(tvm
          ? {
              inputs: { deployer: input.deployer },
              chainId: Number(TRON_CHAIN_ID),
            }
          : {}),
      })
    } catch (error) {
      throw new Error(`${name}: ${(error as Error).message}`)
    }
  }
  const initCodeHash =
    kind !== 'create3'
      ? keccak256(concat([build.creationCode, encode()]))
      : undefined
  const ground = grind(
    input.deployer,
    identity,
    prefix,
    (guarded) => {
      if (!initCodeHash) return create3Address(guarded)

      return tvm
        ? addressOf(
            keccak256(
              concat(['0x41', TRON_CREATE2.address, guarded, initCodeHash]),
            ),
          )
        : create2Address(guarded, initCodeHash)
    },
    tvm,
  )
  if (kind === 'create3') encode(ground.address)

  return {
    contract: instance.contract,
    codeVersion: build.codeVersion,
    kind,
    ...ground,
    identity,
    placeholderCodeHash: build.placeholderCodeHash,
    creationCodeHash: keccak256(build.creationCode),
    ...(initCodeHash ? { initCodeHash } : {}),
    releaseArgsHash,
    dependencies,
    saltNumber,
    chainSaltNumber,
  }
}

function exceptionsOf(
  instance: string,
  chain: string | undefined,
  before: InstanceRecord,
  now: InstanceRecord,
  previousVersion: string,
): ReleaseException[] {
  const where = chain === undefined ? instance : `${instance} on chain ${chain}`
  if (
    now.saltNumber < before.saltNumber ||
    now.chainSaltNumber < before.chainSaltNumber
  ) {
    throw new Error(
      `${where}: its salt is lower than in v${previousVersion}. A salt is only ever raised`,
    )
  }
  if (
    now.placeholderCodeHash === before.placeholderCodeHash &&
    now.creationCodeHash !== before.creationCodeHash
  ) {
    throw new Error(
      `${where}: its code did not change, but it compiles to other bytes than in v${previousVersion}`,
    )
  }
  if (now.identity === before.identity) return []
  if (now.creationCodeHash !== before.creationCodeHash) return []

  const beforeDependencies = { ...before.dependencies, ...before.peers }
  const moved = Object.entries({ ...now.dependencies, ...now.peers })
    .filter(
      ([name, address]) =>
        beforeDependencies[name] !== undefined &&
        beforeDependencies[name] !== address,
    )
    .map(([name]) => name)
  const causes: [ReleaseException['rule'], string | false][] = [
    ['E1', moved.length > 0 && `${moved.join(', ')} moved`],
    [
      'E2',
      now.releaseArgsHash !== before.releaseArgsHash &&
        'a release argument changed',
    ],
    [
      'E3',
      (now.saltNumber !== before.saltNumber ||
        now.chainSaltNumber !== before.chainSaltNumber) &&
        'its salt was raised',
    ],
  ]
  const found = causes.filter(([, cause]) => cause !== false)
  return (
    found.length > 0
      ? found
      : [['derivation', 'the deployer, the factory or the prefix changed']]
  ).map(([rule, cause]) => ({
    instance,
    ...(chain === undefined ? {} : { chain }),
    rule: rule as ReleaseException['rule'],
    cause: cause as string,
  }))
}

/** Which instances moved without a code change, and why */
function exceptionsSince(
  previous: AddressesFile,
  production: AddressesFile['production'],
): ReleaseException[] {
  return Object.entries(production).flatMap(([name, now]) => {
    const before = previous.production[name]
    if (!before) return []
    const chains = Array.from(
      new Set([...Object.keys(before.chains), ...Object.keys(now.chains)]),
    )
    return [
      ...exceptionsOf(name, undefined, before, now, previous.version),
      ...chains.flatMap((chain) =>
        exceptionsOf(
          name,
          chain,
          before.chains[chain] ?? before,
          now.chains[chain] ?? now,
          previous.version,
        ),
      ),
    ]
  })
}

/** Throws unless this can be the account that deploys every instance */
export function assertDeployer(deployer: string): void {
  if (!isAddress(deployer) || deployer === zeroAddress) {
    throw new Error(
      `The deployer must be the address that deploys every instance, not ${deployer}`,
    )
  }
}

/**
 * The version each contract carries in this release: the one it had if its
 * bytes did not change, else this release's.
 */
export function codeVersions(
  config: ReleaseConfig,
  placeholderCodeHashes: Record<string, Hex>,
  version: string,
  previous?: AddressesFile,
): Record<string, string> {
  const records = Object.values(previous?.production ?? {})
  return Object.fromEntries(
    Object.values(config.production).map(({ contract }) => {
      const before = records.find((record) => record.contract === contract)
      const unchanged =
        before?.placeholderCodeHash === placeholderCodeHashes[contract]
      return [contract, before && unchanged ? before.codeVersion : version]
    }),
  )
}

/** Every address of the release, and what moved since the previous one */
export function deriveRelease(input: DeriveInput): AddressesFile {
  const { config, salts, previous } = input
  validateConfig(config, salts)
  assertDeployer(input.deployer)

  const addresses: Record<string, Address> = {}
  const derived: AddressesFile['production'] = {}
  for (const name of instanceOrder(config)) {
    const record = deriveRecord(input, name, undefined, addresses)
    const chains = chainsOf(config, salts, name)
      .map((chain) => [chain, deriveRecord(input, name, chain, addresses)])
      .filter(
        ([, onChain]) =>
          (onChain as InstanceRecord).identity !== record.identity,
      )
    addresses[name] = record.address
    derived[name] = { ...record, chains: Object.fromEntries(chains) }
  }
  for (const [name, record] of Object.entries(derived)) {
    for (const [chain, variant] of [
      [undefined, record] as const,
      ...Object.entries(record.chains),
    ]) {
      const peers = peerReferences(argsOn(config.production[name], chain))
      if (peers.length) {
        variant.peers = Object.fromEntries(
          peers.map((peer) => [peer, addresses[peer]]),
        )
      }
    }
  }
  const production = Object.fromEntries(
    Object.keys(config.production).map((name) => [name, derived[name]]),
  )

  return {
    schema: 1,
    version: input.version,
    previousVersion: previous?.version ?? null,
    deployer: input.deployer,
    createx: CREATEX.address,
    vanityPrefix: input.prefix ?? VANITY_PREFIX,
    production,
    exceptions: previous ? exceptionsSince(previous, production) : [],
  }
}
