import {
  concat,
  getAddress,
  keccak256,
  pad,
  toFunctionSelector,
  type Address,
  type Hex,
} from 'viem'
import { integer, TRON_CHAIN_ID } from '../release/config'
import { pinGroup } from '../release/protocol-pins'
import { rpcUrl } from './chains'
import { hyperlaneIsmPin } from './hyperlane-ism'
import {
  verifyBornLockedLayerZero,
  verifyLayerZeroDomains,
  type BornLockedLayerZeroInput,
} from './layerzero-pins'
import { describeError } from './redact'
import { readClient } from './rpc'
import type { ChainPlan, ChainSettings, LoadedRelease, Plan } from './types'

type Protocols = LoadedRelease['protocolPins']['chains'][string]

export interface PinReader {
  code: (address: Address) => Promise<Hex | undefined>
  storage: (address: Address, slot: Hex) => Promise<Hex | undefined>
  call: (address: Address, data: Hex) => Promise<Hex | undefined>
}

interface RuntimePin {
  address: Address
  runtimeCodeHash: Hex
}

type ProxyPin =
  | { kind: 'none' }
  | {
      kind: 'eip1967' | 'zeppelinos' | 'eip1167' | 'eip3448'
      implementation: RuntimePin
    }
  | { kind: 'eip1967-beacon'; beacon: RuntimePin; implementation: RuntimePin }

type ExternalPin = RuntimePin & { proxy: ProxyPin }

const SLOTS = {
  eip1967: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  beacon: '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50',
  zeppelinos:
    '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3',
} as const

interface ChainTargets {
  instances: (RuntimePin & { name: string })[]
  hyperlane?: NonNullable<Protocols['hyperlane']> & { recipient: Address }
  cctp?: Protocols['cctp']
  ccip?: NonNullable<Protocols['ccip']> & { recipient: Address }
  layerzero?: BornLockedLayerZeroInput & { remoteChainIds?: readonly bigint[] }
}

function lockedLayerZeroPins(
  reader: PinReader,
  target: NonNullable<ChainTargets['layerzero']>,
) {
  const { endpoint, lzConfig } = target

  return Promise.all([
    verifyBornLockedLayerZero(reader, target),
    target.remoteChainIds &&
      verifyLayerZeroDomains(reader, target, target.remoteChainIds),
    externalPin(reader, endpoint, 'LayerZero EndpointV2'),
    externalPin(reader, lzConfig.sendLibrary, 'LayerZero send library'),
    externalPin(reader, lzConfig.receiveLibrary, 'LayerZero receive library'),
  ]).then(
    ([observed, , endpointCode, sendLibraryCode, receiveLibraryCode]) => ({
      ...observed,
      endpointCode,
      sendLibraryCode,
      receiveLibraryCode,
    }),
  )
}

function addressWord(
  value: Hex | undefined,
  what: string,
): Address | undefined {
  if (!value || !/^0x0{24}[0-9a-f]{40}$/i.test(value)) {
    throw new Error(`${what}: missing or malformed address word`)
  }

  if (BigInt(value) !== 0n) return getAddress(`0x${value.slice(-40)}`)
}

function readAddress(
  reader: PinReader,
  address: Address,
  signature: string,
  data: Hex = '0x',
): Promise<Address> {
  return reader
    .call(address, concat([toFunctionSelector(signature), data]))
    .then((value) => {
      const result = addressWord(value, `${address} ${signature}`)

      if (!result) throw new Error(`${address} ${signature}: zero address`)

      return result
    })
}

function requireAddress(
  actual: Address,
  expected: Address,
  what: string,
): void {
  if (actual.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`${what}: observed ${actual}, release pins ${expected}`)
  }
}

function readCode(
  reader: PinReader,
  address: Address,
  what: string,
): Promise<Hex> {
  return reader.code(address).then((code) => {
    if (!code || !/^0x(?:[0-9a-f]{2})+$/i.test(code)) {
      throw new Error(`${what} has no valid runtime code at ${address}`)
    }

    return code
  })
}

function runtimePin(
  reader: PinReader,
  address: Address,
  what: string,
): Promise<RuntimePin> {
  return readCode(reader, address, what).then((code) => ({
    address,
    runtimeCodeHash: keccak256(code),
  }))
}

/** A delegating runtime with no recognised implementation is not a direct pin. */
function hasDelegation(code: Hex): boolean {
  if (code.startsWith('0xef0100')) return true

  const bytes = Buffer.from(code.slice(2), 'hex')
  const metadata = bytes.length >= 2 ? bytes.readUInt16BE(bytes.length - 2) : 0
  const start = bytes.length - metadata - 2
  const end =
    metadata > 0 && start >= 0 && (bytes[start] & 0xe0) === 0xa0
      ? start
      : bytes.length

  for (let i = 0; i < end; i += 1) {
    const op = bytes[i]

    if (op === 0xf2 || op === 0xf4) return true

    if (op >= 0x60 && op <= 0x7f) i += op - 0x5f
  }

  return false
}

function proxyPin(
  reader: PinReader,
  address: Address,
  code: Hex,
): Promise<ProxyPin> {
  const implementation = (at: Address) => {
    if (at.toLowerCase() === address.toLowerCase()) {
      throw new Error(`${address}: proxy delegates to itself`)
    }

    return runtimePin(reader, at, 'proxy implementation')
  }
  const clone =
    /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(
      code,
    )

  if (clone) {
    return implementation(getAddress(`0x${clone[1]}`)).then((pin) => ({
      kind: 'eip1167',
      implementation: pin,
    }))
  }

  // Hyperlane deploys static ISMs with the ERC-3448 metadata proxy.
  const meta =
    /^0x363d3d373d3d3d3d60368038038091363936013d73([0-9a-f]{40})5af43d3d93803e603457fd5bf3([0-9a-f]*)$/i.exec(
      code,
    )

  if (meta) {
    const tail = meta[2]

    if (
      tail.length < 64 ||
      BigInt(`0x${tail.slice(-64)}`) !== BigInt((tail.length - 64) / 2)
    ) {
      throw new Error(`${address}: malformed ERC-3448 metadata`)
    }

    return implementation(getAddress(`0x${meta[1]}`)).then((pin) => ({
      kind: 'eip3448',
      implementation: pin,
    }))
  }

  const slot = (key: keyof typeof SLOTS) =>
    reader
      .storage(address, SLOTS[key])
      .then((value) => addressWord(value, `${address} ${key} slot`))

  return Promise.all([
    slot('eip1967'),
    slot('beacon'),
    slot('zeppelinos'),
  ]).then(([erc1967, beacon, legacy]) => {
    if ([erc1967, beacon, legacy].filter(Boolean).length > 1) {
      throw new Error(`${address}: ambiguous proxy implementation slots`)
    }

    const direct = erc1967 ?? legacy

    if (direct) {
      return implementation(direct).then((pin) => ({
        kind: erc1967 ? 'eip1967' : 'zeppelinos',
        implementation: pin,
      }))
    }

    if (beacon) {
      return Promise.all([
        runtimePin(reader, beacon, 'proxy beacon'),
        readAddress(reader, beacon, 'implementation()').then(implementation),
      ]).then(([beaconPin, implementationPin]) => ({
        kind: 'eip1967-beacon',
        beacon: beaconPin,
        implementation: implementationPin,
      }))
    }

    if (hasDelegation(code))
      throw new Error(`${address}: unrecognised proxy implementation`)

    return { kind: 'none' }
  })
}

function externalPin(
  reader: PinReader,
  address: Address,
  what: string,
): Promise<ExternalPin> {
  return readCode(reader, address, what).then((code) =>
    proxyPin(reader, address, code).then((proxy) => ({
      address,
      runtimeCodeHash: keccak256(code),
      proxy,
    })),
  )
}

function hyperlanePins(
  reader: PinReader,
  { mailbox, recipient }: NonNullable<ChainTargets['hyperlane']>,
) {
  return readAddress(reader, recipient, 'MAILBOX()').then((actual) => {
    requireAddress(actual, mailbox, 'Hyperlane prover mailbox')

    // Mailbox itself resolves the recipient override or the default fallback.
    return Promise.all([
      externalPin(reader, actual, 'Hyperlane Mailbox'),
      readAddress(reader, actual, 'recipientIsm(address)', pad(recipient)).then(
        (ism) => hyperlaneIsmPin(reader, ism, externalPin),
      ),
    ]).then(([mailboxPin, ism]) => ({ recipient, mailbox: mailboxPin, ism }))
  })
}

function cctpPins(
  reader: PinReader,
  inputs: NonNullable<ChainTargets['cctp']>,
) {
  return Promise.all([
    readAddress(reader, inputs.tokenMessenger, 'localMessageTransmitter()'),
    readAddress(reader, inputs.tokenMessenger, 'localMinter()'),
  ]).then(([transmitter, minter]) => {
    requireAddress(
      transmitter,
      inputs.messageTransmitter,
      'CCTP TokenMessenger transmitter',
    )
    requireAddress(minter, inputs.tokenMinter, 'CCTP TokenMessenger minter')

    return Promise.all(
      Object.entries(inputs).map(([role, address]) =>
        externalPin(reader, address, `CCTP ${role}`).then(
          (pin) => [role, pin] as const,
        ),
      ),
    ).then(Object.fromEntries)
  })
}

function ccipPin(
  reader: PinReader,
  { router, recipient }: NonNullable<ChainTargets['ccip']>,
) {
  return readAddress(reader, recipient, 'ROUTER()').then((actual) => {
    requireAddress(actual, router, 'CCIP prover router')

    return externalPin(reader, actual, 'CCIP Router').then((pin) => ({
      recipient,
      router: pin,
    }))
  })
}

export function layerZeroTarget(
  {
    address,
    constructor: { domainConfig },
  }: Pick<ChainPlan['instances'][number], 'address' | 'constructor'>,
  policy: Protocols['layerzero'],
  blockNumber: bigint,
): BornLockedLayerZeroInput & { remoteChainIds: bigint[] } {
  if (!policy || !Array.isArray(domainConfig)) {
    throw new Error(
      `${address}: missing released LayerZero policy or domain table`,
    )
  }

  const domains = domainConfig.map(({ domain, chainId }) => {
    const eid = Number(domain)
    const chain = integer(chainId)

    if (!Number.isInteger(eid) || eid <= 0 || eid > 0xffffffff) {
      throw new Error(`${address}: invalid released LayerZero EID`)
    }

    if (chain === undefined || chain <= 0n || chain >= 1n << 64n) {
      throw new Error(`${address}: invalid released LayerZero chain ID`)
    }

    return { eid, chain }
  })

  return {
    endpoint: policy.endpoint,
    recipient: address,
    localEid: policy.eid,
    remoteEids: domains.map(({ eid }) => eid),
    remoteChainIds: domains.map(({ chain }) => chain),
    blockNumber,
    lzConfig: policy.lzConfig,
  }
}

export function observeChainPins(reader: PinReader, targets: ChainTargets) {
  return Promise.all([
    Promise.all(
      targets.instances.map(({ name, address, runtimeCodeHash }) =>
        runtimePin(reader, address, name).then((actual) => {
          if (actual.runtimeCodeHash !== runtimeCodeHash)
            throw new Error(`${name} runtime code changed at ${address}`)

          return [name, actual] as const
        }),
      ),
    ),
    targets.hyperlane && hyperlanePins(reader, targets.hyperlane),
    targets.cctp && cctpPins(reader, targets.cctp),
    targets.ccip && ccipPin(reader, targets.ccip),
    targets.layerzero && lockedLayerZeroPins(reader, targets.layerzero),
  ]).then(([instances, hyperlane, cctp, ccip, layerzero]) => ({
    instances: Object.fromEntries(instances),
    ...(hyperlane && { hyperlane }),
    ...(cctp && { cctp }),
    ...(ccip && { ccip }),
    ...(layerzero && { layerzero }),
  }))
}

function chainTargets(
  chain: ChainPlan,
  release: LoadedRelease,
  block: bigint,
): ChainTargets {
  const protocols = release.protocolPins.chains[chain.chainId]
  const tron = chain.chainId === TRON_CHAIN_ID
  const instances = chain.instances.flatMap((instance) => {
    const {
      instance: name,
      address,
      expected,
      observedRuntimeCodeHash,
      created,
      status,
    } = instance
    const runtimeCodeHash = tron
      ? observedRuntimeCodeHash
      : expected.runtimeCodeHash

    if (status !== 'Live' || !runtimeCodeHash)
      throw new Error(`${name}: no live runtime observation`)

    return [
      { name, address, runtimeCodeHash },
      ...created.map(({ address: child, contract, runtimeCodeHash: hash }) => ({
        name: `${name}/${contract.split(':')[1]}`,
        address: child,
        runtimeCodeHash: hash,
      })),
    ]
  })

  if (instances.length === 0)
    throw new Error('there are no live instances to pin')

  const hyperlane = chain.instances.find(
    ({ instance }) => pinGroup(instance) === 'hyperlane',
  )
  const ccip = chain.instances.find(
    ({ instance }) => pinGroup(instance) === 'ccip',
  )
  const layerzero = chain.instances.find(
    ({ instance }) => pinGroup(instance) === 'layerzero',
  )
  const layerZeroInput =
    layerzero && layerZeroTarget(layerzero, protocols?.layerzero, block)

  return {
    instances,
    ...(hyperlane &&
      protocols?.hyperlane && {
        hyperlane: {
          mailbox: protocols.hyperlane.mailbox,
          recipient: hyperlane.address,
        },
      }),
    ...(protocols?.cctp &&
      chain.instances.some(({ instance }) => pinGroup(instance) === 'cctp') && {
        cctp: protocols.cctp,
      }),
    ...(ccip &&
      protocols?.ccip && {
        ccip: { ...protocols.ccip, recipient: ccip.address },
      }),
    ...(layerZeroInput && {
      layerzero: tron
        ? { ...layerZeroInput, remoteChainIds: undefined }
        : layerZeroInput,
    }),
  }
}

function observeChain(
  chain: ChainPlan,
  release: LoadedRelease,
  settings: ChainSettings,
) {
  const url = rpcUrl(chain.chainId, settings)
  const tron = chain.chainId === TRON_CHAIN_ID
  const rpc = readClient(
    tron && settings.rpc.provider === 'public'
      ? `${url.replace(/\/+$/, '').replace(/\/jsonrpc$/, '')}/jsonrpc`
      : url,
  )
  // TRON JSON-RPC is latest-only. Fence the observation with the same head hash.
  const blockArgs = tron
    ? { blockTag: 'latest' as const }
    : { blockNumber: BigInt(chain.block) }
  const getBlock = () => rpc.getBlock(blockArgs)

  return getBlock().then(({ hash, number }) => {
    if (
      !hash ||
      number === null ||
      (!tron && number.toString() !== chain.block)
    ) {
      throw new Error('could not establish the observation block')
    }

    const reader: PinReader = {
      code: (address) => rpc.getCode({ ...blockArgs, address }),
      storage: (address, slot) =>
        rpc.getStorageAt({ ...blockArgs, address, slot }),
      call: (to, data) =>
        rpc.call({ ...blockArgs, to, data }).then((result) => result.data),
    }

    return observeChainPins(reader, chainTargets(chain, release, number)).then(
      (pins) =>
        getBlock().then((after) => {
          if (after.hash !== hash || after.number !== number)
            throw new Error('observation block changed during pin reads')

          return { block: number.toString(), blockHash: hash, ...pins }
        }),
    )
  })
}

export function observePins(
  plan: Plan,
  release: LoadedRelease,
  settings: Record<string, ChainSettings>,
) {
  return Promise.all(
    Object.values(plan.chains).map((chain) =>
      Promise.resolve()
        .then(() => observeChain(chain, release, settings[chain.chainId]))
        .then(
          (pins) => [chain.chainId, pins] as const,
          (error) => {
            throw new Error(`pin ${chain.chainId}: ${describeError(error)}`)
          },
        ),
    ),
  ).then((chains) => ({
    schema: 1,
    version: plan.version,
    environment: plan.environment,
    manifestSha256: plan.manifestSha256,
    deployCommit: plan.deployCommit,
    chainsFile: plan.chainsFile,
    verificationPlanHash: plan.combinedHash,
    chains: Object.fromEntries(chains),
  }))
}
