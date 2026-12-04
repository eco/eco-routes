/**
 * Builds a release from unstamped source: writes each contract's version,
 * fixes every address, and writes every release asset into dist/.
 *
 * Usage:
 *   yarn release:build --version <x.y.z> --commit <sha> --deployer <address> \
 *     [--previous <addresses.json of the previous release>] [--summary <file>]
 *     [--svm-program-ids <archived svm-program-ids.json for reproduction>]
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
  peerReferences,
  references,
  sourcePath,
  TRON_CHAIN_ID,
  type ReleaseConfig,
  type SaltsConfig,
} from './config'
import {
  assertDeployer,
  codeVersions,
  CREATEX,
  DERIVATION_DOMAIN,
  deriveRelease,
  TRON_CREATE2,
  type AddressesFile,
  type ContractBuild,
} from './derive'
import {
  fixedTronMailbox,
  parseProtocolPins,
  PROTOCOL_PINS,
  resolveProtocolPins,
  type ProtocolPins,
} from './protocol-pins'
import { topologyProblems, validateConfig } from './rules'
import {
  downloadProgramIds,
  readProgramId,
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
  /** Defaults to dist/ under rootDir */
  outDir?: string
  prefix?: string
}

const sha256 = (content: string | Buffer): string =>
  createHash('sha256').update(content).digest('hex')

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
const PORTAL = 'contracts/Portal.sol:Portal'
const PORTAL_CREATES = {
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

/**
 * What only the compiler and the EVM tell, so `verifyDist` reads it back from
 * the published file instead of deriving it. A rebuild (Reproduce release)
 * derives it again.
 */
interface Executed {
  /** Creation code of `VAULT_PROXY`, when the release has a Portal */
  vaultProxyCreationCode?: Hex
  /** Chain ID → instance → hash of the runtime code its init code leaves */
  runtimeCodeHashes: Record<string, Record<string, Hex>>
  /** Chain ID → what that chain's Portal creates → hash of its runtime code */
  creationCodeHashes: Record<string, Partial<Record<PortalCreation, Hex>>>
}

/** One init code to execute, and where its runtime code hash belongs */
interface CodeRun {
  chain: string
  /** The instance it deploys, or what the chain's Portal (by instance) creates */
  of: { instance: string } | { creation: PortalCreation; portal: string }
  /** The creating address, when the code stores it */
  deployer?: Address
  initCode: Hex
  dependencies: Address[]
}

/** Where a runtime code hash belongs */
type CodeSlot = Pick<CodeRun, 'chain' | 'of'> & { mailbox?: Address }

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
 * reference resolved to the address on that chain. A `$name` value is a
 * deployment input, such as a bridge endpoint. Also what the Portal creates,
 * the runtime code hash of every contract the release fixes completely, and
 * the pinned Solana program IDs.
 */
function wiring(
  config: ReleaseConfig,
  topology: Topology,
  addresses: AddressesFile,
  abis: Record<string, Abi>,
  executed: Executed,
  programIds?: Buffer,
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
    ...(programIds && { solana: { programs: solanaPrograms(programIds) } }),
  }
}

/** One chain's contracts, each with the constructor arguments it is deployed with there */
function wireChain(
  config: ReleaseConfig,
  addresses: AddressesFile,
  abis: Record<string, Abi>,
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
      const constructor = resolveArgs(
        constructorInputs(abis[instance.contract]),
        argsOn(instance, chain),
        {
          addresses: onChain,
          self: address,
          chainId: Number(chain),
          ...(instance.tvm ? { inputs: { deployer: addresses.deployer } } : {}),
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

/** The Eco programs every SVM release deploys; readiness checks the bridge provers */
const SOLANA_CORE_PROGRAMS = [
  'portal',
  'intent_chainer',
  'local_prover',
  'aggregator_prover',
]

/** The pinned SVM release's program IDs by program, each checked to be a public key */
function solanaPrograms(programIds: Buffer): Record<string, string> {
  // Object() so a null or scalar document reports the programs it lacks
  const programs: Record<string, { address?: unknown }> = Object(
    JSON.parse(programIds.toString('utf8')),
  )
  const missing = SOLANA_CORE_PROGRAMS.filter(
    (program) => !(program in programs),
  )

  if (missing.length > 0) {
    throw new Error(`${SVM_PROGRAM_IDS} lacks ${missing.join(', ')}`)
  }

  return Object.fromEntries(
    Object.keys(programs).map((program) => {
      if (!/^[a-z][a-z0-9_]*$/.test(program)) {
        throw new Error(`${SVM_PROGRAM_IDS}: invalid program name ${program}`)
      }

      return [program, readProgramId(programs, program).toBase58()]
    }),
  )
}

/**
 * Where the release fixes deployed code completely, so its runtime code hash
 * is published: EVM CREATE2 instances without deployment inputs, EVM
 * HyperProver with its pinned mailbox, and what each EVM Portal creates.
 * The other instances still need live deployment inputs or TVM execution.
 */
function fixedCode(
  config: ReleaseConfig,
  topology: Topology,
  addresses: AddressesFile,
  pins: ProtocolPins,
): CodeSlot[] {
  return Object.entries(topology).flatMap(([chain, { instances }]) =>
    instances.flatMap((name) => {
      const instance = config.production[name]
      const record = recordOn(addresses, name, chain)
      const deployArgs = instance.deployArgs ?? []
      const mailbox =
        name === 'HyperProver' &&
        !instance.tvm &&
        record.kind === 'create3' &&
        deployArgs.length === 1 &&
        deployArgs[0] === 'mailbox'
          ? pins.chains[chain]?.hyperlane?.mailbox
          : undefined
      const isFixed =
        !instance.tvm && record.kind === 'create2' && deployArgs.length === 0
      const own: CodeSlot[] =
        isFixed || mailbox ? [{ chain, of: { instance: name }, mailbox }] : []

      if (!isEvmPortal(instance)) return own

      return [
        ...own,
        ...PORTAL_CREATIONS.map((creation) => ({
          chain,
          of: { creation, portal: name },
        })),
      ]
    }),
  )
}

const instanceKey = (chain: string, name: string): string => `${chain} ${name}`
const creationKey = (chain: string, creation: string): string =>
  `${chain} Portal creates ${creation}`

/** How `verifyDist` compares the published hashes with `fixedCode` */
function slotKey({ chain, of }: CodeSlot): string {
  return 'instance' in of
    ? instanceKey(chain, of.instance)
    : creationKey(chain, of.creation)
}

/** Rejects published runtime code hashes that are not exactly `fixedCode`'s, each a bytes32 */
function assertExecuted(slots: CodeSlot[], executed: Executed): void {
  const published = [
    ...Object.entries(executed.runtimeCodeHashes).flatMap(([chain, byName]) =>
      Object.entries(byName).map(([name, hash]) => ({
        key: instanceKey(chain, name),
        hash,
      })),
    ),
    ...Object.entries(executed.creationCodeHashes).flatMap(
      ([chain, byCreation]) =>
        Object.entries(byCreation).map(([creation, hash]) => ({
          key: creationKey(chain, creation),
          hash,
        })),
    ),
  ]
  const malformed = published.filter(
    ({ hash }) => typeof hash !== 'string' || !BYTES32.test(hash),
  )

  if (malformed.length > 0) {
    throw new Error(
      `${WIRING}: runtimeCodeHash is not a bytes32 for ${malformed.map(({ key }) => key).join(', ')}`,
    )
  }

  const expected = slots.map(slotKey).sort()
  const actual = published.map(({ key }) => key).sort()

  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${WIRING} has runtime code hashes for ${actual.join(', ')}, but the release fixes ${expected.join(', ')}`,
    )
  }
}

/**
 * The runtime code hash of everything `fixedCode` lists, from one
 * `RUNTIME_CODE_SCRIPT` run: each instance's init code is the one its
 * address commits to, run on that chain's ID; what a Portal creates runs
 * from the Portal's address.
 */
function executeFixedCode(
  rootDir: string,
  slots: CodeSlot[],
  config: ReleaseConfig,
  addresses: AddressesFile,
  artifacts: Record<string, Artifact>,
): Pick<Executed, 'runtimeCodeHashes' | 'creationCodeHashes'> {
  const runs = slots.map((slot) =>
    'instance' in slot.of
      ? instanceRun(
          config,
          addresses,
          artifacts,
          slot.chain,
          slot.of.instance,
          slot.mailbox,
        )
      : {
          ...slot,
          deployer: recordOn(addresses, slot.of.portal, slot.chain).address,
          initCode:
            artifacts[PORTAL_CREATES[slot.of.creation].contract].bytecode
              .object,
          dependencies: [],
        },
  )
  const hashes = runtimeCodeScript(rootDir, runs)
  const executed: Pick<Executed, 'runtimeCodeHashes' | 'creationCodeHashes'> = {
    runtimeCodeHashes: {},
    creationCodeHashes: {},
  }

  runs.forEach(({ chain, of }, index) => {
    if ('instance' in of) {
      executed.runtimeCodeHashes[chain] = {
        ...executed.runtimeCodeHashes[chain],
        [of.instance]: hashes[index],
      }

      return
    }

    executed.creationCodeHashes[chain] = {
      ...executed.creationCodeHashes[chain],
      [of.creation]: hashes[index],
    }
  })

  return executed
}

/**
 * Runs `RUNTIME_CODE_SCRIPT` once over every run. The input goes through a
 * file under the forge output directory, which foundry.toml lets scripts
 * read: every init code together is too large for one environment string
 * on Linux.
 */
function runtimeCodeScript(rootDir: string, runs: CodeRun[]): Hex[] {
  if (runs.length === 0) return []

  const dir = fs.mkdtempSync(path.join(rootDir, 'out', 'release-runtime-code-'))
  const input = path.join(dir, 'input.bin')

  try {
    fs.writeFileSync(input, Buffer.from(encodeRuns(runs).slice(2), 'hex'))
    const output = run(
      'forge',
      [
        'script',
        RUNTIME_CODE_SCRIPT,
        '--root',
        rootDir,
        '--skip',
        'test',
        '--json',
      ],
      { cwd: rootDir, env: { ...process.env, RUNTIME_CODE_INPUT: input } },
    )
    const hashes = (scriptReturns(output).match(/0x[0-9a-f]{64}/g) ??
      []) as Hex[]

    if (hashes.length !== runs.length) {
      throw new Error(
        `${path.basename(RUNTIME_CODE_SCRIPT)} returned ${hashes.length} hashes for ${runs.length} init codes`,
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
          { type: 'address', name: 'deployer' },
          { type: 'bytes', name: 'initCode' },
          { type: 'address[]', name: 'dependencies' },
        ],
      },
    ],
    [
      runs.map(({ chain, deployer, initCode, dependencies }) => ({
        chainId: BigInt(chain),
        deployer: deployer ?? zeroAddress,
        initCode,
        dependencies,
      })),
    ],
  )
}

/** The init code of one instance on one chain */
function instanceRun(
  config: ReleaseConfig,
  addresses: AddressesFile,
  artifacts: Record<string, Artifact>,
  chain: string,
  name: string,
  mailbox?: Address,
): CodeRun {
  const instance = config.production[name]
  const record = recordOn(addresses, name, chain)
  const args = argsOn(instance, chain)
  const { abi, bytecode } = artifacts[instance.contract]
  const initCode = concat([
    bytecode.object,
    encodeArgs(
      constructorInputs(abi),
      mailbox ? { ...args, mailbox: '$mailbox' } : args,
      {
        addresses: addressesOn(config, addresses, chain),
        ...(mailbox && {
          self: record.address,
          chainId: Number(chain),
          inputs: { mailbox },
        }),
      },
    ),
  ])

  // CREATE3 addresses do not commit to constructor bytecode.
  if (!mailbox && keccak256(initCode) !== record.initCodeHash) {
    throw new Error(
      `${name} on chain ${chain}: the init code to run is not the one its address commits to`,
    )
  }

  return {
    chain,
    of: { instance: name },
    initCode,
    dependencies: references(args).map(
      (dependency) => recordOn(addresses, dependency, chain).address,
    ),
  }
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
 * Checks a directory of release assets against itself: every asset the
 * configuration calls for is there, every file is listed with its hash,
 * nothing else is there, the assets agree with each other, and every address
 * follows from them.
 */
export function verifyDist(outDir: string, prefix?: string): void {
  const read = (file: string): string =>
    fs.readFileSync(path.join(outDir, file), 'utf8')
  const files = fs.readdirSync(outDir).sort()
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
  const { config, svm } = resolveSvm(JSON.parse(read('instances.json')), () =>
    fs.readFileSync(path.join(outDir, SVM_PROGRAM_IDS)),
  )
  if (svm && read(RESOLVED_INSTANCES) !== json(config)) {
    throw new Error(
      `${RESOLVED_INSTANCES} does not match the Solana peer inputs`,
    )
  }
  if (
    JSON.stringify(manifest.factories) !== JSON.stringify(factories(config))
  ) {
    throw new Error(`${MANIFEST} does not list the release's factories`)
  }
  const names = Object.values(config.production).map(({ contract }) =>
    contractName(contract),
  )
  const missing = [
    ...names.flatMap((name) => [
      `${name}.abi.json`,
      `${name}.artifact.json`,
      `${name}.standard-json-input.json`,
    ]),
    ...(config.interfaces ?? []).map(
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
  for (const field of ['version', 'previousVersion', 'deployer'] as const) {
    if (manifest[field] !== addresses[field]) {
      throw new Error(`${MANIFEST} and addresses.json disagree on ${field}`)
    }
  }

  const contracts: Record<string, ContractBuild> = Object.fromEntries(
    Object.values(config.production).map(({ contract }) => {
      const name = contractName(contract)
      const artifact = JSON.parse(read(`${name}.artifact.json`))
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
    deployer: addresses.deployer,
    salts: JSON.parse(read('salts.json')),
    version: addresses.version,
    contracts,
    prefix,
  })
  // Without the previous release, what moved since then cannot be rederived
  const expected = { ...addresses, previousVersion: null, exceptions: [] }
  if (JSON.stringify(derived) !== JSON.stringify(expected)) {
    throw new Error(
      'addresses.json does not follow from the other release assets',
    )
  }

  const topology = readTopology(read(TOPOLOGY), config)
  assertTopology(read('instances.json'), topology)
  const publishedPins = read(PROTOCOL_PINS)
  const pins = parseProtocolPins(JSON.parse(publishedPins), topology)
  if (publishedPins !== json(pins)) {
    throw new Error(`${PROTOCOL_PINS} is not canonical`)
  }
  if (
    pins.chains[TRON_CHAIN_ID]?.hyperlane?.mailbox !==
    fixedTronMailbox(topology, config, addresses.deployer)
  ) {
    throw new Error(`${PROTOCOL_PINS} disagrees with HyperProverTron mailbox`)
  }

  const service = serviceAddresses(topology, addresses)
  if (read(SERVICE_ADDRESSES) !== json(service)) {
    throw new Error(
      `${SERVICE_ADDRESSES} does not follow from the release topology`,
    )
  }
  const abis = Object.fromEntries(
    Object.entries(contracts).map(([contract, { abi }]) => [contract, abi]),
  )
  const published = read(WIRING)
  const executed = executedOf(JSON.parse(published))
  assertExecuted(fixedCode(config, topology, addresses, pins), executed)

  if (
    published !==
    json(wiring(config, topology, addresses, abis, executed, svm?.programIds))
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
  const { config, svm } = resolveSvm(
    JSON.parse(instancesFile.toString()),
    (svmVersion) => options.svmProgramIds ?? downloadProgramIds(svmVersion),
  )
  const salts: SaltsConfig = JSON.parse(saltsFile.toString())

  if (!SEMVER_REGEX.test(version)) {
    throw new Error(`${version} is not a valid x.y.z version`)
  }
  validateConfig(config, salts)
  const topology = readTopology(topologyFile.toString(), config)
  assertTopology(instancesFile.toString(), topology)
  assertDeployer(options.deployer)
  const pins = resolveProtocolPins(
    JSON.parse(fs.readFileSync(inRoot('release', PROTOCOL_PINS), 'utf8')),
    topology,
    fixedTronMailbox(topology, config, options.deployer),
  )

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
  fs.writeFileSync(inRoot('release', 'addresses.json'), json(addresses))
  const service = serviceAddresses(topology, addresses)
  const hasPortal = released.includes(PORTAL)
  const portalCreated = hasPortal
    ? PORTAL_CREATIONS.map((creation) => PORTAL_CREATES[creation].contract)
    : []
  const executed: Executed = {
    ...(hasPortal && {
      vaultProxyCreationCode: readArtifact(rootDir, VAULT_PROXY).bytecode
        .object,
    }),
    ...executeFixedCode(
      rootDir,
      fixedCode(config, topology, addresses, pins),
      config,
      addresses,
      {
        ...artifacts,
        ...Object.fromEntries(
          portalCreated.map((contract) => [
            contract,
            readArtifact(rootDir, contract),
          ]),
        ),
      },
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
        executed,
        svm?.programIds,
      ),
    ),
    ...(svm && {
      [SVM_PROGRAM_IDS]: svm.programIds,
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
  verifyDist(outDir, options.prefix)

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
    },
  })
  if (!values.version || !values.commit || !values.deployer) {
    throw new Error(
      'Usage: yarn release:build --version <x.y.z> --commit <sha> --deployer <address> [--previous <addresses.json>] [--summary <file>] [--svm-program-ids <archived svm-program-ids.json>]',
    )
  }
  const summary = buildRelease({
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
  })
  if (values.summary) fs.appendFileSync(values.summary, summary)
  console.log(summary)
}

if (require.main === module) {
  main(process.argv)
}
