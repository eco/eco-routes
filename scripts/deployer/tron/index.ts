/**
 * Tron's plan and deployment. Tron instances are created by the release's
 * pinned Create2Factory_Tron, `deploy(initCode, salt)` with the recorded
 * salt, never by CreateX or CREATE3. There is no fork replay: `Live` is
 * decided from the chain's code and constructor state (see ./code.ts).
 *
 * Statuses: `New` (no code, every dependency live or deployed first, and,
 * when its dependencies are live, the factory call simulates to the release's
 * address), `Live`, `Foreign` (code that fails a ./code.ts check), and
 * `Unsupported` (a refused init code, a failed preflight, simulation or
 * dependency). Tron has no account nonce or readable pending pool, so the
 * plan never reports `Pending`: a Tron transaction carries an expiration
 * after which it cannot be included, and `applyTron` stops a chain whose
 * outcome it does not know instead of planning around it.
 */
import fs from 'fs'
import path from 'path'
import { setTimeout as delay } from 'timers/promises'
import { utils } from 'tronweb'
import {
  concat,
  decodeAbiParameters,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  keccak256,
  parseAbi,
  slice,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { constructorInputs, encodeArgs, resolveArgs } from '../../release/args'
import {
  argsOn,
  contractName,
  instanceOrder,
  references,
} from '../../release/config'
import type { InstanceRecord } from '../../release/derive'
import { describeError } from '../redact'
import { recordOn } from '../targets'
import type {
  Artifact,
  ChainPlan,
  ChainRecord,
  ChainSettings,
  Created,
  InstancePlan,
  LoadedRelease,
  Status,
} from '../types'
import {
  endpointOf,
  maskedRuntimeHash,
  EVM_PORTAL,
  portalCreations,
  PORTAL_TRON,
  readbackProblems,
  readbacks,
  runtimeProblems,
} from './code'
import {
  connectTron,
  tronHex,
  TronTransportError,
  type TronNode,
  type TronTransaction,
} from './node'

export interface TronContext {
  /** '728126428' on mainnet */
  chainId: string
  settings: ChainSettings
  release: LoadedRelease
  /** The selected Tron instances on this chain, in dependency order */
  instances: string[]
  /** 0x-hex EVM form of the manifest deployer */
  deployer: Address
  /** The full node's HTTP API base URL; it may carry a key and is never printed */
  url: string
  fetch?: typeof fetch
}

export interface TronApplyContext extends TronContext {
  privateKey: Hex
  /** Receives the chain's record before every broadcast and after every outcome */
  record: (update: ChainRecord) => void
  sleep?: (ms: number) => Promise<void>
  /** Milliseconds between receipt polls and re-sends */
  pollMs?: number
}

const FACTORY_ABI = parseAbi([
  'function deploy(bytes bytecode, bytes32 salt) payable returns (address)',
])

const SELFDESTRUCT_RESTRICTION = 'getAllowTvmSelfdestructRestriction'

/** Contracts that rely on a member's code never vanishing, which Tron guarantees only with the restriction on */
const NEEDS_SELFDESTRUCT_RESTRICTION = ['AggregatorProver']

/** What a signed TriggerSmartContract adds to its call data, rounded up; billed as bandwidth */
const TRANSACTION_OVERHEAD_BYTES = 400n

/** One instance as the release fixes it on this chain */
interface TronTarget {
  name: string
  contract: string
  record: InstanceRecord
  artifact: Artifact
  constructorArgs: Hex
  constructor: Record<string, unknown>
  dependencies: string[]
  /** `deploy(initCode, salt)` on the factory */
  data: Hex
  /** Why the release's bytes must not be sent */
  refusal?: string
}

/** Where Create2Factory_Tron puts init code with this hash */
function tronCreate2Address(
  factory: Address,
  salt: Hex,
  initCodeHash: Hex,
): Address {
  return getAddress(
    slice(keccak256(concat(['0x41', factory, salt, initCodeHash])), 12),
  )
}

function targetOf(
  context: TronContext,
  factory: Address,
  name: string,
): TronTarget {
  const { release, chainId } = context
  const instance = release.config.production[name]
  const record = recordOn(release.addresses, name, chainId)
  const artifact = release.artifacts[instance.contract]
  const args = argsOn(instance, chainId)
  const inputs = constructorInputs(artifact.abi)
  const argContext = {
    addresses: Object.fromEntries(
      Object.keys(release.config.production).map((other) => [
        other,
        recordOn(release.addresses, other, chainId).address,
      ]),
    ),
    // Native `$deployer` is the release's public deployer
    inputs: { deployer: release.manifest.deployer },
    chainId: Number(chainId),
  }
  const constructorArgs = encodeArgs(inputs, args, argContext)
  const initCode = concat([artifact.bytecode.object, constructorArgs])
  const initCodeHash = keccak256(initCode)
  const refusal =
    record.kind !== 'tron-create2'
      ? `its record is ${record.kind}, not tron-create2`
      : initCodeHash !== record.initCodeHash
        ? `its init code hashes to ${initCodeHash}, not the release's ${record.initCodeHash}; refusing to simulate or send it`
        : !isAddressEqual(
              tronCreate2Address(factory, record.salt, initCodeHash),
              record.address,
            )
          ? `the factory would not put it at ${record.address}`
          : undefined

  return {
    name,
    contract: instance.contract,
    record,
    artifact,
    constructorArgs,
    constructor: resolveArgs(inputs, args, argContext),
    dependencies: references(args).filter((dependency) =>
      release.topology[chainId].instances.includes(dependency),
    ),
    data: encodeFunctionData({
      abi: FACTORY_ABI,
      args: [initCode, record.salt],
    }),
    ...(refusal && { refusal }),
  }
}

/** What the chain says before any instance is classified */
interface ChainReads {
  node: TronNode
  factory: Address
  parameters: Record<string, number>
  feeLimit: number
}

interface Classified {
  status: Status
  reason?: string
  observedRuntimeCodeHash?: Hex
  gasUsed: bigint
  created: Created[]
}

const unsupported = (reason: string): Classified => ({
  status: 'Unsupported',
  reason,
  gasUsed: 0n,
  created: [],
})

/** The factory call, as the chain would run it now from the deployer */
function simulate(
  context: TronContext,
  reads: ChainReads,
  target: TronTarget,
): Promise<Classified> {
  return reads.node
    .call(context.deployer, reads.factory, target.data)
    .then((answer) => {
      if (!answer.ok) {
        return unsupported(`the simulated deployment failed: ${answer.message}`)
      }

      const [address] = decodeAbiParameters(
        [{ type: 'address' }],
        answer.output,
      )
      const cost =
        answer.energyUsed * BigInt(reads.parameters.getEnergyFee ?? 0)

      if (!isAddressEqual(address, target.record.address)) {
        return unsupported(`the simulated deployment created ${address}`)
      }

      if (cost > BigInt(reads.feeLimit)) {
        return unsupported(
          `its ${answer.energyUsed} energy costs ${cost} sun, above the fee limit ${reads.feeLimit}`,
        )
      }

      return { status: 'New', gasUsed: answer.energyUsed, created: [] }
    })
}

function classifyEmpty(
  context: TronContext,
  reads: ChainReads,
  target: TronTarget,
  statuses: Record<string, Status>,
): Promise<Classified> {
  const selected = context.instances.includes(target.name)
  const blocking = target.dependencies.filter(
    (dependency) =>
      statuses[dependency] !== 'Live' &&
      !(
        statuses[dependency] === 'New' && context.instances.includes(dependency)
      ),
  )
  const waiting = target.dependencies.filter(
    (dependency) => statuses[dependency] === 'New',
  )

  if (
    NEEDS_SELFDESTRUCT_RESTRICTION.includes(contractName(target.contract)) &&
    reads.parameters[SELFDESTRUCT_RESTRICTION] !== 1
  ) {
    return Promise.resolve(
      unsupported(`${SELFDESTRUCT_RESTRICTION} is not 1 on this chain`),
    )
  }

  if (blocking.length > 0) {
    return Promise.resolve(
      unsupported(
        blocking
          .map(
            (dependency) =>
              `needs ${dependency}, which is ${statuses[dependency]} and not deployed by this plan`,
          )
          .join('; '),
      ),
    )
  }

  // Simulated once what it refers to is live: at apply, right before sending
  if (waiting.length > 0 || !selected) {
    return Promise.resolve({ status: 'New', gasUsed: 0n, created: [] })
  }

  return simulate(context, reads, target)
}

function proxyCreationCode(release: LoadedRelease): Hex {
  const wiring = JSON.parse(
    fs.readFileSync(path.join(release.dir, 'wiring.json'), 'utf8'),
  )

  if (!wiring.vaultProxyCreationCode) {
    throw new Error('wiring.json has no vaultProxyCreationCode')
  }

  return wiring.vaultProxyCreationCode
}

/** The EVM Portal's creation code, which tells PortalTron's Executor from its VaultTron */
function evmPortalCreationCode(release: LoadedRelease): Hex {
  const artifact = release.artifacts[EVM_PORTAL]

  if (!artifact) {
    throw new Error(
      `the release has no ${EVM_PORTAL} artifact to tell PortalTron's Executor from its VaultTron`,
    )
  }

  return artifact.bytecode.object
}

/** Code at the address: `Live` when every ./code.ts check holds, else `Foreign` */
function classifyCode(
  context: TronContext,
  reads: ChainReads,
  target: TronTarget,
  code: Hex,
): Promise<Classified> {
  const { node } = reads
  const { address } = target.record
  const { abi } = target.artifact
  const runtime = runtimeProblems(code, target.artifact)
  const foreign = (problems: string[]): Classified => ({
    status: 'Foreign',
    reason: problems.join('; '),
    gasUsed: 0n,
    created: [],
  })

  if (runtime.problems.length > 0)
    return Promise.resolve(foreign(runtime.problems))

  const creations =
    target.contract === PORTAL_TRON
      ? portalCreations({
          node,
          caller: context.deployer,
          portal: address,
          creationCodes: {
            portalTron: target.artifact.bytecode.object,
            evmPortal: evmPortalCreationCode(context.release),
          },
          proxyCreationCode: proxyCreationCode(context.release),
          immutables: runtime.immutables,
        })
      : Promise.resolve({ created: [], problems: [] })

  return Promise.all([
    endpointOf(node, context.deployer, abi, address).then((endpoint) =>
      readbackProblems(
        node,
        context.deployer,
        readbacks(abi, address, target.constructorArgs)(endpoint),
      ),
    ),
    creations,
  ]).then(([state, portal]) => {
    const problems = [...state, ...portal.problems]

    if (problems.length > 0) return foreign(problems)

    return {
      status: 'Live',
      gasUsed: 0n,
      created: portal.created,
      observedRuntimeCodeHash: keccak256(code),
    }
  })
}

function classify(
  context: TronContext,
  reads: ChainReads,
  target: TronTarget,
  statuses: Record<string, Status>,
): Promise<Classified> {
  if (target.refusal) return Promise.resolve(unsupported(target.refusal))

  return reads.node
    .code(target.record.address)
    .then((code) =>
      code === '0x'
        ? classifyEmpty(context, reads, target, statuses)
        : classifyCode(context, reads, target, code),
    )
}

function instancePlan(
  target: TronTarget,
  classified: Classified,
): InstancePlan {
  const actions: InstancePlan['actions'] =
    classified.status === 'New'
      ? ['Deploy', 'Verify']
      : classified.status === 'Live'
        ? ['Verify']
        : []

  return {
    instance: target.name,
    contract: target.contract,
    kind: target.record.kind,
    address: target.record.address,
    salt: target.record.salt,
    initCodeHash: target.record.initCodeHash as Hex,
    constructorArgs: target.constructorArgs,
    constructor: target.constructor,
    dependencies: target.dependencies,
    status: classified.status,
    ...(classified.reason && { reason: classified.reason }),
    actions,
    // No replay: the runtime with immutables masked, and constructor state read back (./code.ts)
    expected: {
      runtimeCodeHash: maskedRuntimeHash(target.artifact),
      slots: {},
    },
    ...(classified.observedRuntimeCodeHash && {
      observedRuntimeCodeHash: classified.observedRuntimeCodeHash,
    }),
    gasUsed: classified.gasUsed.toString(),
    created: classified.created,
  }
}

/** Every instance of this chain in dependency order; dependencies of the selected ones are classified too */
function classifyChain(
  context: TronContext,
  reads: ChainReads | undefined,
  preflight: string[],
): Promise<InstancePlan[]> {
  const { release, chainId } = context
  const onChain = release.topology[chainId].instances
  const order = instanceOrder(release.config).filter((name) =>
    onChain.includes(name),
  )
  const factory =
    reads?.factory ?? release.manifest.factories.tronCreate2!.address

  return order
    .reduce<
      Promise<{ plans: InstancePlan[]; statuses: Record<string, Status> }>
    >(
      (previous, name) =>
        previous.then(({ plans, statuses }) => {
          const target = targetOf(context, factory, name)
          const classified = reads
            ? classify(context, reads, target, statuses)
            : Promise.resolve(
                unsupported(`preflight failed: ${preflight.join('; ')}`),
              )

          return classified.then((result) => ({
            plans: [...plans, instancePlan(target, result)],
            statuses: { ...statuses, [name]: result.status },
          }))
        }),
      Promise.resolve({ plans: [], statuses: {} }),
    )
    .then(({ plans }) =>
      context.instances.map((name) => {
        const plan = plans.find((candidate) => candidate.instance === name)

        if (!plan)
          throw new Error(`${name} is not a Tron instance of chain ${chainId}`)

        return plan
      }),
    )
}

/** Sun the deployments may burn: each one's fee limit for energy, and its bytes as bandwidth */
function requiredSun(
  instances: InstancePlan[],
  context: TronContext,
  parameters: Record<string, number>,
): bigint {
  const factory = context.release.manifest.factories.tronCreate2!.address
  const feeLimit = BigInt(context.settings.tron?.feeLimitSun ?? 0)
  const bandwidth = BigInt(parameters.getTransactionFee ?? 0)

  return instances
    .filter(({ status }) => status === 'New')
    .map(({ instance }) => {
      const bytes = BigInt(
        (targetOf(context, factory, instance).data.length - 2) / 2,
      )

      return feeLimit + (bytes + TRANSACTION_OVERHEAD_BYTES) * bandwidth
    })
    .reduce((sum, sun) => sum + sun, 0n)
}

function preflightProblems(
  context: TronContext,
  genesis: Hex,
  parameters: Record<string, number>,
  factoryCode: Hex,
): string[] {
  const { chainId, settings, release } = context
  const factory = release.manifest.factories.tronCreate2!
  // TVM's CHAINID, and eth_chainId, are the genesis block ID's last 4 bytes
  const genesisChainId = BigInt(slice(genesis, 28)).toString()
  const maxFeeLimit = parameters.getMaxFeeLimit
  const feeLimit = settings.tron?.feeLimitSun

  return [
    ...(factory.chainId !== chainId
      ? [`the release's Tron factory is for chain ${factory.chainId}`]
      : []),
    ...(genesisChainId !== chainId
      ? [`the node serves chain ${genesisChainId}, not ${chainId}`]
      : []),
    ...(genesis.toLowerCase() !== settings.genesisHash.toLowerCase()
      ? [`the node's genesis block is ${genesis}, not ${settings.genesisHash}`]
      : []),
    ...(keccak256(factoryCode) !== factory.runtimeCodeHash
      ? [
          `the factory ${factory.address} has code hash ${keccak256(factoryCode)}, not the manifest's ${factory.runtimeCodeHash}`,
        ]
      : []),
    ...(!isAddressEqual(context.deployer, release.manifest.deployer)
      ? [
          `the deployer ${context.deployer} is not the manifest's ${release.manifest.deployer}`,
        ]
      : []),
    ...(feeLimit === undefined
      ? ['the chain file sets no tron.feeLimitSun']
      : []),
    ...(feeLimit !== undefined &&
    maxFeeLimit !== undefined &&
    feeLimit > maxFeeLimit
      ? [
          `tron.feeLimitSun ${feeLimit} is above the chain's maximum ${maxFeeLimit}`,
        ]
      : []),
  ]
}

const problemsOf = (instances: InstancePlan[]): string[] =>
  instances
    .filter(({ status }) => status !== 'New' && status !== 'Live')
    .map(
      ({ instance, status, reason }) =>
        `${instance}: ${status}${reason ? ` (${reason})` : ''}`,
    )

/** Reads and classifies the chain; `hash` is the caller's */
export function planTron(
  context: TronContext,
): Promise<Omit<ChainPlan, 'hash'>> {
  const { release, settings, deployer } = context
  const factory = release.manifest.factories.tronCreate2

  if (!factory) {
    return Promise.reject(new Error('the release pins no Tron factory'))
  }

  const node = connectTron(context.url, context.fetch)

  return Promise.all([
    node.genesisHash(),
    node.parameters(),
    node.code(factory.address),
    node.blockNumber(),
    node.balance(deployer),
  ]).then(([genesis, parameters, factoryCode, block, balance]) => {
    const preflight = preflightProblems(
      context,
      genesis,
      parameters,
      factoryCode,
    )
    const reads =
      preflight.length === 0
        ? {
            node,
            factory: factory.address,
            parameters,
            feeLimit: settings.tron!.feeLimitSun,
          }
        : undefined

    return classifyChain(context, reads, preflight).then((instances) => {
      const required = requiredSun(instances, context, parameters)
      const funding =
        balance < required
          ? [
              `the deployer holds ${balance} sun; the deployments may cost ${required}`,
            ]
          : []

      return {
        chainId: context.chainId,
        name: settings.name,
        genesisHash: settings.genesisHash,
        block: block.toString(),
        factory: {
          address: factory.address,
          runtimeCodeHash: factory.runtimeCodeHash,
        },
        ...(settings.tron && { tron: settings.tron }),
        instances,
        problems: [...preflight, ...problemsOf(instances), ...funding],
        required: required.toString(),
        balance: balance.toString(),
      }
    })
  })
}

/** The chain plan again, as the chain is now; for after a deployment and for `verify` */
export function liveTron(
  chain: ChainPlan,
  context: TronContext,
): Promise<ChainPlan> {
  return planTron({
    ...context,
    instances: chain.instances.map(({ instance }) => instance),
  }).then((fresh) => ({ ...fresh, hash: chain.hash }))
}

/**
 * How far ahead of now a transaction to sign may expire. java-tron builds
 * transactions that expire 60 s after its head block (mainnet, measured);
 * the margin covers clock skew and a slow node, and keeps a signed
 * transaction from staying sendable for longer than one deployment step.
 */
const MAX_EXPIRATION_MS = 10 * 60 * 1000

/**
 * TRC10 transfer fields of a TriggerSmartContract. A factory call needs
 * none, and an honest node omits them when not asked (mainnet, measured), so
 * any present, even zero, is refused: nothing then hangs on how a node
 * writes "no token".
 */
const TRC10_FIELDS = ['call_token_value', 'token_id']

/** Why the node's unsigned transaction is not exactly the factory call to sign */
function transactionProblem(
  transaction: TronTransaction,
  expected: { owner: Address; factory: Address; data: Hex; feeLimit: number },
  now: number,
): string | undefined {
  const contracts = transaction.raw_data.contract
  const value = contracts[0]?.parameter.value ?? {}
  const checks: [boolean, string][] = [
    [
      utils.transaction.txCheck(transaction),
      'its ID or bytes do not match its fields',
    ],
    [
      contracts.length === 1 && contracts[0].type === 'TriggerSmartContract',
      'it is not one TriggerSmartContract',
    ],
    [
      transaction.raw_data.data === undefined ||
        transaction.raw_data.data === '',
      'it carries a memo',
    ],
    [
      contracts[0]?.Permission_id === undefined ||
        contracts[0].Permission_id === 0,
      'it uses a non-default permission',
    ],
    [
      value.owner_address === tronHex(expected.owner),
      'it is not from the deployer',
    ],
    [
      value.contract_address === tronHex(expected.factory),
      'it does not call the factory',
    ],
    [
      String(value.data).toLowerCase() === expected.data.slice(2).toLowerCase(),
      'its call data is not the deployment',
    ],
    [!value.call_value, 'it sends TRX'],
    [
      TRC10_FIELDS.every((field) => !(field in value)),
      'it carries a TRC10 transfer field',
    ],
    [
      transaction.raw_data.expiration > now &&
        transaction.raw_data.expiration <= now + MAX_EXPIRATION_MS,
      `it does not expire within ${MAX_EXPIRATION_MS / 60_000} minutes from now`,
    ],
    [
      transaction.raw_data.fee_limit === expected.feeLimit,
      "its fee limit is not the chain file's",
    ],
  ]
  const failed = checks.find(([holds]) => !holds)

  return (
    failed && `the node built a transaction that cannot be signed: ${failed[1]}`
  )
}

type Send = ChainRecord['sends'][number]
type Ending = { outcome: 'stopped' | 'unknown'; reason: string } | undefined

/**
 * Deploys the plan's `New` instances in order, each as one signed
 * TriggerSmartContract to the factory. Before each: re-classify, require the
 * same release inputs as approved, and simulate (planTron). The signed
 * transaction ID is recorded before the first broadcast; a transport error
 * re-sends exactly the same signed bytes until the transaction expires. A
 * receipt that does not arrive within `receiptTimeoutSeconds` is an unknown
 * outcome and stops the chain, as does any failure.
 */
export function applyTron(
  chain: ChainPlan,
  context: TronApplyContext,
): Promise<ChainRecord> {
  const { settings, deployer } = context
  const sleep = context.sleep ?? ((ms: number) => delay(ms))
  const pollMs = context.pollMs ?? 3000
  const polls = Math.max(
    1,
    Math.ceil((settings.receiptTimeoutSeconds * 1000) / pollMs),
  )
  const node = connectTron(context.url, context.fetch)
  const sends: Send[] = []
  const snapshot = (ending?: Ending): ChainRecord => ({
    chainId: chain.chainId,
    outcome: ending?.outcome ?? 'done',
    ...(ending && { reason: ending.reason }),
    sends: sends.map((send) => ({ ...send })),
    verification: {},
  })
  const update = (send: Send, status: Send['status']) => {
    send.status = status
    context.record(snapshot())
  }
  const signer = privateKeyToAccount(context.privateKey).address

  if (!isAddressEqual(signer, deployer)) {
    return Promise.resolve(
      snapshot({
        outcome: 'stopped',
        reason: `the key signs as ${signer}, not the deployer ${deployer}`,
      }),
    )
  }

  if (chain.problems.length > 0) {
    return Promise.resolve(
      snapshot({
        outcome: 'stopped',
        reason: `the plan has problems: ${chain.problems.join('; ')}`,
      }),
    )
  }

  /** Re-sends the same bytes on transport errors until the node answers or the transaction expires */
  function broadcast(
    body: string,
    expiration: number,
    attempt: number,
  ): Promise<Ending | 'sent'> {
    return node
      .broadcast(body)
      .then((answer): Ending | 'sent' => {
        // DUP: the node has it. After a lost answer, a rejection may only mean an earlier copy landed
        if (
          answer.accepted ||
          answer.code === 'DUP_TRANSACTION_ERROR' ||
          attempt > 0
        )
          return 'sent'

        return {
          outcome: 'stopped',
          reason: `the node rejected it: ${answer.code} ${answer.message}`,
        }
      })
      .catch((error) => {
        if (!(error instanceof TronTransportError)) throw error

        if (Date.now() >= expiration || attempt + 1 >= polls) {
          return {
            outcome: 'unknown',
            reason: `no node acknowledged it: ${error.message}`,
          }
        }

        return sleep(pollMs).then(() =>
          broadcast(body, expiration, attempt + 1),
        )
      })
  }

  function receipt(txID: string, poll: number): Promise<Ending | bigint> {
    return node
      .transactionInfo(txID)
      .catch((error) => {
        if (error instanceof TronTransportError) return undefined

        throw error
      })
      .then((info) => {
        if (info && info.result !== 'SUCCESS') {
          return {
            outcome: 'stopped' as const,
            reason: `it failed: ${info.result} ${info.message ?? ''}`.trim(),
          }
        }

        if (info) return info.blockNumber

        if (poll + 1 >= polls) {
          return {
            outcome: 'unknown' as const,
            reason: `no receipt within ${settings.receiptTimeoutSeconds}s`,
          }
        }

        return sleep(pollMs).then(() => receipt(txID, poll + 1))
      })
  }

  function confirmed(block: bigint, poll: number): Promise<Ending> {
    return node.blockNumber().then((now) => {
      if (now >= block + BigInt(settings.confirmations)) return undefined

      if (poll + 1 >= polls) {
        return {
          outcome: 'unknown',
          reason: `block ${block} has fewer than ${settings.confirmations} confirmations`,
        }
      }

      return sleep(pollMs).then(() => confirmed(block, poll + 1))
    })
  }

  function send(
    approved: InstancePlan,
    data: Hex,
    factory: Address,
  ): Promise<Ending> {
    const feeLimit = settings.tron!.feeLimitSun

    return node
      .trigger(deployer, factory, data, feeLimit)
      .then((transaction) => {
        const problem = transactionProblem(
          transaction,
          { owner: deployer, factory, data, feeLimit },
          Date.now(),
        )

        if (problem) return { outcome: 'stopped' as const, reason: problem }

        // Signed once; only these bytes are ever broadcast
        const body = JSON.stringify(
          utils.crypto.signTransaction(
            context.privateKey.slice(2),
            structuredClone(transaction),
          ),
        )
        const record: Send = {
          instance: approved.instance,
          // Tron has no nonce: the expiration (ms) bounds when this transaction can still land
          nonce: String(transaction.raw_data.expiration),
          transactionHash: `0x${transaction.txID}`,
          status: 'signed',
        }

        sends.push(record)
        context.record(snapshot())

        return broadcast(body, transaction.raw_data.expiration, 0).then(
          (sent) => {
            if (sent !== 'sent') {
              update(record, sent!.outcome === 'unknown' ? 'unknown' : 'failed')

              return sent
            }

            update(record, 'sent')

            return receipt(transaction.txID, 0)
              .then((block) =>
                typeof block === 'bigint' ? confirmed(block, 0) : block,
              )
              .then(
                (ending) =>
                  ending ??
                  liveTron({ ...chain, instances: [approved] }, context).then(
                    (after): Ending => {
                      const [now] = after.instances

                      return now.status === 'Live'
                        ? undefined
                        : {
                            outcome: 'stopped',
                            reason: `${approved.instance} is ${now.status} after deployment: ${now.reason ?? ''}`,
                          }
                    },
                  ),
              )
              .then((ending) => {
                update(
                  record,
                  ending
                    ? ending.outcome === 'unknown'
                      ? 'unknown'
                      : 'failed'
                    : 'confirmed',
                )

                return ending
              })
          },
        )
      })
  }

  function deploy(approved: InstancePlan): Promise<Ending> {
    const factory = chain.factory.address

    return planTron({ ...context, instances: [approved.instance] }).then(
      (fresh): Promise<Ending> | Ending => {
        const [now] = fresh.instances
        const target = targetOf(context, factory, approved.instance)
        const changed = (
          ['address', 'salt', 'initCodeHash', 'constructorArgs'] as const
        ).filter((field) => now[field] !== approved[field])

        // Its transaction landed in an earlier run, or another sender used the same init code
        if (now.status === 'Live') return undefined

        if (changed.length > 0) {
          return {
            outcome: 'stopped',
            reason: `${approved.instance}: ${changed.join(', ')} differ from the approved plan`,
          }
        }

        if (
          target.refusal ||
          now.status !== 'New' ||
          fresh.problems.length > 0
        ) {
          return {
            outcome: 'stopped',
            reason: `${approved.instance} cannot be sent now: ${target.refusal ?? fresh.problems.join('; ')}`,
          }
        }

        return send(approved, target.data, factory)
      },
    )
  }

  return chain.instances
    .filter(({ actions }) => actions.includes('Deploy'))
    .reduce<Promise<Ending>>(
      (previous, approved) =>
        previous.then((ending) => ending ?? deploy(approved)),
      Promise.resolve(undefined),
    )
    .catch((error): Ending => ({
      outcome: 'stopped',
      reason: describeError(error),
    }))
    .then((ending) => {
      const result = snapshot(ending)

      context.record(result)

      return result
    })
}
