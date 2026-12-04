import {
  BaseError,
  RawContractError,
  RpcRequestError,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  parseAbi,
  parseAbiParameters,
  toFunctionSelector,
  zeroAddress,
  type Abi,
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionReturnType,
  type Hex,
} from 'viem'
import type { PinReader } from './pins'

// LayerZero-v2: EndpointV2, IMessageLibManager, and UlnBase (ULN302 config type 2).
const getters = parseAbi([
  'function ENDPOINT() view returns (address)',
  'function delegates(address oapp) view returns (address)',
  'function blockedLibrary() view returns (address)',
  'function getSendLibrary(address sender, uint32 dstEid) view returns (address lib)',
  'function getReceiveLibrary(address receiver, uint32 srcEid) view returns (address lib, bool isDefault)',
  'function getConfig(address oapp, address lib, uint32 eid, uint32 configType) view returns (bytes config)',
])
const ulnTuple = parseAbiParameters(
  '(uint64 confirmations, uint8 requiredDVNCount, uint8 optionalDVNCount, uint8 optionalDVNThreshold, address[] requiredDVNs, address[] optionalDVNs)',
)
const ULN_CONFIG_TYPE = 2
const MISSING_SEND = toFunctionSelector('LZ_DefaultSendLibUnavailable()')
const MISSING_RECEIVE = toFunctionSelector('LZ_DefaultReceiveLibUnavailable()')
const NO_DVNS = toFunctionSelector('LZ_ULN_AtLeastOneDVN()')

type Getter = (typeof getters)[number]['name']
interface UlnPin {
  confirmations: string
  requiredDVNs: readonly Address[]
  optionalDVNs: readonly Address[]
  optionalDVNThreshold: number
}

type DirectionPin<T> =
  | { status: 'library-missing' }
  | { status: 'blocked' | 'uln-unconfigured'; library: T }
  | { status: 'configured'; library: T; uln: UlnPin }

function read<Name extends Getter>(
  reader: PinReader,
  address: Address,
  functionName: Name,
  args: ContractFunctionArgs<typeof getters, 'view', Name> & readonly unknown[],
): Promise<ContractFunctionReturnType<typeof getters, 'view', Name>> {
  const abi: Abi = getters
  const data = encodeFunctionData<Abi, string>({ abi, functionName, args })

  return reader.call(address, data).then((value) => {
    if (!value) throw new Error(`${address} ${functionName}: no return data`)

    const result = decodeFunctionResult<Abi, string>({
      abi,
      functionName,
      data: value,
    })
    // Reject malformed words that viem can otherwise decode by truncation.
    if (
      encodeFunctionResult({ abi, functionName, result }) !==
      value.toLowerCase()
    ) {
      throw new Error(`${address} ${functionName}: malformed return data`)
    }

    return result as ContractFunctionReturnType<typeof getters, 'view', Name>
  })
}

function matchesRevert(error: unknown, selector: string): boolean {
  const cause =
    error instanceof BaseError &&
    error.walk(
      (value) =>
        value instanceof RpcRequestError || value instanceof RawContractError,
    )

  if (!(cause instanceof RpcRequestError || cause instanceof RawContractError))
    return false

  // Tron uses JSON-RPC Internal Error (-32603) for eth_call reverts.
  if (
    cause instanceof RpcRequestError &&
    ((cause.status !== undefined &&
      (cause.status < 200 || cause.status >= 300)) ||
      (cause.code !== 3 && cause.code !== -32000 && cause.code !== -32603))
  ) {
    return false
  }

  const { data } = cause
  const payload =
    data && typeof data === 'object' && 'data' in data ? data.data : data

  return typeof payload === 'string' && payload.toLowerCase() === selector
}

function isOrderedDvnList(dvns: readonly Address[]): boolean {
  let previous: string = zeroAddress

  for (const dvn of dvns) {
    const address = dvn.toLowerCase()
    if (address <= previous) return false
    previous = address
  }

  return true
}

function decodeUln(value: Hex, eid: number, library: Address): UlnPin {
  const [config] = decodeAbiParameters(ulnTuple, value)
  const {
    confirmations,
    requiredDVNCount,
    optionalDVNCount,
    optionalDVNThreshold,
    requiredDVNs,
    optionalDVNs,
  } = config

  if (
    requiredDVNCount !== requiredDVNs.length ||
    optionalDVNCount !== optionalDVNs.length ||
    requiredDVNCount > 127 ||
    optionalDVNCount > 127 ||
    optionalDVNThreshold > optionalDVNCount ||
    (optionalDVNThreshold === 0) !== (optionalDVNCount === 0) ||
    (requiredDVNCount === 0 && optionalDVNThreshold === 0) ||
    confirmations >= (1n << 64n) - 1n ||
    !isOrderedDvnList(requiredDVNs) ||
    !isOrderedDvnList(optionalDVNs) ||
    encodeAbiParameters(ulnTuple, [config]) !== value.toLowerCase()
  ) {
    throw new Error(
      `LayerZero library ${library} EID ${eid}: malformed ULN config`,
    )
  }

  return {
    confirmations: confirmations.toString(),
    requiredDVNs,
    optionalDVNs,
    optionalDVNThreshold,
  }
}

export function layerZeroPins<T>(
  reader: PinReader,
  {
    endpoint,
    recipient,
    remoteEids,
  }: {
    endpoint: Address
    recipient: Address
    remoteEids: readonly number[]
  },
  pinExternal: (address: Address, what: string) => Promise<T>,
) {
  const pins = new Map<Address, Promise<T>>()
  function pin(address: Address, what: string): Promise<T> {
    const existing = pins.get(address)
    if (existing) return existing

    const pending = pinExternal(address, what)
    pins.set(address, pending)

    return pending
  }

  function direction(
    eid: number,
    lib: Address,
    blockedLibrary: Address,
  ): Promise<DirectionPin<T>> {
    if (lib === zeroAddress)
      throw new Error(`LayerZero EID ${eid}: zero effective library`)

    const libraryPin = pin(lib, `LayerZero EID ${eid} message library`)
    if (lib === blockedLibrary) {
      return libraryPin.then((library) => ({ status: 'blocked', library }))
    }

    const uln = read(reader, endpoint, 'getConfig', [
      recipient,
      lib,
      eid,
      ULN_CONFIG_TYPE,
    ]).then(
      (value) => decodeUln(value, eid, lib),
      (error) => {
        if (matchesRevert(error, NO_DVNS)) return null
        throw error
      },
    )

    return Promise.all([libraryPin, uln]).then(([library, config]) =>
      config === null
        ? { status: 'uln-unconfigured', library }
        : { status: 'configured', library, uln: config },
    )
  }

  function path(remoteEid: number, blockedLibrary: Address) {
    const send = read(reader, endpoint, 'getSendLibrary', [
      recipient,
      remoteEid,
    ]).then(
      (library) => direction(remoteEid, library, blockedLibrary),
      (error): DirectionPin<T> => {
        if (matchesRevert(error, MISSING_SEND))
          return { status: 'library-missing' }
        throw error
      },
    )
    const receive = read(reader, endpoint, 'getReceiveLibrary', [
      recipient,
      remoteEid,
    ]).then(
      ([library, isDefault]) =>
        direction(remoteEid, library, blockedLibrary).then((observed) => ({
          ...observed,
          isDefault,
        })),
      (error): DirectionPin<T> & { isDefault: boolean } => {
        if (matchesRevert(error, MISSING_RECEIVE)) {
          return { status: 'library-missing', isDefault: true }
        }
        throw error
      },
    )

    return Promise.all([send, receive]).then(([sendPin, receivePin]) => ({
      remoteEid,
      send: sendPin,
      receive: receivePin,
    }))
  }

  return read(reader, recipient, 'ENDPOINT', []).then((actual) => {
    if (
      actual === zeroAddress ||
      actual.toLowerCase() !== endpoint.toLowerCase()
    ) {
      throw new Error(
        `LayerZero prover endpoint: observed ${actual}, release pins ${endpoint}`,
      )
    }

    const paths = read(reader, actual, 'blockedLibrary', []).then(
      (blockedLibrary) => {
        if (blockedLibrary === zeroAddress)
          throw new Error('LayerZero endpoint: zero blocked library')

        return Promise.all(remoteEids.map((eid) => path(eid, blockedLibrary)))
      },
    )

    return Promise.all([
      pin(actual, 'LayerZero endpoint'),
      read(reader, actual, 'delegates', [recipient]),
      paths,
    ]).then(([endpointPin, delegate, observedPaths]) => ({
      endpoint: endpointPin,
      recipient,
      delegate,
      paths: observedPaths,
    }))
  })
}
