/**
 * The shapes the deployer's commands exchange: the operational chain file,
 * the plan (what reviewers approve) and the run record. Everything else in
 * scripts/deployer reads or writes these.
 */
import type { Abi, Address, Hex } from 'viem'
import type { ReleaseConfig } from '../release/config'
import type { AddressesFile, Kind } from '../release/derive'
import type { ProtocolPins } from '../release/protocol-pins'

/** The fields of release-manifest.json the deployer reads */
export interface ReleaseManifest {
  version: string
  previousVersion: string | null
  source: { repository: string; commit: string; deployTag: string }
  toolchain: { solc: string; foundry: string }
  factories: {
    createx: { address: Address; runtimeCodeHash: Hex }
    tronCreate2?: { chainId: string; address: Address; runtimeCodeHash: Hex }
  }
  deployer: Address
  assets: Record<string, string>
}

/** `<Contract>.artifact.json` */
export interface Artifact {
  abi: Abi
  bytecode: { object: Hex }
  deployedBytecode: {
    object: Hex
    immutableReferences?: Record<string, { start: number; length: number }[]>
  }
}

/** A published release whose assets `check` accepted */
export interface LoadedRelease {
  dir: string
  version: string
  manifest: ReleaseManifest
  manifestSha256: string
  addresses: AddressesFile
  /** resolved-instances.json: the release configuration with its Solana peers resolved */
  config: ReleaseConfig
  topology: Record<string, { name: string; instances: string[] }>
  protocolPins: ProtocolPins
  /** By `<source path>:<contract name>` */
  artifacts: Record<string, Artifact>
  /** Parsed `<Contract>.standard-json-input.json` of a released contract */
  standardJsonInput: (contract: string) => unknown
}

export const CHAINS_FILE_SCHEMA = 1
export const PLAN_SCHEMA = 1

/** The environments the chain file may define; the release derives `production` only */
export const ENVIRONMENTS = ['production'] as const
export type Environment = (typeof ENVIRONMENTS)[number]

export const EXPLORER_TYPES = ['sourcify', 'etherscan', 'blockscout'] as const
export type ExplorerType = (typeof EXPLORER_TYPES)[number]

export interface ExplorerSettings {
  type: ExplorerType
  /** Blockscout: the chain's instance, e.g. https://base.blockscout.com. Others use their public API */
  url?: string
  /** A chain's verification succeeds when every required explorer has verified */
  required: boolean
}

/**
 * How the deployer reaches a chain. No URL holds a secret: an Alchemy
 * network is joined with ALCHEMY_API_KEY at run time.
 */
export type RpcSettings =
  { provider: 'alchemy'; network: string } | { provider: 'public'; url: string }

export interface GasSettings {
  /** Fee cap per gas; a plan fails when the chain's base fee is above it */
  maxFeePerGasGwei: number
  maxPriorityFeePerGasGwei: number
  /** Gas limit sent = fork-replay gas used × this / 100 */
  limitMultiplierPercent: number
}

/** Tron fees: energy is paid in TRX up to this limit per transaction */
export interface TronFeeSettings {
  feeLimitSun: number
}

/** One chain's operational settings and deployment inputs */
export interface ChainSettings {
  name: string
  /** Hash of block 0; a plan refuses an RPC whose chain has another */
  genesisHash: Hex
  rpc: RpcSettings
  /** Blocks after inclusion before a deployment counts as confirmed */
  confirmations: number
  /** Seconds to wait for a receipt before the outcome is unknown */
  receiptTimeoutSeconds: number
  gas?: GasSettings
  tron?: TronFeeSettings
  explorers: ExplorerSettings[]
  /**
   * Operational deployment inputs by instance: the instance's `deployArgs`
   * not supplied by the release, each an address. Only instances hosted on
   * this chain may appear.
   */
  contracts: Record<string, Record<string, Address>>
}

export interface ChainsFile {
  schema: typeof CHAINS_FILE_SCHEMA
  production: Record<string, ChainSettings>
}

/**
 * Statuses, plan §4.7.2. `New`: nothing at the address and it can be
 * deployed. `Live`: the chain's code and constructor-written slots equal the
 * fork replay. `Foreign`: other code at the address. `Pending`: the deployer
 * has a transaction in flight on the chain. `Unsupported`: a preflight, a
 * replay or a dependency failed, or the instance is unchanged since the
 * previous release yet missing.
 */
export const STATUSES = [
  'New',
  'Live',
  'Foreign',
  'Pending',
  'Unsupported',
] as const
export type Status = (typeof STATUSES)[number]

export type Action = 'Deploy' | 'Verify'

/** A contract the instance's constructor creates, verified on explorers like the instance */
export interface Created {
  /** `<source path>:<contract name>`, found in the instance's standard JSON input */
  contract: string
  address: Address
  runtimeCodeHash: Hex
}

export interface InstancePlan {
  instance: string
  /** `<source path>:<contract name>` */
  contract: string
  kind: Kind
  address: Address
  salt: Hex
  initCodeHash: Hex
  /** ABI-encoded constructor arguments, as explorers want them */
  constructorArgs: Hex
  /** The same arguments decoded, for reviewers */
  constructor: Record<string, unknown>
  /** Instance names this one refers to on this chain */
  dependencies: string[]
  status: Status
  /** Why the status is not `New` or `Live` */
  reason?: string
  actions: Action[]
  /** The fork replay's result, which `Live` and every deployment are compared with */
  expected: {
    runtimeCodeHash: Hex
    /** Storage slot → value the constructor wrote at the address */
    slots: Record<Hex, Hex>
  }
  /** Raw deployed runtime observed for a Live TVM instance, never the masked template. */
  observedRuntimeCodeHash?: Hex
  /** Gas the replay used, decimal */
  gasUsed: string
  created: Created[]
  /** Storage the constructor wrote in other contracts, e.g. LayerZero's delegate; shown to reviewers */
  external?: Record<Address, Record<Hex, Hex>>
}

export interface ChainPlan {
  chainId: string
  name: string
  genesisHash: Hex
  /** The block every read was pinned to; not hashed */
  block: string
  factory: { address: Address; runtimeCodeHash: Hex }
  gas?: GasSettings
  tron?: TronFeeSettings
  instances: InstancePlan[]
  /** Why this chain cannot be approved; empty when it can */
  problems: string[]
  /** Wei (EVM) or sun (Tron) the deployments may cost at the fee cap; not hashed */
  required: string
  /** The deployer's balance at the pinned block; not hashed */
  balance: string
  hash: Hex
}

export interface Plan {
  schema: typeof PLAN_SCHEMA
  version: string
  environment: Environment
  /** SHA-256 of release-manifest.json, which binds every other asset */
  manifestSha256: string
  /** The `deploy/v<version>` commit the tools ran from */
  deployCommit: string
  chainsFile: { sha256: string; ref: string }
  deployer: Address
  selection: { chains: string[]; contracts: string[] }
  chains: Record<string, ChainPlan>
  /** SHA-256 of the canonical map chain ID → chain hash; the value reviewers approve */
  combinedHash: Hex
  /** No chain has a problem */
  approvable: boolean
}

/** What happened on one chain during apply, written before and after every send */
export interface ChainRecord {
  chainId: string
  outcome: 'done' | 'stopped' | 'unknown' | 'skipped'
  reason?: string
  sends: {
    instance: string
    nonce: string
    transactionHash: Hex
    status: 'signed' | 'sent' | 'confirmed' | 'failed' | 'unknown'
  }[]
  verification: Record<string, 'verified' | 'pending' | 'failed'>
}
