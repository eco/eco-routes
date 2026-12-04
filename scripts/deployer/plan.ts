/**
 * `plan` (plan §4.7.2–§4.7.4): classify every selected instance on every
 * selected chain from reads pinned to one block per chain and a fork replay,
 * then hash what a reviewer approves. Nothing here signs or sends.
 */
import { createHash } from 'crypto'
import {
  formatGwei,
  keccak256,
  parseAbi,
  parseGwei,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { instanceOrder, TRON_CHAIN_ID } from '../release/config'
import { canonical, guardedSalt } from '../release/derive'
import { pinGroup } from '../release/protocol-pins'
import { chainsFileProblems, rpcUrl } from './chains'
import {
  verifyBornLockedLayerZero,
  verifyLayerZeroDomains,
} from './layerzero-pins'
import { layerZeroTarget } from './pins'
import { describeError } from './redact'
import { Fork, type ReplayResult } from './replay'
import { isEmptyCode, read, readClient } from './rpc'
import { targetOf, type Target } from './targets'
import { planTron } from './tron'
import {
  PLAN_SCHEMA,
  type ChainPlan,
  type ChainSettings,
  type ChainsFile,
  type Environment,
  type InstancePlan,
  type LoadedRelease,
  type Plan,
  type Status,
} from './types'

export interface PlanInput {
  release: LoadedRelease
  chainsFile: { chains: ChainsFile; sha256: string; ref: string }
  environment: Environment
  /** `all` or chain IDs */
  chains: string
  /** `all` or instance names */
  contracts: string
  /** The `deploy/v<version>` commit the deployer runs from */
  deployCommit: string
  /** The previous release's addresses by chain and instance */
  previous: Record<string, Record<string, string>>
  env?: typeof process.env
}

const COMPUTE_ABI = parseAbi([
  'function computeCreate2Address(bytes32 salt, bytes32 initCodeHash) view returns (address)',
  'function computeCreate3Address(bytes32 salt) view returns (address)',
])

const sha256 = (text: string): Hex =>
  `0x${createHash('sha256').update(text).digest('hex')}`

/** A comma list from a dispatch input, `all` kept as is */
function listOf(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * The selected chains, and the selected instances on each in dependency
 * order. The release decides membership: an instance that no selected chain
 * hosts cannot be selected.
 */
export function selectionOf(
  release: LoadedRelease,
  chains: string,
  contracts: string,
): Record<string, string[]> {
  const hosted = Object.keys(release.topology)
  const chainIds = chains === 'all' ? hosted : listOf(chains)
  const names =
    contracts === 'all'
      ? Object.keys(release.config.production)
      : listOf(contracts)
  const repeated = [...chainIds, ...names].filter(
    (item, index, all) => all.indexOf(item) !== index,
  )
  const order = instanceOrder(release.config)
  const problems = [
    ...repeated.map((item) => `${item} is listed twice`),
    ...chainIds
      .filter((chainId) => !hosted.includes(chainId))
      .map(
        (chainId) => `chain ${chainId} is not in release v${release.version}`,
      ),
    ...names
      .filter((name) => !(name in release.config.production))
      .map(
        (name) => `${name} is not an instance of release v${release.version}`,
      ),
    ...names
      .filter(
        (name) =>
          contracts !== 'all' &&
          name in release.config.production &&
          !chainIds.some((chainId) =>
            release.topology[chainId]?.instances.includes(name),
          ),
      )
      .map((name) => `no selected chain hosts ${name}`),
  ]

  if (problems.length > 0) throw new Error(problems.join('\n'))

  return Object.fromEntries(
    chainIds.map((chainId) => [
      chainId,
      order.filter(
        (name) =>
          names.includes(name) &&
          release.topology[chainId].instances.includes(name),
      ),
    ]),
  )
}

/** Reads and the replay of one EVM chain, all at `block` */
interface EvmChain {
  chainId: string
  settings: ChainSettings
  client: PublicClient
  block: bigint
  deployer: Address
}

/**
 * The hash of block 0. Some nodes refuse to serve block 0 (HyperEVM's); then
 * block 1's parent hash, which is the same value.
 */
function genesisHashOf(client: PublicClient): Promise<Hex> {
  return client
    .getBlock({ blockNumber: 0n })
    .then(({ hash }) => hash)
    .catch(() =>
      client.getBlock({ blockNumber: 1n }).then(({ parentHash }) => parentHash),
    )
}

/** Chain ID, genesis hash, CreateX's code: anything else means the RPC is not the chain the file names */
function preflightProblems(
  chain: EvmChain,
  release: LoadedRelease,
): Promise<string[]> {
  const { client, block, chainId, settings } = chain
  const createx = release.manifest.factories.createx

  return Promise.all([
    read('chain ID', () => client.getChainId()),
    read('genesis block', () => genesisHashOf(client)),
    read('CreateX code', () =>
      client.getCode({ address: createx.address, blockNumber: block }),
    ),
  ]).then(([id, genesis, code]) => [
    ...(String(id) === chainId ? [] : [`the RPC serves chain ${id}`]),
    ...(genesis === settings.genesisHash
      ? []
      : [`genesis hash ${genesis} is not ${settings.genesisHash}`]),
    ...(code && keccak256(code) === createx.runtimeCodeHash
      ? []
      : ['CreateX is missing or has other code']),
  ])
}

/** Known answers of the precompiles a contract needs at run time */
const PRECOMPILE_CHECKS = {
  sha256: {
    address: '0x0000000000000000000000000000000000000002',
    input: '0x',
    output:
      '0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  // 3^2 mod 5, each length one byte
  modexp: {
    address: '0x0000000000000000000000000000000000000005',
    input: `0x${'1'.padStart(64, '0').repeat(3)}030205`,
    output: '0x04',
  },
} as const satisfies Record<
  string,
  { address: Address; input: Hex; output: Hex }
>

/** Which precompiles each released contract needs (plan Appendix B: IntentChainer derives Solana addresses) */
const PRECOMPILES_OF: Record<string, (keyof typeof PRECOMPILE_CHECKS)[]> = {
  'contracts/chain/IntentChainer.sol:IntentChainer': ['sha256', 'modexp'],
}

/** Every precompile the chain's selected contracts need must give its known answer */
export function precompileProblems(
  client: Pick<PublicClient, 'call'>,
  block: bigint,
  contracts: string[],
): Promise<string[]> {
  const needed = Array.from(
    new Set(contracts.flatMap((contract) => PRECOMPILES_OF[contract] ?? [])),
  )

  return Promise.all(
    needed.map((name) => {
      const { address, input, output } = PRECOMPILE_CHECKS[name]

      return client
        .call({ to: address, data: input, blockNumber: block })
        .then(({ data }) =>
          data?.toLowerCase() === output
            ? []
            : [`the ${name} precompile gives ${data ?? 'nothing'}`],
        )
        .catch((error) => [
          `the ${name} precompile fails: ${describeError(error)}`,
        ])
    }),
  ).then((problems) => problems.flat())
}

/** CreateX on the chain must put the instance where the release says */
function addressProblem(
  chain: EvmChain,
  target: Target,
): Promise<string | undefined> {
  const { record } = target
  const salt = guardedSalt(chain.deployer, record.salt)
  const call =
    record.kind === 'create3'
      ? {
          functionName: 'computeCreate3Address' as const,
          args: [salt] as const,
        }
      : {
          functionName: 'computeCreate2Address' as const,
          args: [salt, target.initCodeHash] as const,
        }

  return read(`${target.instance} address`, () =>
    chain.client.readContract({
      address: target.call.to,
      abi: COMPUTE_ABI,
      blockNumber: chain.block,
      ...call,
    } as Parameters<PublicClient['readContract']>[0]),
  ).then((computed) =>
    computed === record.address
      ? undefined
      : `CreateX computes ${String(computed)}, not ${record.address}`,
  )
}

/** Code and constructor-written slots on the chain equal the replay */
function matchesReplay(
  chain: EvmChain,
  target: Target,
  replayed: ReplayResult,
): Promise<boolean> {
  const { client, block } = chain
  const { address } = target.record

  return Promise.all([
    read('code', () => client.getCode({ address, blockNumber: block })),
    ...Object.keys(replayed.slots).map((slot) =>
      read('storage', () =>
        client.getStorageAt({ address, slot: slot as Hex, blockNumber: block }),
      ),
    ),
    ...Object.keys(replayed.created).map((created) =>
      read('code', () =>
        client.getCode({ address: created as Address, blockNumber: block }),
      ),
    ),
  ]).then(([code, ...rest]) => {
    const slots = rest.slice(0, Object.keys(replayed.slots).length)
    const created = rest.slice(slots.length)

    return (
      keccak256(code ?? '0x') === replayed.runtimeCodeHash &&
      Object.values(replayed.slots).every(
        (value, index) => slots[index] === value,
      ) &&
      Object.values(replayed.created).every(
        (hash, index) => keccak256(created[index] ?? '0x') === hash,
      )
    )
  })
}

interface Classified {
  status: Status
  reason?: string
}

/** Reapplying a library setting to the same OApp reverts with LZ_SameValue. */
function classifyLiveLayerZero(
  chain: EvmChain,
  release: LoadedRelease,
  target: Target,
  code: Hex,
): Promise<Classified> {
  const expected = target.expectedRuntimeCodeHash

  if (!expected) {
    return Promise.resolve({
      status: 'Unsupported',
      reason: 'LayerZero runtime code hash is missing from wiring.json',
    })
  }

  if (keccak256(code) !== expected) {
    return Promise.resolve({
      status: 'Foreign',
      reason: 'the live LayerZero runtime code hash differs from wiring.json',
    })
  }

  const { client, block, chainId } = chain
  const address = target.record.address

  return Promise.resolve()
    .then(() => {
      const policy = layerZeroTarget(
        { address, constructor: target.constructor },
        release.protocolPins.chains[chainId]?.layerzero,
        block,
      )

      const reader = {
        call: (to: Address, data: Hex) =>
          client
            .call({ to, data, blockNumber: block })
            .then(({ data }) => data),
      }

      return Promise.all([
        verifyBornLockedLayerZero(reader, policy),
        verifyLayerZeroDomains(reader, policy, policy.remoteChainIds),
      ])
    })
    .then((): Classified => ({ status: 'Live' }))
    .catch((error): Classified => ({
      status: 'Foreign',
      reason: `cannot verify locked LayerZero state: ${describeError(error)}`,
    }))
}

/** Plan §4.7.2's table for one instance whose dependencies are already classified */
function classify(
  chain: EvmChain,
  target: Target,
  replayed: ReplayResult,
  hasCode: boolean,
  blocked: string | undefined,
): Promise<Classified> {
  if (blocked)
    return Promise.resolve({ status: 'Unsupported', reason: blocked })

  if (replayed.revert !== undefined) {
    return Promise.resolve(
      hasCode
        ? {
            status: 'Foreign',
            reason: `other code; the replay reverts: ${replayed.revert}`,
          }
        : {
            status: 'Unsupported',
            reason: `the deployment reverts: ${replayed.revert}`,
          },
    )
  }

  if (
    target.expectedRuntimeCodeHash !== undefined &&
    replayed.runtimeCodeHash !== target.expectedRuntimeCodeHash
  ) {
    return Promise.resolve({
      status: 'Unsupported',
      reason: 'the replay runtime code hash differs from wiring.json',
    })
  }

  const createdMismatch = target.createdHashes.find(
    (hash, index) => replayed.created[target.created[index].address] !== hash,
  )

  if (createdMismatch) {
    return Promise.resolve({
      status: 'Unsupported',
      reason: 'the replay creates other code than wiring.json publishes',
    })
  }

  if (!hasCode) return Promise.resolve({ status: 'New' })

  return matchesReplay(chain, target, replayed).then((isLive) =>
    isLive
      ? { status: 'Live' }
      : { status: 'Foreign', reason: 'other code or state at the address' },
  )
}

/**
 * Why an instance cannot deploy because of a dependency, if it cannot. A
 * selected dependency may be Live or about to deploy; an unselected one is
 * never deployed by this plan, so only the released contract, Live, counts.
 */
function blockedBy(
  target: Target,
  statuses: Map<string, Status>,
  selected: Set<string>,
): string | undefined {
  const missing = target.dependencies.find(
    (dependency) =>
      !isDependencyReady(target.instance, dependency, statuses, selected),
  )

  if (!missing) return undefined

  return selected.has(missing)
    ? `depends on ${missing}, which is not live or deployable here`
    : `depends on ${missing}, which is ${statuses.get(missing)} here and not selected`
}

function instancePlan(
  target: Target,
  classified: Classified,
  replayed?: ReplayResult,
): InstancePlan {
  const { record } = target
  const actions: InstancePlan['actions'] =
    classified.status === 'New'
      ? ['Deploy', 'Verify']
      : classified.status === 'Live'
        ? ['Verify']
        : []

  return {
    instance: target.instance,
    contract: target.contract,
    kind: record.kind,
    address: record.address,
    salt: record.salt,
    initCodeHash: target.initCodeHash,
    constructorArgs: target.constructorArgs,
    constructor: target.constructor,
    dependencies: target.dependencies,
    status: classified.status,
    ...(classified.reason && { reason: classified.reason }),
    actions,
    expected: {
      runtimeCodeHash:
        replayed?.runtimeCodeHash ??
        target.expectedRuntimeCodeHash ??
        keccak256('0x'),
      slots: replayed?.slots ?? {},
    },
    gasUsed: (replayed?.gasUsed ?? 0n).toString(),
    created: target.created.map((created) => ({
      ...created,
      runtimeCodeHash: replayed?.created[created.address] ?? keccak256('0x'),
    })),
    ...(replayed &&
      Object.keys(replayed.external).length > 0 && {
        external: replayed.external,
      }),
  }
}

function isDependencyReady(
  dependent: string,
  dependency: string,
  statuses: Map<string, Status>,
  selected: Set<string>,
): boolean {
  const status = statuses.get(dependency)

  return (
    status === 'Live' ||
    (status === 'New' && selected.has(dependent) && selected.has(dependency))
  )
}

/**
 * Replays and classifies the selected instances and their transitive dependencies in
 * dependency order. Unselected dependencies use the same live-code check
 * but are never scheduled for deployment.
 */
function classifyAll(
  chain: EvmChain,
  release: LoadedRelease,
  targets: Target[],
  dependencies: Target[],
  url: string,
): Promise<InstancePlan[]> {
  const statuses = new Map<string, Status>()
  const selected = new Set(targets.map(({ instance }) => instance))
  const byName = new Map(
    [...targets, ...dependencies].map((target) => [target.instance, target]),
  )
  const all = instanceOrder(release.config).flatMap((name) => {
    const target = byName.get(name)

    return target ? [target] : []
  })
  let fork: Promise<Fork> | undefined

  return Promise.all(
    all.map(({ record }) =>
      read('code', () =>
        chain.client.getCode({
          address: record.address,
          blockNumber: chain.block,
        }),
      ),
    ),
  ).then((codes) =>
    all
      .reduce<Promise<InstancePlan[]>>(
        (planned, target, index) =>
          planned.then((done) => {
            const finish = (
              classified: Classified,
              replayed?: ReplayResult,
            ) => {
              statuses.set(target.instance, classified.status)

              return selected.has(target.instance)
                ? [...done, instancePlan(target, classified, replayed)]
                : done
            }
            const code = codes[index]
            const blocked = blockedBy(target, statuses, selected)

            if (
              code !== undefined &&
              !isEmptyCode(code) &&
              pinGroup(target.instance) === 'layerzero'
            ) {
              return blocked
                ? finish({ status: 'Unsupported', reason: blocked })
                : classifyLiveLayerZero(chain, release, target, code).then(
                    (classified) => finish(classified),
                  )
            }

            fork ??= Fork.start(url, chain.block)

            return fork
              .then((replay) =>
                replay.replay(
                  target,
                  chain.deployer,
                  release.artifacts[target.contract].abi,
                ),
              )
              .then((replayed) =>
                classify(
                  chain,
                  target,
                  replayed,
                  !isEmptyCode(code),
                  blocked,
                ).then((classified) => finish(classified, replayed)),
              )
          }),
        Promise.resolve([]),
      )
      .finally(() =>
        fork?.then(
          (active) => active.stop(),
          () => undefined,
        ),
      ),
  )
}

/** Unchanged since the previous release but missing here: a repair, never part of a release's deployment */
function withPrevious(
  instances: InstancePlan[],
  previous: Record<string, string> | undefined,
): InstancePlan[] {
  return instances.map((instance) =>
    instance.status === 'New' &&
    previous?.[instance.instance]?.toLowerCase() ===
      instance.address.toLowerCase()
      ? {
          ...instance,
          status: 'Unsupported',
          reason:
            'unchanged since the previous release but missing here; it needs a separately approved repair',
          actions: [],
        }
      : instance,
  )
}

/** Every instance the deployer has an unsettled transaction for is `Pending` */
function withPending(
  instances: InstancePlan[],
  isPending: boolean,
): InstancePlan[] {
  if (!isPending) return instances

  return instances.map((instance) =>
    instance.status === 'New'
      ? {
          ...instance,
          status: 'Pending',
          reason: 'the deployer has a pending transaction',
          actions: [],
        }
      : instance,
  )
}

/** Wei the chain's deployments may cost at the fee cap */
function requiredWei(
  instances: InstancePlan[],
  settings: ChainSettings,
): bigint {
  const gas = settings.gas
  if (!gas) return 0n

  return instances
    .filter(({ actions }) => actions.includes('Deploy'))
    .reduce(
      (sum, { gasUsed }) =>
        sum +
        gasLimit(BigInt(gasUsed), gas.limitMultiplierPercent) *
          parseGwei(String(gas.maxFeePerGasGwei)),
      0n,
    )
}

export function gasLimit(gasUsed: bigint, multiplierPercent: number): bigint {
  return (gasUsed * BigInt(multiplierPercent) + 99n) / 100n
}

function problemsOf(instances: InstancePlan[]): string[] {
  return instances
    .filter(({ status }) => status !== 'New' && status !== 'Live')
    .map(
      ({ instance, status, reason }) =>
        `${instance}: ${status}${reason ? ` (${reason})` : ''}`,
    )
}

/** Every transitive dependency not already in the selection */
function unselectedDependencies(
  release: LoadedRelease,
  settings: ChainSettings,
  targets: Target[],
  chainId: string,
): Target[] {
  const found = new Map(targets.map((target) => [target.instance, target]))
  const visit = (target: Target): void => {
    for (const name of target.dependencies) {
      if (found.has(name)) continue

      const dependency = targetOf(release, settings, name, chainId)

      found.set(name, dependency)
      visit(dependency)
    }
  }

  targets.forEach(visit)

  return Array.from(found.values()).slice(targets.length)
}

function planEvmChain(
  chainId: string,
  instances: string[],
  input: PlanInput,
): Promise<Omit<ChainPlan, 'hash'>> {
  const { release } = input
  const settings = input.chainsFile.chains[input.environment][chainId]
  const url = rpcUrl(chainId, settings, input.env)
  const client = readClient(url)
  const deployer = release.manifest.deployer
  const targets = instances.map((name) =>
    targetOf(release, settings, name, chainId),
  )

  return read('block number', () => client.getBlockNumber()).then((block) => {
    const chain: EvmChain = { chainId, settings, client, block, deployer }
    const base = {
      chainId,
      name: settings.name,
      genesisHash: settings.genesisHash,
      block: block.toString(),
      factory: release.manifest.factories.createx,
      gas: settings.gas,
    }

    return preflightProblems(chain, release)
      .then((preflight) =>
        preflight.length > 0
          ? preflight
          : Promise.all([
              precompileProblems(
                client,
                block,
                targets.map(({ contract }) => contract),
              ),
              Promise.all(
                targets.map((target) => addressProblem(chain, target)),
              ),
            ]).then(([precompiles, problems]) => [
              ...precompiles,
              ...problems.flatMap((problem, index) =>
                problem ? [`${targets[index].instance}: ${problem}`] : [],
              ),
            ]),
      )
      .then((preflight) => {
        if (preflight.length > 0) {
          return {
            ...base,
            instances: [],
            problems: preflight,
            required: '0',
            balance: '0',
          }
        }

        return Promise.all([
          classifyAll(
            chain,
            release,
            targets,
            unselectedDependencies(release, settings, targets, chainId),
            url,
          ),
          read('nonce', () =>
            client.getTransactionCount({
              address: deployer,
              blockTag: 'latest',
            }),
          ),
          read('nonce', () =>
            client.getTransactionCount({
              address: deployer,
              blockTag: 'pending',
            }),
          ),
          read('balance', () =>
            client.getBalance({ address: deployer, blockNumber: block }),
          ),
          read('base fee', () => client.getBlock({ blockNumber: block })),
        ]).then(([classified, latest, pending, balance, header]) => {
          const planned = withPending(
            withPrevious(classified, input.previous[chainId]),
            latest !== pending,
          )
          const required = requiredWei(planned, settings)
          const cap = parseGwei(String(settings.gas?.maxFeePerGasGwei ?? 0))
          // Fees matter only to a deployment; verification sends nothing
          const fee =
            planned.some(({ actions }) => actions.includes('Deploy')) &&
            header.baseFeePerGas !== null &&
            header.baseFeePerGas !== undefined &&
            header.baseFeePerGas > cap
              ? [
                  `base fee ${formatGwei(header.baseFeePerGas)} gwei is above the cap`,
                ]
              : []
          // Funding is judged last, after the evidence above is recorded
          const funding =
            balance < required
              ? [
                  `the deployer holds ${balance} wei; the deployments may cost ${required}`,
                ]
              : []

          return {
            ...base,
            instances: planned,
            problems: [...problemsOf(planned), ...fee, ...funding],
            required: required.toString(),
            balance: balance.toString(),
          }
        })
      })
  })
}

/** What a chain's hash covers: everything a reviewer approves, nothing that moves by itself */
function chainHash(
  plan: Omit<Plan, 'chains' | 'combinedHash' | 'approvable'>,
  chain: Omit<ChainPlan, 'hash'>,
): Hex {
  return sha256(
    canonical({
      schema: plan.schema,
      version: plan.version,
      environment: plan.environment,
      manifestSha256: plan.manifestSha256,
      deployCommit: plan.deployCommit,
      chainsFile: plan.chainsFile,
      deployer: plan.deployer,
      chainId: chain.chainId,
      genesisHash: chain.genesisHash,
      factory: chain.factory,
      gas: chain.gas ?? null,
      tron: chain.tron ?? null,
      instances: chain.instances.map((instance) =>
        Object.fromEntries(
          Object.entries(instance).filter(([field]) => field !== 'gasUsed'),
        ),
      ),
    }),
  )
}

export function combinedHash(chains: Record<string, { hash: Hex }>): Hex {
  return sha256(
    canonical(
      Object.fromEntries(
        Object.entries(chains).map(([chainId, { hash }]) => [chainId, hash]),
      ),
    ),
  )
}

/** Plans every selected chain; a chain that fails to plan becomes a problem, not an exception */
export function makePlan(input: PlanInput): Promise<Plan> {
  const { release, environment } = input
  const selection = selectionOf(release, input.chains, input.contracts)
  const chainIds = Object.keys(selection)
  const fileProblems = chainsFileProblems(
    input.chainsFile.chains,
    release,
    environment,
    chainIds,
  )

  if (fileProblems.length > 0) throw new Error(fileProblems.join('\n'))

  const head: Omit<Plan, 'chains' | 'combinedHash' | 'approvable'> = {
    schema: PLAN_SCHEMA,
    version: release.version,
    environment,
    manifestSha256: release.manifestSha256,
    deployCommit: input.deployCommit,
    chainsFile: { sha256: input.chainsFile.sha256, ref: input.chainsFile.ref },
    deployer: release.manifest.deployer,
    selection: {
      chains: chainIds,
      contracts: Array.from(new Set(Object.values(selection).flat())),
    },
  }

  return chainIds
    .reduce<Promise<Record<string, ChainPlan>>>(
      (planned, chainId) =>
        planned.then((done) =>
          planChain(chainId, selection[chainId], input)
            .catch((error) => failedChain(chainId, input, describeError(error)))
            .then((chain) => ({
              ...done,
              [chainId]: { ...chain, hash: chainHash(head, chain) },
            })),
        ),
      Promise.resolve({}),
    )
    .then((chains) => ({
      ...head,
      chains,
      combinedHash: combinedHash(chains),
      approvable: Object.values(chains).every(
        ({ problems }) => problems.length === 0,
      ),
    }))
}

function planChain(
  chainId: string,
  instances: string[],
  input: PlanInput,
): Promise<Omit<ChainPlan, 'hash'>> {
  if (chainId !== TRON_CHAIN_ID) return planEvmChain(chainId, instances, input)

  const settings = input.chainsFile.chains[input.environment][chainId]

  return planTron({
    chainId,
    settings,
    release: input.release,
    instances,
    deployer: input.release.manifest.deployer,
    url: rpcUrl(chainId, settings, input.env),
  }).then((chain) => {
    const instances = withPrevious(chain.instances, input.previous[chainId])
    const repaired = instances.filter(
      (instance, index) => instance !== chain.instances[index],
    )

    return {
      ...chain,
      instances,
      problems: [...chain.problems, ...problemsOf(repaired)],
    }
  })
}

function failedChain(
  chainId: string,
  input: PlanInput,
  reason: string,
): Omit<ChainPlan, 'hash'> {
  const settings = input.chainsFile.chains[input.environment][chainId]

  return {
    chainId,
    name: settings.name,
    genesisHash: settings.genesisHash,
    block: '0',
    factory: input.release.manifest.factories.createx,
    instances: [],
    problems: [`planning failed: ${reason}`],
    required: '0',
    balance: '0',
  }
}
