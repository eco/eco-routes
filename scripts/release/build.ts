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
 * The Portal and what its constructor creates. Vault before Executor:
 * `IntentSource(address(new Vault()), …)` is evaluated before `Inbox`'s
 * `executor = new Executor()`. test/release/PortalCreates.t.sol pins this
 * order and the vault address formula.
 */
const PORTAL = 'contracts/Portal.sol:Portal'
const PORTAL_CREATE_NONCE = { vaultImplementation: 1n, executor: 2n } as const
/** Every intent's vault is this proxy, CREATE2'd by the Portal with the intent hash as salt */
const VAULT_PROXY = 'contracts/vault/Proxy.sol:Proxy'

/** Executes each release init code; see the script */
const RUNTIME_CODE_SCRIPT = path.join(__dirname, 'RuntimeCode.s.sol')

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
          ...(instance.contract === PORTAL &&
            !instance.tvm &&
            portalCreations(address, executed.vaultProxyCreationCode)),
        },
      ]
    }),
  )
}

/** What a Portal at `portal` creates, and where it puts each intent's vault */
function portalCreations(portal: Address, vaultProxyCreationCode?: Hex) {
  if (!vaultProxyCreationCode) {
    throw new Error(`${PORTAL} is released without ${VAULT_PROXY}`)
  }

  const vaultImplementation = getContractAddress({
    from: portal,
    nonce: PORTAL_CREATE_NONCE.vaultImplementation,
  })

  return {
    creates: {
      vaultImplementation,
      executor: getContractAddress({
        from: portal,
        nonce: PORTAL_CREATE_NONCE.executor,
      }),
    },
    // A vault is CREATE2(deployer, salt: intent hash, initCodeHash)
    vaults: {
      deployer: portal,
      initCodeHash: keccak256(
        concat([
          vaultProxyCreationCode,
          encodeAbiParameters([{ type: 'address' }], [vaultImplementation]),
        ]),
      ),
    },
  }
}

/** The pinned SVM release's program IDs by program, each checked to be a public key */
function solanaPrograms(programIds: Buffer): Record<string, string> {
  const programs: Record<string, unknown> = JSON.parse(
    programIds.toString('utf8'),
  )

  return Object.fromEntries(
    Object.keys(programs).map((program) => {
      if (!/^[a-z][a-z0-9_]*$/.test(program)) {
        throw new Error(`${SVM_PROGRAM_IDS}: invalid program name ${program}`)
      }

      return [
        program,
        readProgramId(
          programs as Record<string, { address?: unknown }>,
          program,
        ).toBase58(),
      ]
    }),
  )
}

/**
 * The runtime code hash of every EVM instance whose deployment the release
 * fixes completely: a CREATE2 instance (the same constructor input on each
 * chain it is listed on) with no deployment input. The init code is the one
 * its address commits to; `RUNTIME_CODE_SCRIPT` runs it on that chain's ID.
 * Instances with a deployment input store it in an immutable, and Tron's
 * TVM is not the EVM, so their deployed code is a deployment record.
 */
function runtimeCodeHashes(
  rootDir: string,
  config: ReleaseConfig,
  topology: Topology,
  addresses: AddressesFile,
  artifacts: Record<string, Artifact>,
): Executed['runtimeCodeHashes'] {
  const runs = Object.entries(topology).flatMap(([chain, { instances }]) =>
    instances.flatMap((name) =>
      runtimeCodeRun(config, addresses, artifacts, chain, name),
    ),
  )

  if (runs.length === 0) return {}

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
    {
      cwd: rootDir,
      env: {
        ...process.env,
        RUNTIME_CODE_INPUT: encodeAbiParameters(
          [{ type: 'uint256[]' }, { type: 'bytes[]' }, { type: 'address[][]' }],
          [
            runs.map(({ chain }) => BigInt(chain)),
            runs.map(({ initCode }) => initCode),
            runs.map(({ dependencies }) => dependencies),
          ],
        ),
      },
    },
  )
  const hashes = scriptReturns(output).match(/0x[0-9a-f]{64}/g) ?? []

  if (hashes.length !== runs.length) {
    throw new Error(
      `${path.basename(RUNTIME_CODE_SCRIPT)} returned ${hashes.length} hashes for ${runs.length} init codes`,
    )
  }

  return runs.reduce<Executed['runtimeCodeHashes']>(
    (byChain, { chain, name }, index) => {
      byChain[chain] = { ...byChain[chain], [name]: hashes[index] as Hex }

      return byChain
    },
    {},
  )
}

/** The init code of one instance on one chain, if the release fixes it completely */
function runtimeCodeRun(
  config: ReleaseConfig,
  addresses: AddressesFile,
  artifacts: Record<string, Artifact>,
  chain: string,
  name: string,
) {
  const instance = config.production[name]
  const record = recordOn(addresses, name, chain)
  const isFixed =
    !instance.tvm &&
    record.kind === 'create2' &&
    (instance.deployArgs ?? []).length === 0

  if (!isFixed) return []

  const args = argsOn(instance, chain)
  const { abi, bytecode } = artifacts[instance.contract]
  const initCode = concat([
    bytecode.object,
    encodeArgs(constructorInputs(abi), args, {
      addresses: addressesOn(config, addresses, chain),
    }),
  ])

  if (keccak256(initCode) !== record.initCodeHash) {
    throw new Error(
      `${name} on chain ${chain}: the init code to run is not the one its address commits to`,
    )
  }

  return [
    {
      chain,
      name,
      initCode,
      dependencies: references(args).map(
        (dependency) => recordOn(addresses, dependency, chain).address,
      ),
    },
  ]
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
    { contracts: Record<string, { runtimeCodeHash?: Hex }> }
  >
}): Executed {
  return {
    vaultProxyCreationCode: published.vaultProxyCreationCode,
    runtimeCodeHashes: Object.fromEntries(
      Object.entries(published.chains).map(([chain, { contracts }]) => [
        chain,
        Object.fromEntries(
          Object.entries(contracts).flatMap(([name, { runtimeCodeHash }]) =>
            runtimeCodeHash ? [[name, runtimeCodeHash]] : [],
          ),
        ),
      ]),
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
  options: { cwd: string; input?: string; env?: NodeJS.ProcessEnv },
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
  if (
    published !==
    json(
      wiring(
        config,
        topology,
        addresses,
        abis,
        executedOf(JSON.parse(published)),
        svm?.programIds,
      ),
    )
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
  const executed: Executed = {
    ...(released.includes(PORTAL) && {
      vaultProxyCreationCode: readArtifact(rootDir, VAULT_PROXY).bytecode
        .object,
    }),
    runtimeCodeHashes: runtimeCodeHashes(
      rootDir,
      config,
      topology,
      addresses,
      artifacts,
    ),
  }

  const assets: Record<string, string | Buffer> = {
    'addresses.json': json(addresses),
    'instances.json': instancesFile,
    'salts.json': saltsFile,
    [TOPOLOGY]: topologyFile,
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
