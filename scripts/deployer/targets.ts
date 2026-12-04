/**
 * What deploying one released instance on one EVM chain means: the factory
 * call that creates it at the release's address, from the release's bytes,
 * the release's arguments and any operational deployment inputs. Nothing
 * here reads a chain.
 */
import * as fs from 'fs'
import * as path from 'path'
import {
  concat,
  encodeFunctionData,
  keccak256,
  parseAbi,
  type Address,
  type Hex,
} from 'viem'
import { constructorInputs, encodeArgs, resolveArgs } from '../release/args'
import { PORTAL_CREATES } from '../release/build'
import { argsOn, references, type Args } from '../release/config'
import {
  create3Address,
  create2Address,
  guardedSalt,
  type AddressesFile,
  type InstanceRecord,
} from '../release/derive'
import { pinnedInputs } from '../release/protocol-pins'
import type { ChainSettings, Created, LoadedRelease } from './types'

type PortalCreation = keyof typeof PORTAL_CREATES

export const CREATEX_ABI = parseAbi([
  'function deployCreate2(bytes32 salt, bytes initCode) payable returns (address)',
  'function deployCreate3(bytes32 salt, bytes initCode) payable returns (address)',
])

/** One instance's deployment on one chain, before any chain is read */
export interface Target {
  instance: string
  contract: string
  record: InstanceRecord
  initCode: Hex
  initCodeHash: Hex
  constructorArgs: Hex
  constructor: Record<string, unknown>
  /** Same-chain instances its constructor refers to */
  dependencies: string[]
  /** The CreateX call that creates it */
  call: { to: Address; data: Hex }
  expectedRuntimeCodeHash?: Hex
  /** Contracts its constructor creates, with the hash wiring.json publishes */
  created: Omit<Created, 'runtimeCodeHash'>[]
  createdHashes: Hex[]
}

/** The record of an instance as it applies on one chain */
export function recordOn(
  addresses: AddressesFile,
  name: string,
  chain: string,
): InstanceRecord {
  const record = addresses.production[name]

  return record.chains[chain] ?? record
}

/** `@Name` → that instance's address on one chain, for every instance of the release */
function addressesOn(
  release: LoadedRelease,
  chain: string,
): Record<string, Address> {
  return Object.fromEntries(
    Object.keys(release.config.production).map((name) => [
      name,
      recordOn(release.addresses, name, chain).address,
    ]),
  )
}

/** The release's arguments, with each deployment input named `$input` */
function argumentsOn(
  release: LoadedRelease,
  name: string,
  chain: string,
): Args {
  const instance = release.config.production[name]

  return {
    ...argsOn(instance, chain),
    ...Object.fromEntries(
      (instance.deployArgs ?? []).map((input) => [input, `$${input}`]),
    ),
  }
}

interface WiredContract {
  runtimeCodeHash?: Hex
  creates?: Record<string, { address: Address; runtimeCodeHash: Hex }>
}

/** Runtime evidence published for this instance and its constructor's children. */
function wiringOf(
  release: LoadedRelease,
  name: string,
  chain: string,
): Pick<Target, 'expectedRuntimeCodeHash' | 'created' | 'createdHashes'> {
  const wiring = JSON.parse(
    fs.readFileSync(path.join(release.dir, 'wiring.json'), 'utf8'),
  )
  const wired: WiredContract | undefined =
    wiring.chains?.[chain]?.contracts?.[name]
  const creates = Object.entries(wired?.creates ?? {}).filter(
    (entry): entry is [PortalCreation, Created] => entry[0] in PORTAL_CREATES,
  )

  return {
    expectedRuntimeCodeHash: wired?.runtimeCodeHash,
    created: creates.map(([creation, { address }]) => ({
      contract: PORTAL_CREATES[creation].contract,
      address,
    })),
    createdHashes: creates.map(([, { runtimeCodeHash }]) => runtimeCodeHash),
  }
}

/** Where the factory call puts the init code; it must be the release's address */
function factoryAddress(
  record: InstanceRecord,
  deployer: Address,
  initCodeHash: Hex,
): Address {
  const guarded = guardedSalt(deployer, record.salt)

  return record.kind === 'create3'
    ? create3Address(guarded)
    : create2Address(guarded, initCodeHash)
}

/**
 * The deployment of `name` on EVM chain `chain`. Fails closed when the bytes
 * the release and the chain file give would land anywhere but the release's
 * address.
 */
export function targetOf(
  release: LoadedRelease,
  settings: ChainSettings,
  name: string,
  chain: string,
): Target {
  const instance = release.config.production[name]
  const record = recordOn(release.addresses, name, chain)
  const { abi, bytecode } = release.artifacts[instance.contract]
  const args = argumentsOn(release, name, chain)
  const context = {
    addresses: addressesOn(release, chain),
    self: record.address,
    inputs: {
      ...settings.contracts[name],
      ...pinnedInputs(release.protocolPins, chain, name),
    },
    chainId: Number(chain),
  }
  const constructorArgs = encodeArgs(constructorInputs(abi), args, context)
  const initCode = concat([bytecode.object, constructorArgs])
  const initCodeHash = keccak256(initCode)
  const wiring = wiringOf(release, name, chain)

  if (record.kind === 'tron-create2') {
    throw new Error(`${name} is a Tron instance; the Tron deployer handles it`)
  }

  if (record.initCodeHash && record.initCodeHash !== initCodeHash) {
    throw new Error(
      `${name} on chain ${chain}: the init code is not the one its address commits to`,
    )
  }

  if (
    factoryAddress(record, release.manifest.deployer, initCodeHash) !==
    record.address
  ) {
    throw new Error(
      `${name} on chain ${chain}: CreateX would not put it at ${record.address}`,
    )
  }

  return {
    instance: name,
    contract: instance.contract,
    record,
    initCode,
    initCodeHash,
    constructorArgs,
    constructor: resolveArgs(constructorInputs(abi), args, context),
    dependencies: references(args).filter((dependency) =>
      release.topology[chain]?.instances.includes(dependency),
    ),
    call: {
      to: release.manifest.factories.createx.address,
      data: encodeFunctionData({
        abi: CREATEX_ABI,
        functionName:
          record.kind === 'create3' ? 'deployCreate3' : 'deployCreate2',
        args: [record.salt, initCode],
      }),
    },
    ...wiring,
  }
}
