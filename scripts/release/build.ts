/**
 * Builds a release from unstamped source: writes each contract's version,
 * fixes every address, and writes every release asset into dist/.
 *
 * Usage:
 *   yarn release:build --version <x.y.z> --commit <sha> --deployer <address> \
 *     [--previous <addresses.json of the previous release>] [--summary <file>]
 *     [--svm-program-ids <original SVM program-ids.json>] [--svm-sha256 <hash>]
 *     [--svm-evidence-dir <workflow candidate directory>]
 *
 * It changes the working tree: the contracts get their versions and
 * release/addresses.json is written. That tree is what `deploy/v<version>`
 * tags. Running it again from the same commit, with the same previous
 * release, gives the same bytes; reproduce.yml relies on that.
 */
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { isDeepStrictEqual } from 'node:util'
import { parseArgs } from 'util'
import {
  concat,
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  type Abi,
  type Address,
  type Hex,
  zeroAddress,
} from 'viem'
import { constructorInputs, encodeArgs, resolveArgs } from './args'
import {
  argsOn,
  contractName,
  deployInputs,
  entriesOf,
  integer,
  peerReferences,
  references,
  sourcePath,
  TRON_CHAIN_ID,
  type Args,
  type InstanceConfig,
  type ReleaseConfig,
  type SaltsConfig,
} from './config'
import {
  assertDeployer,
  codeVersions,
  CREATEX,
  create3ProxyAddress,
  DERIVATION_DOMAIN,
  deriveRelease,
  guardedSalt,
  TRON_CREATE2,
  type AddressesFile,
  type ContractBuild,
} from './derive'
import {
  LAYERZERO_POLICY,
  layerZeroTargets,
  MissingLayerZeroPolicyError,
  parseLayerZeroConfig,
  resolveLayerZeroPolicy,
} from './layerzero-policy'
import { pinCommitments, verifyPinCommitments } from './pin-ledger'
import {
  fixedTronMailbox,
  parseProtocolPins,
  pinGroup,
  pinnedInputs,
  PROTOCOL_PINS,
  resolveProtocolPins,
  type ProtocolPins,
} from './protocol-pins'
import { topologyProblems, validateConfig } from './rules'
import {
  downloadProgramIds,
  RESOLVED_INSTANCES,
  resolveSvm,
  SVM_PROGRAM_IDS,
  type SvmProvenance,
} from './svm'
import { planSvmReadiness, type SvmReadinessCheck } from './svm-readiness-plan'
import {
  PLACEHOLDER_VERSION,
  readVersion,
  SEMVER_REGEX,
  writeVersion,
} from './versions'

/**
 * The compiler and the settings that decide the bytecode. foundry.toml sets
 * them; the build refuses artifacts made with anything else, because a
 * silent change here would move every address.
 */
const COMPILER = {
  version: '0.8.27+commit.40a35a09',
  settings: {
    optimizer: { enabled: true, runs: 1000000 },
    viaIR: true,
    evmVersion: 'paris',
    metadata: { bytecodeHash: 'none', appendCBOR: false },
  },
}

const REPOSITORY = 'eco/eco-routes'

const MANIFEST = 'release-manifest.json'
const CHECKSUMS = 'SHA256SUMS'
const TOPOLOGY = 'topology.json'
const SERVICE_ADDRESSES = 'service-addresses.json'
const WIRING = 'wiring.json'

interface Artifact {
  abi: Abi
  bytecode: { object: Hex; linkReferences: Record<string, unknown> }
  deployedBytecode: {
    object: Hex
    linkReferences: Record<string, unknown>
    immutableReferences?: Record<string, unknown>
  }
  methodIdentifiers: Record<string, string>
  storageLayout?: unknown
  metadata: {
    compiler: { version: string }
    settings: Record<string, unknown> & { libraries?: Record<string, unknown> }
  }
}

interface Manifest {
  schema: 1
  version: string
  previousVersion: string | null
  source: { repository: string; commit: string; deployTag: string }
  toolchain: { solc: string; foundry: string; yarnLockSha256: string | null }
  compiler: typeof COMPILER.settings
  derivation: { domain: string; vanityPrefix: string }
  factories: { createx: typeof CREATEX; tronCreate2?: typeof TRON_CREATE2 }
  deployer: string
  svm?: SvmProvenance & { readiness: SvmReadinessCheck[] }
  contracts: Record<
    string,
    {
      sourceName: string
      codeVersion: string
      placeholderCodeHash: Hex
      creationCodeHash: Hex
    }
  >
  assets: Record<string, string>
}

export interface BuildOptions {
  rootDir: string
  version: string
  /** The commit of the unstamped source this release is built from */
  commit: string
  /** The account that will deploy every instance */
  deployer: Address
  previous?: AddressesFile
  svmProgramIds?: Buffer
  svmSha256?: string
  svmEvidenceDir?: string
  /** Defaults to dist/ under rootDir */
  outDir?: string
  prefix?: string
}

const sha256 = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex')

function checkSvmDigest(bytes: Buffer, expected: string): Buffer {
  if (sha256(bytes) !== expected) {
    throw new Error('Solana program IDs do not match the pinned SHA-256')
  }

  return bytes
}

const json = (value: unknown): string => JSON.stringify(value, null, 2) + '\n'

type Topology = Record<string, { name: string; instances: string[] }>

/** Fails unless the hand-edited member lists and domain tables agree with the topology */
function assertTopology(instancesSource: string, topology: Topology): void {
  const problems = topologyProblems(JSON.parse(instancesSource), topology)

  if (problems.length === 0) return

  throw new Error(
    `release/instances.json disagrees with ${TOPOLOGY}:\n- ${problems.join('\n- ')}`,
  )
}

function readTopology(source: string, config: ReleaseConfig): Topology {
  const topology: unknown = JSON.parse(source)

  if (!topology || typeof topology !== 'object' || Array.isArray(topology)) {
    throw new Error(`${TOPOLOGY}: expected a map of chain IDs to named chains`)
  }

  const chains = Object.entries(topology)

  if (chains.length === 0) throw new Error(`${TOPOLOGY}: no chains listed`)

  for (const [chain, entry] of chains) {
    const label = `${TOPOLOGY}: chain ${chain}`

    const { name, instances } = entry ?? {}
    if (
      !/^[1-9]\d*$/.test(chain) ||
      typeof name !== 'string' ||
      !name.trim() ||
      !Array.isArray(instances) ||
      !instances.length
    ) {
      throw new Error(
        `${label}: expected a chain ID, name and nonempty instance list`,
      )
    }

    const members = new Set<string>()

    for (const name of instances) {
      if (
        typeof name !== 'string' ||
        !Object.prototype.hasOwnProperty.call(config.production, name)
      ) {
        throw new Error(`${label}: unknown instance ${String(name)}`)
      }

      if (Boolean(config.production[name].tvm) !== (chain === TRON_CHAIN_ID)) {
        throw new Error(`${label}: ${name} targets the wrong VM`)
      }
      if (members.has(name))
        throw new Error(`${label}: duplicate instance ${name}`)
      members.add(name)
    }

    for (const name of members) {
      const instance = config.production[name]
      const args = argsOn(instance, chain)
      const missing = [...references(args), ...peerReferences(args)].find(
        (dependency) =>
          config.production[dependency].tvm === instance.tvm
            ? !members.has(dependency)
            : !chains.some(
                ([, target]) =>
                  Array.isArray(target?.instances) &&
                  target.instances.includes(dependency),
              ),
      )

      if (missing) throw new Error(`${label}: ${name} requires ${missing}`)
    }
  }

  return topology as Topology
}

/** An instance's record on one chain: its own entry there, else the default */
function recordOn(addresses: AddressesFile, name: string, chain: string) {
  const record = addresses.production[name]

  return record.chains[chain] ?? record
}

function serviceAddresses(topology: Topology, addresses: AddressesFile) {
  return {
    schema: 1,
    version: addresses.version,
    chains: Object.fromEntries(
      Object.entries(topology).map(([chain, { instances }]) => [
        chain,
        Object.fromEntries(
          instances.map((name) => [
            name,
            recordOn(addresses, name, chain).address,
          ]),
        ),
      ]),
    ),
  }
}

/**
 * The Portal and what its constructor creates, at the Portal's CREATE nonce.
 * Vault before Executor: `IntentSource(address(new Vault()), …)` is
 * evaluated before `Inbox`'s `executor = new Executor()`.
 * test/release/PortalCreates.t.sol pins this order and the vault address
 * formula. Each one's only immutable is its creator, the Portal.
 */
export const PORTAL = 'contracts/Portal.sol:Portal'
export const PORTAL_CREATES = {
  vaultImplementation: {
    nonce: 1n,
    contract: 'contracts/vault/Vault.sol:Vault',
  },
  executor: { nonce: 2n, contract: 'contracts/Executor.sol:Executor' },
} as const
type PortalCreation = keyof typeof PORTAL_CREATES
const PORTAL_CREATIONS = Object.keys(PORTAL_CREATES) as PortalCreation[]
/** Every intent's vault is this proxy, CREATE2'd by the Portal with the intent hash as salt */
const VAULT_PROXY = 'contracts/vault/Proxy.sol:Proxy'

/** Executes each release init code; see the script */
const RUNTIME_CODE_SCRIPT = path.join(__dirname, 'RuntimeCode.s.sol')
const BYTES32 = /^0x[0-9a-f]{64}$/

/** Compiler creation code and offline constructor results used to write wiring. */
interface Executed {
  /** Creation code of `VAULT_PROXY`, when the release has a Portal */
  vaultProxyCreationCode?: Hex
  /** Chain ID → instance → hash of the runtime code its init code leaves */
  runtimeCodeHashes: Record<string, Record<string, Hex>>
  /** Chain ID → what that chain's Portal creates → hash of its runtime code */
  creationCodeHashes: Record<string, Partial<Record<PortalCreation, Hex>>>
}

/** One constructor whose args can be resolved without deployment inputs. */
interface CodeSlot {
  chain: string
  name: string
  args: Args
  transmitter: Address
  endpoint: Address
}

interface CodeRun {
  slot: CodeSlot
  creator: Address
  deployed: Address
  create2Salt: Hex
  create3: boolean
  initCode: Hex
  dependencies: Address[]
  transmitter: Address
  localDomain: number
  endpoint: Address
  children: Address[]
}

function constructorPlan(
  instance: InstanceConfig,
  pins: ProtocolPins,
  chain: string,
  name: string,
): { args: Args; inputs: Args } {
  const args = argsOn(instance, chain)
  const inputs = pinnedInputs(pins, chain, name)

  for (const [key, pin] of Object.entries(inputs)) {
    const written = args[key]
    if (
      written !== undefined &&
      written !== `$${key}` &&
      (typeof written === 'string' && typeof pin === 'string'
        ? written.toLowerCase() !== pin.toLowerCase()
        : !isDeepStrictEqual(written, pin))
    ) {
      throw new Error(
        `${name} on chain ${chain}: ${key} disagrees with its release pin`,
      )
    }
  }

  for (const key of instance.deployArgs ?? []) args[key] = `$${key}`

  const resolved = { ...args, ...inputs }
  const deferred = deployInputs(resolved).filter(
    (input) => !(instance.tvm && input === 'deployer'),
  )

  if (deferred.length > 0) {
    throw new Error(
      `${name} on chain ${chain}: no release value for ${deferred.join(', ')}`,
    )
  }

  return { args: resolved, inputs }
}

/** Shared EVM addresses commit every hosted chain's release-owned constructor inputs. */
function constructorPinsOf(
  config: ReleaseConfig,
  topology: Topology,
  pins: ProtocolPins,
): Record<string, Record<string, Args>> {
  const byInstance: Record<string, Record<string, Args>> = {}
  for (const [chain, { instances }] of Object.entries(topology)) {
    for (const name of instances) {
      const instance = config.production[name]
      const { inputs } = constructorPlan(instance, pins, chain, name)

      if (!instance.tvm && Object.keys(inputs).length > 0) {
        ;(byInstance[name] ??= {})[chain] = inputs
      }
    }
  }

  return byInstance
}

/** Tron CREATE2 commits the complete native init code. EVM CREATE3 retains the shared identity. */
function bindLayerZero(
  config: ReleaseConfig,
  topology: Topology,
  pins: ProtocolPins,
): ReleaseConfig {
  for (const [chain, { eid, remotes }] of Object.entries(
    layerZeroTargets(config, topology),
  )) {
    const policy = pins.chains[chain]?.layerzero
    if (!policy || (eid !== undefined && policy.eid !== eid)) {
      throw new Error(
        `${PROTOCOL_PINS}: missing or mismatched LayerZero policy on ${chain}`,
      )
    }

    parseLayerZeroConfig(policy.lzConfig, remotes.length)
  }

  const instance = config.production.LayerZeroProverTron
  const policy = pins.chains[TRON_CHAIN_ID]?.layerzero
  if (!instance || !policy) return config

  for (const key of ['endpoint', 'lzConfig']) {
    if (instance.args[key] !== undefined) {
      throw new Error(
        `LayerZeroProverTron: ${key} is owned by the LayerZero policy`,
      )
    }
  }

  return {
    ...config,
    production: {
      ...config.production,
      LayerZeroProverTron: {
        ...instance,
        args: {
          ...instance.args,
          endpoint: policy.endpoint,
          lzConfig: policy.lzConfig,
        },
      },
    },
  }
}

/** Every instance's address on one chain, as `@Name` resolves there */
function addressesOn(
  config: ReleaseConfig,
  addresses: AddressesFile,
  chain: string,
): Record<string, Address> {
  return Object.fromEntries(
    Object.keys(config.production).map((name) => [
      name,
      recordOn(addresses, name, chain).address,
    ]),
  )
}

/**
 * What each chain's released contracts are wired to, for integrators who pin
 * them: every constructor argument as the deployment passes it, with each
 * reference resolved to the address on that chain. A `$name` value remains
 * only for inputs that deployment owns. Also includes the runtime hashes
 * the release can derive offline and the contracts each Portal creates.
 */
function wiring(
  config: ReleaseConfig,
  topology: Topology,
  addresses: AddressesFile,
  abis: Record<string, Abi>,
  pins: ProtocolPins,
  executed: Executed,
) {
  return {
    schema: 1,
    version: addresses.version,
    chains: Object.fromEntries(
      Object.entries(topology).map(([chain, { name, instances }]) => [
        chain,
        {
          name,
          contracts: wireChain(
            config,
            addresses,
            abis,
            pins,
            executed,
            chain,
            instances,
          ),
        },
      ]),
    ),
    ...(executed.vaultProxyCreationCode && {
      vaultProxyCreationCode: executed.vaultProxyCreationCode,
    }),
  }
}

/** One chain's contracts, each with the constructor arguments it is deployed with there */
function wireChain(
  config: ReleaseConfig,
  addresses: AddressesFile,
  abis: Record<string, Abi>,
  pins: ProtocolPins,
  executed: Executed,
  chain: string,
  instances: string[],
) {
  const onChain = addressesOn(config, addresses, chain)

  return Object.fromEntries(
    instances.map((name) => {
      const instance = config.production[name]
      const { address, codeVersion } = recordOn(addresses, name, chain)
      const runtimeCodeHash = executed.runtimeCodeHashes[chain]?.[name]
      const { args } = constructorPlan(instance, pins, chain, name)
      const constructor = resolveArgs(
        constructorInputs(abis[instance.contract]),
        args,
        {
          addresses: onChain,
          self: address,
          chainId: Number(chain),
          ...(instance.tvm && { inputs: { deployer: addresses.deployer } }),
        },
      )

      return [
        name,
        {
          contract: instance.contract,
          codeVersion,
          address,
          ...(runtimeCodeHash && { runtimeCodeHash }),
          constructor,
          ...(isEvmPortal(instance) &&
            portalCreations(address, executed, chain)),
        },
      ]
    }),
  )
}

function isEvmPortal(instance: ReleaseConfig['production'][string]): boolean {
  return instance.contract === PORTAL && !instance.tvm
}

/** What a Portal at `portal` creates, and where it puts each intent's vault */
function portalCreations(portal: Address, executed: Executed, chain: string) {
  const { vaultProxyCreationCode } = executed

  if (!vaultProxyCreationCode) {
    throw new Error(`${PORTAL} is released without ${VAULT_PROXY}`)
  }

  const creates = Object.fromEntries(
    PORTAL_CREATIONS.map((creation) => [
      creation,
      {
        address: getContractAddress({
          from: portal,
          nonce: PORTAL_CREATES[creation].nonce,
        }),
        runtimeCodeHash: executed.creationCodeHashes[chain]?.[creation],
      },
    ]),
  ) as Record<PortalCreation, { address: Address; runtimeCodeHash?: Hex }>

  return {
    creates,
    // A vault is CREATE2(deployer, salt: intent hash, initCodeHash)
    vaults: {
      deployer: portal,
      initCodeHash: keccak256(
        concat([
          vaultProxyCreationCode,
          encodeAbiParameters(
            [{ type: 'address' }],
            [creates.vaultImplementation.address],
          ),
        ]),
      ),
    },
  }
}

function fixedCode(
  config: ReleaseConfig,
  topology: Topology,
  pins: ProtocolPins,
): CodeSlot[] {
  return Object.entries(topology).flatMap(([chain, { instances }]) =>
    instances.flatMap((name) => {
      const instance = config.production[name]
      if (instance.tvm) return []

      const { args } = constructorPlan(instance, pins, chain, name)
      const protocol = pins.chains[chain]
      const group = pinGroup(name)

      return [
        {
          chain,
          name,
          args,
          transmitter:
            group === 'cctp' ? protocol.cctp!.messageTransmitter : zeroAddress,
          endpoint:
            group === 'layerzero' ? protocol.layerzero!.endpoint : zeroAddress,
        },
      ]
    }),
  )
}

const instanceKey = (chain: string, name: string): string => `${chain} ${name}`
const creationKey = (chain: string, creation: string): string =>
  `${chain} Portal creates ${creation}`

function hashesOf(executed: Executed): Map<string, Hex> {
  const hashes = new Map<string, Hex>()

  for (const [chain, byName] of Object.entries(executed.runtimeCodeHashes)) {
    for (const [name, hash] of Object.entries(byName)) {
      hashes.set(instanceKey(chain, name), hash)
    }
  }
  for (const [chain, byCreation] of Object.entries(
    executed.creationCodeHashes,
  )) {
    for (const [creation, hash] of Object.entries(byCreation)) {
      hashes.set(creationKey(chain, creation), hash)
    }
  }

  return hashes
}

/** Reject missing, extra, malformed, or false claims even with regenerated checksums. */
function assertExecuted(expected: Executed, published: Executed): void {
  const actualHashes = hashesOf(published)
  const expectedHashes = hashesOf(expected)
  const malformed = [...actualHashes].filter(
    ([, hash]) => typeof hash !== 'string' || !BYTES32.test(hash),
  )

  if (malformed.length > 0) {
    throw new Error(
      `${WIRING}: runtimeCodeHash is not a bytes32 for ${malformed.map(([key]) => key).join(', ')}`,
    )
  }

  if (
    actualHashes.size !== expectedHashes.size ||
    [...actualHashes.keys()].some((key) => !expectedHashes.has(key))
  ) {
    const expectedKeys = [...expectedHashes.keys()].sort()
    const actualKeys = [...actualHashes.keys()].sort()
    throw new Error(
      `${WIRING} has runtime code hashes for ${actualKeys.join(', ')}, but the release fixes ${expectedKeys.join(', ')}`,
    )
  }

  for (const [key, hash] of expectedHashes) {
    if (actualHashes.get(key) !== hash) {
      throw new Error(
        `${WIRING}: runtimeCodeHash does not follow from the release for ${key}`,
      )
    }
  }
}

/** Hash each constructor and, for Portal, the children created in that same run. */
function executeFixedCode(
  slots: CodeSlot[],
  config: ReleaseConfig,
  addresses: AddressesFile,
  artifacts: Record<string, Artifact>,
): Pick<Executed, 'runtimeCodeHashes' | 'creationCodeHashes'> {
  const runs = slots.map((slot) =>
    instanceRun(config, addresses, artifacts, slot),
  )
  const hashes = runtimeCodeScript(runs)
  const executed: Pick<Executed, 'runtimeCodeHashes' | 'creationCodeHashes'> = {
    runtimeCodeHashes: {},
    creationCodeHashes: {},
  }

  let next = 0
  for (const {
    slot: { chain, name },
    children,
  } of runs) {
    const chainHashes = (executed.runtimeCodeHashes[chain] ??= {})
    chainHashes[name] = hashes[next++]

    if (children.length) {
      executed.creationCodeHashes[chain] = Object.fromEntries(
        PORTAL_CREATIONS.map((creation) => [creation, hashes[next++]]),
      )
    }
  }

  return executed
}

/** Run only the trusted script in an isolated offline Forge project. */
function runtimeCodeScript(runs: CodeRun[]): Hex[] {
  if (runs.length === 0) return []

  const solc = findSolc()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-runtime-code-'))
  const input = path.join(dir, 'input.bin')
  const script = path.join(dir, path.basename(RUNTIME_CODE_SCRIPT))

  try {
    fs.copyFileSync(RUNTIME_CODE_SCRIPT, script)
    fs.writeFileSync(
      path.join(dir, 'foundry.toml'),
      '[profile.default]\nevm_version = "paris"\nffi = false\n' +
        'fs_permissions = [{ access = "read", path = "./input.bin" }]\n',
    )
    fs.writeFileSync(input, Buffer.from(encodeRuns(runs).slice(2), 'hex'))
    const output = run(
      'forge',
      [
        'script',
        `${script}:RuntimeCode`,
        '--root',
        dir,
        '--use',
        solc,
        '--offline',
        '--threads',
        '2',
        '--json',
      ],
      {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          XDG_CONFIG_HOME: dir,
          RUNTIME_CODE_INPUT: input,
        },
      },
    )
    const hashes = (scriptReturns(output).match(/0x[0-9a-f]{64}/g) ??
      []) as Hex[]

    const count = runs.reduce(
      (total, { children }) => total + 1 + children.length,
      0,
    )
    if (hashes.length !== count) {
      throw new Error(
        `${path.basename(RUNTIME_CODE_SCRIPT)} returned ${hashes.length} hashes for ${count} deployed contracts`,
      )
    }

    return hashes
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** `abi.encode(Run[])` for `RUNTIME_CODE_SCRIPT` */
function encodeRuns(runs: CodeRun[]): Hex {
  return encodeAbiParameters(
    [
      {
        type: 'tuple[]',
        components: [
          { type: 'uint256', name: 'chainId' },
          { type: 'address', name: 'creator' },
          { type: 'address', name: 'deployed' },
          { type: 'bytes32', name: 'create2Salt' },
          { type: 'bool', name: 'create3' },
          { type: 'bytes', name: 'initCode' },
          { type: 'address[]', name: 'dependencies' },
          { type: 'address', name: 'transmitter' },
          { type: 'uint32', name: 'localDomain' },
          { type: 'address', name: 'endpoint' },
          { type: 'address[]', name: 'children' },
        ],
      },
    ],
    [runs.map(({ slot, ...run }) => ({ chainId: BigInt(slot.chain), ...run }))],
  )
}

/** The init code of one instance on one chain */
function instanceRun(
  config: ReleaseConfig,
  addresses: AddressesFile,
  artifacts: Record<string, Artifact>,
  slot: CodeSlot,
): CodeRun {
  const { chain, name, args, transmitter, endpoint } = slot
  const instance = config.production[name]
  const record = recordOn(addresses, name, chain)
  const { abi, bytecode } = artifacts[instance.contract]
  const initCode = concat([
    bytecode.object,
    encodeArgs(constructorInputs(abi), args, {
      addresses: addressesOn(config, addresses, chain),
      self: record.address,
      chainId: Number(chain),
    }),
  ])

  // CREATE3 addresses do not commit to constructor bytecode.
  if (
    record.kind === 'create2' &&
    keccak256(initCode) !== record.initCodeHash
  ) {
    throw new Error(
      `${name} on chain ${chain}: the init code to run is not the one its address commits to`,
    )
  }

  const salt = guardedSalt(addresses.deployer, record.salt)
  const create3 = record.kind === 'create3'
  const group = pinGroup(name)

  return {
    slot,
    creator: create3 ? create3ProxyAddress(salt) : CREATEX.address,
    deployed: record.address,
    create2Salt: salt,
    create3,
    initCode,
    dependencies: references(args).map(
      (dependency) => recordOn(addresses, dependency, chain).address,
    ),
    transmitter,
    localDomain: group === 'cctp' ? cctpLocalDomain(chain, args) : 0,
    endpoint,
    children: isEvmPortal(instance)
      ? PORTAL_CREATIONS.map((creation) =>
          getContractAddress({
            from: record.address,
            nonce: PORTAL_CREATES[creation].nonce,
          }),
        )
      : [],
  }
}

/** Recover the local domain from the unfiltered table given to CCTPProver. */
function cctpLocalDomain(chain: string, args: Args): number {
  const domains = entriesOf(args.domainConfig).flatMap((entry) =>
    typeof entry === 'object' &&
    !Array.isArray(entry) &&
    integer(entry.chainId) === BigInt(chain)
      ? [integer(entry.domain)]
      : [],
  )
  const [domain] = domains

  if (
    domains.length !== 1 ||
    domain === undefined ||
    domain < 0n ||
    domain > 0xffffffffn
  ) {
    throw new Error(
      `CCTPProver on chain ${chain}: expected one uint32 local domain in domainConfig`,
    )
  }

  return Number(domain)
}

/** The `returns` of a `forge script --json` run, as forge prints them */
function scriptReturns(output: string): string {
  const result = output
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .find((line) => line.returns)

  if (!result) throw new Error('forge script printed no returns')

  return JSON.stringify(result.returns)
}

/** The executed values a published wiring.json carries, for `verifyDist` */
function executedOf(published: {
  vaultProxyCreationCode?: Hex
  chains: Record<
    string,
    {
      contracts: Record<
        string,
        {
          runtimeCodeHash?: Hex
          creates?: Record<string, { runtimeCodeHash?: Hex }>
        }
      >
    }
  >
}): Executed {
  const contractsOf = Object.entries(published.chains).map(
    ([chain, { contracts }]) => [chain, Object.entries(contracts)] as const,
  )

  return {
    vaultProxyCreationCode: published.vaultProxyCreationCode,
    runtimeCodeHashes: Object.fromEntries(
      contractsOf.map(([chain, contracts]) => [
        chain,
        Object.fromEntries(
          contracts.flatMap(([name, { runtimeCodeHash }]) =>
            runtimeCodeHash === undefined ? [] : [[name, runtimeCodeHash]],
          ),
        ),
      ]),
    ),
    creationCodeHashes: Object.fromEntries(
      contractsOf.flatMap(([chain, contracts]) =>
        contracts.flatMap(([, { creates }]) =>
          creates
            ? [
                [
                  chain,
                  Object.fromEntries(
                    Object.entries(creates).flatMap(
                      ([creation, { runtimeCodeHash }]) =>
                        runtimeCodeHash === undefined
                          ? []
                          : [[creation, runtimeCodeHash]],
                    ),
                  ),
                ],
              ]
            : [],
        ),
      ),
    ),
  }
}

function factories(config: ReleaseConfig): Manifest['factories'] {
  return {
    createx: CREATEX,
    ...(Object.values(config.production).some(({ tvm }) => tvm)
      ? { tronCreate2: TRON_CREATE2 }
      : {}),
  }
}

function run(
  command: string,
  args: string[],
  options: { cwd: string; input?: string; env?: typeof process.env },
): string {
  return execFileSync(command, args, {
    ...options,
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    stdio: ['pipe', 'pipe', 'inherit'],
  })
}

function forgeBuild(rootDir: string): void {
  run(
    'forge',
    [
      'build',
      '--root',
      rootDir,
      // Tests and scripts are not released and take most of the build time
      '--skip',
      'test',
      '--skip',
      'script',
      '--extra-output',
      'storageLayout',
    ],
    { cwd: rootDir },
  )
}

function readArtifact(rootDir: string, contract: string): Artifact {
  const file = path.join(
    rootDir,
    'out',
    path.basename(sourcePath(contract)),
    `${contractName(contract)}.json`,
  )
  const artifact: Artifact = JSON.parse(fs.readFileSync(file, 'utf8'))
  const { compiler, settings } = artifact.metadata
  const used = Object.fromEntries(
    Object.keys(COMPILER.settings).map((key) => [key, settings[key]]),
  )
  if (
    compiler.version !== COMPILER.version ||
    JSON.stringify(used) !== JSON.stringify(COMPILER.settings)
  ) {
    throw new Error(
      `${contract} was compiled with solc ${compiler.version} and ${JSON.stringify(used)}. ` +
        `A release needs solc ${COMPILER.version} and ${JSON.stringify(COMPILER.settings)}; changing the compiler settings moves every address`,
    )
  }
  const links = [
    artifact.bytecode.linkReferences,
    artifact.deployedBytecode.linkReferences,
    settings.libraries ?? {},
  ]
  if (links.some((references) => Object.keys(references).length > 0)) {
    throw new Error(
      `${contract} needs a linked library. Its bytes would then depend on that library's address, which the address derivation does not cover`,
    )
  }
  return artifact
}

/** The solc that forge installed, for compiling without forge */
function findSolc(): string {
  const version = COMPILER.version.split('+')[0]
  const home = os.homedir()
  const candidates = [
    path.join(home, '.svm'),
    path.join(home, 'Library', 'Application Support', 'svm'),
    path.join(
      process.env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'),
      'svm',
    ),
  ].map((directory) => path.join(directory, version, `solc-${version}`))
  const found = candidates.find((candidate) => fs.existsSync(candidate))
  if (!found) {
    throw new Error(
      `solc ${version} is in none of ${candidates.join(', ')}. forge installs it on its first build`,
    )
  }
  return found
}

/**
 * The input an explorer needs to verify the contract, as forge would submit
 * it. Compiled here with solc alone, it must give the artifact's bytes.
 */
function standardJsonInput(
  rootDir: string,
  contract: string,
  artifact: Artifact,
): string {
  const input = run(
    'forge',
    [
      'verify-contract',
      '--root',
      rootDir,
      '--show-standard-json-input',
      '0x0000000000000000000000000000000000000000',
      contract,
    ],
    { cwd: rootDir },
  )
  const output = JSON.parse(
    run(findSolc(), ['--standard-json'], { cwd: rootDir, input }),
  )
  const compiled: string | undefined =
    output.contracts?.[sourcePath(contract)]?.[contractName(contract)]?.evm
      ?.bytecode?.object
  if (`0x${compiled}` !== artifact.bytecode.object) {
    throw new Error(
      `${contract}: its standard JSON input does not compile to the released bytes, so an explorer could not verify it`,
    )
  }
  return input
}

/** Derive Proxy init code without a checkout or trusting bytes from wiring. */
function releasedVaultProxy(input: string, portal: Artifact): Hex {
  const standardJson = JSON.parse(input)
  standardJson.settings.outputSelection = Object.fromEntries(
    [PORTAL, VAULT_PROXY].map((contract) => [
      sourcePath(contract),
      { [contractName(contract)]: ['evm.bytecode.object'] },
    ]),
  )
  const output = JSON.parse(
    run(findSolc(), ['--standard-json', '--no-import-callback'], {
      cwd: os.tmpdir(),
      input: JSON.stringify(standardJson),
    }),
  )
  const bytecode = (contract: string): string | undefined =>
    output.contracts?.[sourcePath(contract)]?.[contractName(contract)]?.evm
      ?.bytecode?.object
  const proxy = bytecode(VAULT_PROXY)

  if (`0x${bytecode(PORTAL)}` !== portal.bytecode.object || !proxy) {
    throw new Error(
      'Portal.standard-json-input.json does not compile to the released Portal and vault proxy',
    )
  }

  return `0x${proxy}`
}

/** One line per instance and per chain that has or had its own address */
export function summarize(
  addresses: AddressesFile,
  previous?: AddressesFile,
): string {
  const rows = Object.entries(addresses.production).flatMap(
    ([name, record]) => {
      const before = previous?.production[name]
      // A chain that lost its own arguments moved to the address of the others
      const chains = Array.from(
        new Set([
          ...Object.keys(record.chains),
          ...Object.keys(before?.chains ?? {}),
        ]),
      )
      return [undefined, ...chains].map((chain) => {
        const label = chain === undefined ? name : `${name} on chain ${chain}`
        const now =
          chain === undefined ? record : (record.chains[chain] ?? record)
        const was =
          chain === undefined ? before : (before?.chains[chain] ?? before)
        const causes = addresses.exceptions
          .filter(
            (exception) =>
              exception.instance === name && exception.chain === chain,
          )
          .map(({ rule, cause }) => `${rule}: ${cause}`)
        const change = !was
          ? 'new'
          : was.address === now.address
            ? 'unchanged'
            : `moved (${causes.join('; ') || 'its code changed'})`
        return `| ${label} | ${now.codeVersion} | \`${now.address}\` | ${change} |`
      })
    },
  )
  return [
    `## v${addresses.version}`,
    '',
    `Previous release: ${addresses.previousVersion ? `v${addresses.previousVersion}` : 'none, every instance is new'}`,
    '',
    '| Instance | Contract version | Address | Change |',
    '|---|---|---|---|',
    ...rows,
    '',
  ].join('\n')
}

/**
 * Checks the release asset set, rederives every address, and verifies the
 * resolved Solana peers using the original SVM bytes, not a release asset.
 * Runtime hashes are rederived offline. Authenticate the release before
 * evaluating the bytecode it carries; these checks do not prove provenance.
 */
export function verifyDist(
  outDir: string,
  prefix?: string,
  svmProgramIds?: Buffer,
): void {
  verifyDistWithRuntime(outDir, prefix, svmProgramIds)
}

function verifyDistWithRuntime(
  outDir: string,
  prefix?: string,
  svmProgramIds?: Buffer,
  built?: Executed,
): void {
  const read = (file: string): string =>
    fs.readFileSync(path.join(outDir, file), 'utf8')
  const files = fs.readdirSync(outDir).sort()
  if (files.includes(SVM_PROGRAM_IDS)) {
    throw new Error(`${SVM_PROGRAM_IDS} is not an EVM release asset`)
  }

  const sums = Object.fromEntries(
    read(CHECKSUMS)
      .trim()
      .split('\n')
      .map((line) => line.split('  ').reverse()),
  )
  const manifest: Manifest = JSON.parse(read(MANIFEST))
  const listed = (names: Record<string, string>, except: string[]): void => {
    const expected = files.filter((file) => !except.includes(file))
    if (
      JSON.stringify(Object.keys(names).sort()) !== JSON.stringify(expected)
    ) {
      throw new Error(
        `The release has ${expected.join(', ')} but lists ${Object.keys(names).sort().join(', ')}`,
      )
    }
    for (const file of expected) {
      if (names[file] !== sha256(fs.readFileSync(path.join(outDir, file)))) {
        throw new Error(`${file} does not have the hash the release lists`)
      }
    }
  }
  listed(sums, [CHECKSUMS])
  listed(manifest.assets, [CHECKSUMS, MANIFEST])

  const addresses: AddressesFile = JSON.parse(read('addresses.json'))
  const { config: svmConfig, svm } = resolveSvm(
    JSON.parse(read('instances.json')),
    (version) => {
      if (manifest.svm?.version !== version) {
        throw new Error(
          `${MANIFEST} does not pin the configured Solana version`,
        )
      }

      return checkSvmDigest(
        svmProgramIds ?? downloadProgramIds(version),
        manifest.svm.programIdsSha256,
      )
    },
  )
  const names = Object.values(svmConfig.production).map(({ contract }) =>
    contractName(contract),
  )
  const missing = [
    ...names.flatMap((name) => [
      `${name}.abi.json`,
      `${name}.artifact.json`,
      `${name}.standard-json-input.json`,
    ]),
    ...(svmConfig.interfaces ?? []).map(
      (contract) => `${contractName(contract)}.abi.json`,
    ),
    'salts.json',
    TOPOLOGY,
    PROTOCOL_PINS,
    SERVICE_ADDRESSES,
    WIRING,
  ].filter((file) => !files.includes(file))
  if (missing.length > 0) {
    throw new Error(`The release lacks ${missing.join(', ')}`)
  }
  const topology = readTopology(read(TOPOLOGY), svmConfig)
  assertTopology(read('instances.json'), topology)
  const publishedPins = read(PROTOCOL_PINS)
  const pins = parseProtocolPins(JSON.parse(publishedPins), topology)

  if (publishedPins !== json(pins)) {
    throw new Error(`${PROTOCOL_PINS} is not canonical`)
  }

  const config = bindLayerZero(svmConfig, topology, pins)
  if (
    (svm || config !== svmConfig) &&
    read(RESOLVED_INSTANCES) !== json(config)
  ) {
    throw new Error(
      `${RESOLVED_INSTANCES} does not match the release pins and Solana peer inputs`,
    )
  }
  if (
    JSON.stringify(manifest.factories) !== JSON.stringify(factories(config))
  ) {
    throw new Error(`${MANIFEST} does not list the release's factories`)
  }

  for (const field of ['version', 'previousVersion', 'deployer'] as const) {
    if (manifest[field] !== addresses[field]) {
      throw new Error(`${MANIFEST} and addresses.json disagree on ${field}`)
    }
  }

  const artifacts: Record<string, Artifact> = {}
  const contracts: Record<string, ContractBuild> = Object.fromEntries(
    Object.values(config.production).map(({ contract }) => {
      const name = contractName(contract)
      const artifact: Artifact & { contract: string; codeVersion: string } =
        JSON.parse(read(`${name}.artifact.json`))
      const listed = manifest.contracts[name]
      if (
        artifact.contract !== contract ||
        artifact.codeVersion !== listed?.codeVersion ||
        keccak256(artifact.bytecode.object) !== listed.creationCodeHash
      ) {
        throw new Error(
          `${name}.artifact.json is not the contract ${MANIFEST} lists`,
        )
      }
      if (read(`${name}.abi.json`) !== json(artifact.abi)) {
        throw new Error(`${name}.abi.json is not the ABI of its artifact`)
      }
      artifacts[contract] = artifact
      return [
        contract,
        {
          abi: artifact.abi,
          placeholderCodeHash: manifest.contracts[name].placeholderCodeHash,
          creationCode: artifact.bytecode.object,
          codeVersion: manifest.contracts[name].codeVersion,
        },
      ]
    }),
  )
  const derived = deriveRelease({
    config,
    constructorPins: constructorPinsOf(config, topology, pins),
    deployer: addresses.deployer,
    salts: JSON.parse(read('salts.json')),
    version: addresses.version,
    contracts,
    prefix,
  })
  // Historical metadata is checked separately from address derivation.
  const { pinCommitments: publishedCommitments, ...derivedFields } = addresses
  const expected = { ...derivedFields, previousVersion: null, exceptions: [] }
  if (JSON.stringify(derived) !== JSON.stringify(expected)) {
    throw new Error(
      'addresses.json does not follow from the other release assets',
    )
  }

  if (
    pins.chains[TRON_CHAIN_ID]?.hyperlane?.mailbox !==
    fixedTronMailbox(topology, config, addresses.deployer)
  ) {
    throw new Error(`${PROTOCOL_PINS} disagrees with HyperProverTron mailbox`)
  }

  const service = serviceAddresses(topology, addresses)
  verifyPinCommitments(publishedCommitments, service.chains, pins)
  if (read(SERVICE_ADDRESSES) !== json(service)) {
    throw new Error(
      `${SERVICE_ADDRESSES} does not follow from the release topology`,
    )
  }
  const abis = Object.fromEntries(
    Object.entries(contracts).map(([contract, { abi }]) => [contract, abi]),
  )
  const published = read(WIRING)
  const executed: Executed = built ?? {
    ...(artifacts[PORTAL] && {
      vaultProxyCreationCode: releasedVaultProxy(
        read('Portal.standard-json-input.json'),
        artifacts[PORTAL],
      ),
    }),
    ...executeFixedCode(
      fixedCode(config, topology, pins),
      config,
      addresses,
      artifacts,
    ),
  }
  assertExecuted(executed, executedOf(JSON.parse(published)))

  if (
    published !==
    json(wiring(config, topology, addresses, abis, pins, executed))
  ) {
    throw new Error(`${WIRING} does not follow from the other release assets`)
  }
  if (
    JSON.stringify(manifest.svm) !==
    JSON.stringify(
      svm && {
        ...svm.provenance,
        readiness: planSvmReadiness(
          config,
          service.chains,
          JSON.parse(svm.programIds.toString('utf8')),
        ),
      },
    )
  ) {
    throw new Error(
      `${MANIFEST} does not match the pinned Solana program IDs and peers`,
    )
  }
}

/** Stamps the tree, writes release/addresses.json and dist/, returns a summary */
export function buildRelease(options: BuildOptions): string {
  const { rootDir, version, previous } = options
  const outDir = options.outDir ?? path.join(rootDir, 'dist')
  const inRoot = (...parts: string[]): string => path.join(rootDir, ...parts)
  const instancesFile = fs.readFileSync(inRoot('release', 'instances.json'))
  const saltsFile = fs.readFileSync(inRoot('release', 'salts.json'))
  const topologyFile = fs.readFileSync(inRoot('release', TOPOLOGY))
  const { config: svmConfig, svm } = resolveSvm(
    JSON.parse(instancesFile.toString()),
    (svmVersion) => {
      const bytes = options.svmProgramIds ?? downloadProgramIds(svmVersion)

      return options.svmSha256 === undefined
        ? bytes
        : checkSvmDigest(bytes, options.svmSha256)
    },
  )
  const salts: SaltsConfig = JSON.parse(saltsFile.toString())

  if (!SEMVER_REGEX.test(version)) {
    throw new Error(`${version} is not a valid x.y.z version`)
  }
  const topology = readTopology(topologyFile.toString(), svmConfig)
  assertDeployer(options.deployer)
  validateConfig(svmConfig, salts)
  assertTopology(instancesFile.toString(), topology)
  const targets = layerZeroTargets(svmConfig, topology)
  const layerZero =
    Object.keys(targets).length === 0
      ? {}
      : resolveLayerZeroPolicy(
          JSON.parse(
            fs.readFileSync(inRoot('release', LAYERZERO_POLICY), 'utf8'),
          ),
          targets,
        )
  const pins = resolveProtocolPins(
    JSON.parse(fs.readFileSync(inRoot('release', PROTOCOL_PINS), 'utf8')),
    topology,
    fixedTronMailbox(topology, svmConfig, options.deployer),
    layerZero,
  )
  const config = bindLayerZero(svmConfig, topology, pins)
  const constructorPins = constructorPinsOf(config, topology, pins)

  const released = Array.from(
    new Set(Object.values(config.production).map(({ contract }) => contract)),
  )
  const names = [...released, ...(config.interfaces ?? [])].map(contractName)
  if (new Set(names).size !== names.length) {
    throw new Error(
      `Two released contracts share a name: ${names.join(', ')}. Assets are named after the contract`,
    )
  }
  for (const contract of released) {
    const stamped = readVersion(
      fs.readFileSync(inRoot(sourcePath(contract)), 'utf8'),
    )
    if (stamped !== PLACEHOLDER_VERSION) {
      throw new Error(
        `${sourcePath(contract)}: version() is ${stamped}, not the placeholder ${PLACEHOLDER_VERSION}. A release is built from unstamped source`,
      )
    }
  }

  forgeBuild(rootDir)
  const placeholderCodeHashes = Object.fromEntries(
    released.map((contract) => [
      contract,
      keccak256(readArtifact(rootDir, contract).bytecode.object),
    ]),
  )
  const versions = codeVersions(
    config,
    placeholderCodeHashes,
    version,
    previous,
  )
  for (const contract of released) {
    const file = inRoot(sourcePath(contract))
    fs.writeFileSync(
      file,
      writeVersion(fs.readFileSync(file, 'utf8'), versions[contract]),
    )
  }

  forgeBuild(rootDir)
  const artifacts = Object.fromEntries(
    released.map((contract) => [contract, readArtifact(rootDir, contract)]),
  )
  const addresses = deriveRelease({
    config,
    constructorPins,
    deployer: options.deployer,
    salts,
    version,
    previous,
    prefix: options.prefix,
    contracts: Object.fromEntries(
      released.map((contract) => [
        contract,
        {
          abi: artifacts[contract].abi,
          placeholderCodeHash: placeholderCodeHashes[contract],
          creationCode: artifacts[contract].bytecode.object,
          codeVersion: versions[contract],
        },
      ]),
    ),
  })
  const service = serviceAddresses(topology, addresses)
  addresses.pinCommitments = pinCommitments(
    previous?.pinCommitments,
    service.chains,
    pins,
  )
  fs.writeFileSync(inRoot('release', 'addresses.json'), json(addresses))
  const hasPortal = released.includes(PORTAL)
  const executed: Executed = {
    ...(hasPortal && {
      vaultProxyCreationCode: readArtifact(rootDir, VAULT_PROXY).bytecode
        .object,
    }),
    ...executeFixedCode(
      fixedCode(config, topology, pins),
      config,
      addresses,
      artifacts,
    ),
  }

  const assets: Record<string, string | Buffer> = {
    'addresses.json': json(addresses),
    'instances.json': instancesFile,
    'salts.json': saltsFile,
    [TOPOLOGY]: topologyFile,
    [PROTOCOL_PINS]: json(pins),
    [SERVICE_ADDRESSES]: json(service),
    [WIRING]: json(
      wiring(
        config,
        topology,
        addresses,
        Object.fromEntries(
          released.map((contract) => [contract, artifacts[contract].abi]),
        ),
        pins,
        executed,
      ),
    ),
    ...((svm || config !== svmConfig) && {
      [RESOLVED_INSTANCES]: json(config),
    }),
  }
  for (const contract of released) {
    const name = contractName(contract)
    const {
      abi,
      bytecode,
      deployedBytecode,
      methodIdentifiers,
      storageLayout,
    } = artifacts[contract]
    assets[`${name}.abi.json`] = json(abi)
    assets[`${name}.artifact.json`] = json({
      contract,
      codeVersion: versions[contract],
      abi,
      bytecode: {
        object: bytecode.object,
        linkReferences: bytecode.linkReferences,
      },
      deployedBytecode: {
        object: deployedBytecode.object,
        immutableReferences: deployedBytecode.immutableReferences ?? {},
        linkReferences: deployedBytecode.linkReferences,
      },
      methodIdentifiers,
      storageLayout,
    })
    assets[`${name}.standard-json-input.json`] = standardJsonInput(
      rootDir,
      contract,
      artifacts[contract],
    )
  }
  for (const contract of config.interfaces ?? []) {
    assets[`${contractName(contract)}.abi.json`] = json(
      readArtifact(rootDir, contract).abi,
    )
  }

  const forge = run('forge', ['--version'], { cwd: rootDir })
  const yarnLock = inRoot('yarn.lock')
  const manifest: Manifest = {
    schema: 1,
    version,
    previousVersion: addresses.previousVersion,
    source: {
      repository: REPOSITORY,
      commit: options.commit,
      deployTag: `deploy/v${version}`,
    },
    toolchain: {
      solc: COMPILER.version,
      foundry: [/Version: (\S+)/, /Commit SHA: (\S+)/]
        .map((pattern) => forge.match(pattern)?.[1] ?? 'unknown')
        .join(' '),
      yarnLockSha256: fs.existsSync(yarnLock)
        ? sha256(fs.readFileSync(yarnLock))
        : null,
    },
    compiler: COMPILER.settings,
    derivation: {
      domain: DERIVATION_DOMAIN,
      vanityPrefix: addresses.vanityPrefix,
    },
    factories: factories(config),
    deployer: addresses.deployer,
    ...(svm && {
      svm: {
        ...svm.provenance,
        readiness: planSvmReadiness(
          config,
          service.chains,
          JSON.parse(svm.programIds.toString('utf8')),
        ),
      },
    }),
    contracts: Object.fromEntries(
      released.map((contract) => [
        contractName(contract),
        {
          sourceName: sourcePath(contract),
          codeVersion: versions[contract],
          placeholderCodeHash: placeholderCodeHashes[contract],
          creationCodeHash: keccak256(artifacts[contract].bytecode.object),
        },
      ]),
    ),
    assets: Object.fromEntries(
      Object.keys(assets)
        .sort()
        .map((file) => [file, sha256(assets[file])]),
    ),
  }
  assets[MANIFEST] = json(manifest)
  assets[CHECKSUMS] = Object.keys(assets)
    .sort()
    .map((file) => `${sha256(assets[file])}  ${file}\n`)
    .join('')

  fs.rmSync(outDir, { recursive: true, force: true })
  fs.mkdirSync(outDir, { recursive: true })
  for (const [file, content] of Object.entries(assets)) {
    fs.writeFileSync(path.join(outDir, file), content)
  }
  if (svm && options.svmEvidenceDir) {
    fs.writeFileSync(
      path.join(options.svmEvidenceDir, SVM_PROGRAM_IDS),
      svm.programIds,
    )
  }
  verifyDistWithRuntime(outDir, options.prefix, svm?.programIds, executed)

  return [
    summarize(addresses, previous),
    ...(svm
      ? [
          `Solana peers: [${svm.provenance.repository} v${svm.provenance.version}](https://github.com/${svm.provenance.repository}/releases/tag/v${svm.provenance.version})`,
          '',
        ]
      : []),
    '### Topology',
    '',
    '| Chain ID | Chain | Instances |',
    '|---|---|---|',
    ...Object.entries(topology).map(
      ([chain, { name, instances }]) =>
        `| ${chain} | ${name} | ${instances.join(', ')} |`,
    ),
    '',
  ].join('\n')
}

export function main(argv: string[]): void {
  const { values } = parseArgs({
    args: argv.slice(2),
    options: {
      version: { type: 'string' },
      commit: { type: 'string' },
      deployer: { type: 'string' },
      previous: { type: 'string' },
      summary: { type: 'string' },
      'svm-program-ids': { type: 'string' },
      'svm-sha256': { type: 'string' },
      'svm-evidence-dir': { type: 'string' },
      'address-impact': { type: 'boolean' },
    },
  })
  if (!values.version || !values.commit || !values.deployer) {
    throw new Error(
      'Usage: yarn release:build --version <x.y.z> --commit <sha> --deployer <address> [--previous <addresses.json>] [--summary <file>] [--svm-program-ids <original SVM program-ids.json>] [--svm-sha256 <hash>] [--svm-evidence-dir <directory>]',
    )
  }

  const preview = values['address-impact'] === true
  if (preview && values.version !== PLACEHOLDER_VERSION) {
    throw new Error('--address-impact requires version 0.0.0')
  }

  const options: BuildOptions = {
    rootDir: process.cwd(),
    version: values.version,
    commit: values.commit,
    deployer: values.deployer as Address,
    previous: values.previous
      ? JSON.parse(fs.readFileSync(values.previous, 'utf8'))
      : undefined,
    svmProgramIds: values['svm-program-ids']
      ? fs.readFileSync(values['svm-program-ids'])
      : undefined,
    svmSha256: values['svm-sha256'],
    svmEvidenceDir: values['svm-evidence-dir'],
  }

  const summary = preview ? formatAddressImpact(options) : buildRelease(options)
  if (values.summary) fs.appendFileSync(values.summary, summary)
  console.log(summary)
}

function formatAddressImpact(options: BuildOptions): string {
  try {
    return buildRelease(options)
  } catch (error) {
    if (
      !(error instanceof MissingLayerZeroPolicyError) ||
      error.chains.size !== 1 ||
      !error.chains.has('33002')
    ) {
      throw error
    }

    return `Topology checked. Address impact unavailable: LayerZero policy for Zero (33002) is pending.\n\n${error.message}\n`
  }
}

if (require.main === module) {
  main(process.argv)
}
