/**
 * deployments/chains.json: how to reach each chain and the deployment inputs
 * its instances take. The release decides which instance is on which chain;
 * this file may only supply settings for them, so its schema is strict.
 */
import { createHash } from 'crypto'
import * as fs from 'fs'
import { isAddress, type Address } from 'viem'
import { TRON_CHAIN_ID } from '../release/config'
import { pinnedInputs } from '../release/protocol-pins'
import {
  CHAINS_FILE_SCHEMA,
  EXPLORER_TYPES,
  type ChainSettings,
  type ChainsFile,
  type Environment,
  type LoadedRelease,
} from './types'

const HASH = /^0x[0-9a-f]{64}$/
const CHAIN_ID = /^[1-9][0-9]*$/
const ALCHEMY_NETWORK = /^[a-z0-9-]+$/

export function readChainsFile(file: string): {
  chains: ChainsFile
  sha256: string
} {
  const bytes = fs.readFileSync(file)

  return {
    chains: JSON.parse(bytes.toString('utf8')),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

type Json = Record<string, unknown>

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown, minimum: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum

const isPositive = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

/** Names `value` has beyond `allowed`, and `required` names it lacks */
function keyProblems(
  where: string,
  value: Json,
  required: string[],
  optional: string[] = [],
): string[] {
  const allowed = [...required, ...optional]
  const extra = Object.keys(value).filter((key) => !allowed.includes(key))
  const missing = required.filter((key) => !(key in value))

  return [
    ...extra.map((key) => `${where}: unknown field ${key}`),
    ...missing.map((key) => `${where}: missing ${key}`),
  ]
}

function rpcProblems(where: string, rpc: unknown): string[] {
  if (!isObject(rpc)) return [`${where}.rpc must be an object`]

  if (rpc.provider === 'alchemy') {
    return [
      ...keyProblems(`${where}.rpc`, rpc, ['provider', 'network']),
      ...(typeof rpc.network === 'string' && ALCHEMY_NETWORK.test(rpc.network)
        ? []
        : [`${where}.rpc.network must be an Alchemy network name`]),
    ]
  }

  if (rpc.provider === 'public') {
    return [
      ...keyProblems(`${where}.rpc`, rpc, ['provider', 'url']),
      ...(typeof rpc.url === 'string' && rpc.url.startsWith('https://')
        ? []
        : [`${where}.rpc.url must be an https URL without a key`]),
    ]
  }

  return [`${where}.rpc.provider must be alchemy or public`]
}

function feeProblems(where: string, chainId: string, chain: Json): string[] {
  if (chainId === TRON_CHAIN_ID) {
    const { tron } = chain

    return isObject(tron)
      ? [
          ...keyProblems(`${where}.tron`, tron, ['feeLimitSun']),
          ...(isCount(tron.feeLimitSun, 1)
            ? []
            : [`${where}.tron.feeLimitSun must be a positive integer`]),
        ]
      : [`${where}: Tron needs tron.feeLimitSun`]
  }

  const { gas } = chain
  if (!isObject(gas)) return [`${where}: an EVM chain needs gas`]

  return [
    ...keyProblems(`${where}.gas`, gas, [
      'maxFeePerGasGwei',
      'maxPriorityFeePerGasGwei',
      'limitMultiplierPercent',
    ]),
    ...(['maxFeePerGasGwei', 'maxPriorityFeePerGasGwei'] as const)
      .filter((field) => !isPositive(gas[field]))
      .map((field) => `${where}.gas.${field} must be a positive number`),
    ...(isCount(gas.limitMultiplierPercent, 100)
      ? []
      : [
          `${where}.gas.limitMultiplierPercent must be an integer of at least 100`,
        ]),
  ]
}

function explorerProblems(where: string, explorers: unknown): string[] {
  if (!Array.isArray(explorers)) return [`${where}.explorers must be a list`]

  const types = explorers.map((explorer) => explorer?.type)
  const repeated = types.filter((type, index) => types.indexOf(type) !== index)

  return [
    ...repeated.map((type) => `${where}.explorers lists ${type} twice`),
    ...explorers.flatMap((explorer, index) => {
      const at = `${where}.explorers[${index}]`
      if (!isObject(explorer)) return [`${at} must be an object`]

      const isBlockscout = explorer.type === 'blockscout'

      return [
        ...keyProblems(at, explorer, [
          'type',
          'required',
          ...(isBlockscout ? ['url'] : []),
        ]),
        ...(EXPLORER_TYPES.some((type) => type === explorer.type)
          ? []
          : [`${at}.type must be one of ${EXPLORER_TYPES.join(', ')}`]),
        ...(typeof explorer.required === 'boolean'
          ? []
          : [`${at}.required must be true or false`]),
        ...(isBlockscout &&
        !(
          typeof explorer.url === 'string' &&
          explorer.url.startsWith('https://')
        )
          ? [`${at}.url must be the instance's https URL`]
          : []),
      ]
    }),
  ]
}

/**
 * The deployment inputs one chain gives: only the instances the release
 * puts on it, with their deployment arguments not pinned by the release.
 * Each input is an address that is not one of the release's own.
 */
function contractProblems(
  where: string,
  chainId: string,
  contracts: unknown,
  release: LoadedRelease,
): string[] {
  if (!isObject(contracts)) return [`${where}.contracts must be an object`]

  const hosted = release.topology[chainId]?.instances ?? []
  const ours = new Set(
    Object.values(release.addresses.production).flatMap((record) => [
      record.address.toLowerCase(),
      ...Object.values(record.chains).map(({ address }) =>
        address.toLowerCase(),
      ),
    ]),
  )

  return [
    ...keyProblems(`${where}.contracts`, contracts, hosted),
    ...hosted
      .filter((name) => name in contracts)
      .flatMap((name) => {
        const inputs = contracts[name]
        const at = `${where}.contracts.${name}`
        if (!isObject(inputs)) return [`${at} must be an object`]
        const fixed = pinnedInputs(release.protocolPins, chainId, name)

        return [
          ...keyProblems(
            at,
            inputs,
            (release.config.production[name].deployArgs ?? []).filter(
              (input) => !Object.prototype.hasOwnProperty.call(fixed, input),
            ),
          ),
          ...Object.entries(inputs)
            .filter(
              ([, value]) => !(typeof value === 'string' && isAddress(value)),
            )
            .map(([input]) => `${at}.${input} must be an address`),
          ...Object.entries(inputs)
            .filter(
              ([, value]) =>
                typeof value === 'string' && ours.has(value.toLowerCase()),
            )
            .map(
              ([input]) =>
                `${at}.${input} is an address of this release; the chain file holds only external inputs`,
            ),
        ]
      }),
  ]
}

function chainProblems(
  chainId: string,
  chain: unknown,
  release: LoadedRelease,
): string[] {
  const where = `chains.json production.${chainId}`
  if (!CHAIN_ID.test(chainId)) return [`${where}: not a chain ID`]
  if (!isObject(chain)) return [`${where} must be an object`]

  const fee = chainId === TRON_CHAIN_ID ? 'tron' : 'gas'

  return [
    ...keyProblems(where, chain, [
      'name',
      'genesisHash',
      'rpc',
      'confirmations',
      'receiptTimeoutSeconds',
      fee,
      'explorers',
      'contracts',
    ]),
    ...(typeof chain.name === 'string' && chain.name.length > 0
      ? []
      : [`${where}.name must be a name`]),
    ...(typeof chain.genesisHash === 'string' && HASH.test(chain.genesisHash)
      ? []
      : [`${where}.genesisHash must be a lowercase 32-byte hash`]),
    ...rpcProblems(where, chain.rpc),
    ...(isCount(chain.confirmations, 1)
      ? []
      : [`${where}.confirmations must be a positive integer`]),
    ...(isCount(chain.receiptTimeoutSeconds, 1)
      ? []
      : [`${where}.receiptTimeoutSeconds must be a positive integer`]),
    ...feeProblems(where, chainId, chain),
    ...explorerProblems(where, chain.explorers),
    ...contractProblems(where, chainId, chain.contracts, release),
  ]
}

/**
 * Every problem of the chain file for the selected chains. A chain the
 * release does not host cannot be selected: the file cannot add members.
 */
export function chainsFileProblems(
  file: unknown,
  release: LoadedRelease,
  environment: Environment,
  selected: string[],
): string[] {
  if (!isObject(file)) return ['chains.json must be an object']

  const environments = file[environment]
  const head = [
    ...keyProblems('chains.json', file, ['schema', environment]),
    ...(file.schema === CHAINS_FILE_SCHEMA
      ? []
      : [`chains.json schema must be ${CHAINS_FILE_SCHEMA}`]),
  ]
  if (!isObject(environments))
    return [...head, `chains.json has no ${environment}`]

  return [
    ...head,
    ...selected
      .filter((chainId) => !(chainId in release.topology))
      .map(
        (chainId) => `chain ${chainId} is not in release v${release.version}`,
      ),
    ...selected
      .filter((chainId) => !(chainId in environments))
      .map((chainId) => `chains.json ${environment} has no chain ${chainId}`),
    ...Object.entries(environments).flatMap(([chainId, chain]) =>
      chainProblems(chainId, chain, release),
    ),
  ]
}

/**
 * The RPC URL of one chain. `DEPLOYER_RPC_<chainId>` overrides it, for local
 * chains. The result may contain a key: never print it.
 */
export function rpcUrl(
  chainId: string,
  settings: ChainSettings,
  env: typeof process.env = process.env,
): string {
  const override = env[`DEPLOYER_RPC_${chainId}`]
  if (override) return override

  if (settings.rpc.provider === 'public') return settings.rpc.url

  const key = env.ALCHEMY_API_KEY
  if (!key) throw new Error(`chain ${chainId} needs ALCHEMY_API_KEY`)

  return `https://${settings.rpc.network}.g.alchemy.com/v2/${key}`
}

/** The deployment inputs of one instance on one chain, for `encodeArgs` */
export function inputsOf(
  settings: ChainSettings,
  instance: string,
): Record<string, Address> {
  return settings.contracts[instance] ?? {}
}
