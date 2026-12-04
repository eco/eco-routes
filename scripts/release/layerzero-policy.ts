import { isAddress, type Address, zeroAddress } from 'viem'
import {
  argsOn,
  contractName,
  entriesOf,
  integer,
  type ReleaseConfig,
} from './config'

export const LAYERZERO_POLICY = 'layerzero-policy.json'
export const LAYERZERO_CONTRACT =
  'contracts/prover/LayerZeroProver.sol:LayerZeroProver'

export type LayerZeroConfig = {
  sendLibrary: Address
  receiveLibrary: Address
  executor: Address
  maxMessageSizes: string[]
  requiredDVNs: Address[]
  sendConfirmations: string
  receiveConfirmations: string[]
}

export type LayerZeroPins = {
  eid: number
  endpoint: Address
  lzConfig: LayerZeroConfig
}
type Remote = { chainId: string; eid: number }
type Targets = Record<string, { remotes: Remote[]; eid?: number }>
type Topology = Record<string, { instances: string[] }>

function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${where}: missing object`)
  }

  return value as Record<string, unknown>
}

function address(value: unknown, field: string): Address {
  if (typeof value !== 'string' || value === zeroAddress || !isAddress(value)) {
    throw new Error(`${field}: expected a nonzero address`)
  }

  return value.toLowerCase() as Address
}

function positiveInt(value: unknown, max: bigint, field: string): string {
  const parsed =
    typeof value === 'string' || typeof value === 'number'
      ? integer(value)
      : undefined
  if (parsed === undefined || parsed <= 0n || parsed > max) {
    throw new Error(`${field}: expected a positive integer <= ${max}`)
  }

  return parsed.toString()
}

const MAX_U32 = 0xffffffffn
const MAX_CONFIRMATIONS = (1n << 64n) - 2n // uint64.max means NIL, not a confirmation count.

function localLibs(raw: Record<string, unknown>) {
  const { requiredDVNs } = raw
  if (!Array.isArray(requiredDVNs) || requiredDVNs.length !== 3) {
    throw new Error('expected three distinct DVNs')
  }

  const dvns = requiredDVNs.map((value) => address(value, 'requiredDVN')).sort()
  if (new Set(dvns).size !== 3) throw new Error('expected three distinct DVNs')

  return {
    sendLibrary: address(raw.sendLibrary, 'sendLibrary'),
    receiveLibrary: address(raw.receiveLibrary, 'receiveLibrary'),
    executor: address(raw.executor, 'executor'),
    requiredDVNs: dvns,
  }
}

/** Validate a canonical tuple from the release, independent of the source policy. */
export function parseLayerZeroConfig(
  value: unknown,
  domains: number,
): LayerZeroConfig {
  const raw = record(value, 'lzConfig')
  const { sendLibrary, receiveLibrary, executor, requiredDVNs } = localLibs(raw)
  const perDomain = (key: string, max: bigint): string[] => {
    const list = raw[key]
    if (!Array.isArray(list) || list.length !== domains) {
      throw new Error(
        `lzConfig.${key}: expected one value for each of ${domains} domains`,
      )
    }

    return list.map((item, index) =>
      positiveInt(item, max, `lzConfig.${key}[${index}]`),
    )
  }

  return {
    sendLibrary,
    receiveLibrary,
    executor,
    maxMessageSizes: perDomain('maxMessageSizes', MAX_U32),
    requiredDVNs,
    sendConfirmations: positiveInt(
      raw.sendConfirmations,
      MAX_CONFIRMATIONS,
      'lzConfig.sendConfirmations',
    ),
    receiveConfirmations: perDomain('receiveConfirmations', MAX_CONFIRMATIONS),
  }
}

function domainsOf(
  config: ReleaseConfig,
  instance: string,
  chain: string,
): Remote[] {
  return entriesOf(argsOn(config.production[instance], chain).domainConfig).map(
    (value) => {
      const row = record(value, `${instance} domainConfig`)
      return {
        chainId: positiveInt(
          row.chainId,
          (1n << 64n) - 1n,
          `${instance} chainId`,
        ),
        eid: Number(positiveInt(row.domain, MAX_U32, `${instance} eid`)),
      }
    },
  )
}

/** Use the released domain tables and destination hosts, never the policy's topology. */
export function layerZeroTargets(
  config: ReleaseConfig,
  topology: Topology,
): Targets {
  const domains = Object.entries(topology).flatMap(([chain, { instances }]) => {
    const instance = instances.find(
      (name) =>
        contractName(config.production[name].contract) === 'LayerZeroProver',
    )
    return instance
      ? [[chain, domainsOf(config, instance, chain)] as const]
      : []
  })
  const eids = new Map<string, number>()
  for (const [, paths] of domains) {
    for (const { chainId, eid } of paths) {
      const existing = eids.get(chainId)
      if (existing !== undefined && existing !== eid)
        throw new Error(`LayerZero: inconsistent EID for chain ${chainId}`)
      eids.set(chainId, eid)
    }
  }

  return Object.fromEntries(
    domains.map(([chain, paths]) => [
      chain,
      {
        eid: eids.get(chain),
        remotes: paths.filter(({ chainId }) => chainId !== chain),
      },
    ]),
  )
}

export class MissingLayerZeroPolicyError extends Error {
  constructor(
    readonly chains: ReadonlySet<string>,
    details: string[],
  ) {
    super(`${LAYERZERO_POLICY}:\n${details.join('\n')}`)
  }
}

export function resolveLayerZeroPolicy(
  value: unknown,
  targets: Targets,
): Record<string, LayerZeroPins> {
  const input = record(value, LAYERZERO_POLICY)
  if (input.schema !== 1)
    throw new Error(`${LAYERZERO_POLICY}: expected schema 1`)

  const chains = record(input.chains, `${LAYERZERO_POLICY}.chains`)
  const defaultMax = positiveInt(
    input.maxMessageSize,
    MAX_U32,
    `${LAYERZERO_POLICY}.maxMessageSize`,
  )
  const errors: string[] = []
  const missing = new Set<string>()
  const omissions: string[] = []
  const policyFor = (chain: string, eid: number | undefined, what: string) => {
    if (chains[chain] === undefined) {
      missing.add(chain)
      omissions.push(`${what}: missing policy row`)

      return
    }
    try {
      const row = record(chains[chain], what)
      const actual = Number(positiveInt(row.eid, MAX_U32, `${what} EID`))
      if (eid !== undefined && eid !== actual)
        throw new Error(`${what}: expected EID ${eid}, got ${actual}`)

      return row
    } catch (error) {
      errors.push((error as Error).message)
    }
  }
  const pins: Record<string, LayerZeroPins> = {}

  for (const [chain, { eid, remotes }] of Object.entries(targets)) {
    const local = policyFor(chain, eid, `${chain} LayerZero local policy`)
    const remoteRows = remotes.flatMap(({ chainId, eid: remoteEid }) => {
      const row = policyFor(
        chainId,
        remoteEid,
        `${chain} LayerZero remote ${chainId} (EID ${remoteEid})`,
      )

      return row ? [row] : []
    })
    if (!local) continue

    try {
      pins[chain] = {
        eid: Number(positiveInt(local.eid, MAX_U32, 'EID')),
        endpoint: address(local.endpoint, 'endpoint'),
        lzConfig: parseLayerZeroConfig(
          {
            ...local,
            maxMessageSizes: remoteRows.map(
              (row) => row.maxMessageSize ?? defaultMax,
            ),
            sendConfirmations: local.confirmations,
            receiveConfirmations: remoteRows.map((row) => row.confirmations),
          },
          remoteRows.length,
        ),
      }
    } catch (error) {
      errors.push(`${chain} LayerZero policy: ${(error as Error).message}`)
    }
  }

  if (errors.length > 0)
    throw new Error(
      `${LAYERZERO_POLICY}:\n${[...errors, ...omissions].join('\n')}`,
    )
  if (missing.size > 0)
    throw new MissingLayerZeroPolicyError(missing, omissions)

  return pins
}
