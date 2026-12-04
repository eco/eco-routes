import {
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  parseAbi,
  zeroAddress,
  type Abi,
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionReturnType,
  type Hex,
} from 'viem'
import type { PinReader } from './pins'

// LayerZero v2 EndpointV2, IMessageLibManager, SendUln302 and ReceiveUln302.
const getters = parseAbi([
  'function ENDPOINT() view returns (address)',
  'function chainIdByDomain(uint64) view returns (uint64)',
  'function delegates(address oapp) view returns (address)',
  'function blockedLibrary() view returns (address)',
  'function getSendLibrary(address sender, uint32 dstEid) view returns (address lib)',
  'function getReceiveLibrary(address receiver, uint32 srcEid) view returns (address lib, bool isDefault)',
  'function eid() view returns (uint32)',
  'function isDefaultSendLibrary(address sender, uint32 dstEid) view returns (bool)',
  'function receiveLibraryTimeout(address receiver, uint32 srcEid) view returns (address lib, uint256 expiry)',
  'function getAppUlnConfig(address oapp, uint32 remoteEid) view returns ((uint64 confirmations, uint8 requiredDVNCount, uint8 optionalDVNCount, uint8 optionalDVNThreshold, address[] requiredDVNs, address[] optionalDVNs))',
  'function executorConfigs(address oapp, uint32 eid) view returns (uint32 maxMessageSize, address executor)',
])

type Getter = (typeof getters)[number]['name']

function read<Name extends Getter>(
  reader: Pick<PinReader, 'call'>,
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

function isOrderedDvnList(dvns: readonly Address[]): boolean {
  let previous: string = zeroAddress

  for (const dvn of dvns) {
    const address = dvn.toLowerCase()
    if (address <= previous) return false
    previous = address
  }

  return true
}

export interface BornLockedLayerZeroInput {
  endpoint: Address
  recipient: Address
  localEid: number
  /** Exactly the constructor's domainConfig order. */
  remoteEids: readonly number[]
  blockNumber: bigint
  lzConfig: {
    sendLibrary: Address
    receiveLibrary: Address
    executor: Address
    maxMessageSizes: readonly string[]
    requiredDVNs: readonly Address[]
    sendConfirmations: string
    receiveConfirmations: readonly string[]
  }
}

export function verifyLayerZeroDomains(
  reader: Pick<PinReader, 'call'>,
  {
    recipient,
    remoteEids,
  }: Pick<BornLockedLayerZeroInput, 'recipient' | 'remoteEids'>,
  remoteChainIds: readonly bigint[],
): Promise<void[]> {
  return Promise.all(
    remoteEids.map((eid, index) =>
      read(reader, recipient, 'chainIdByDomain', [BigInt(eid)]).then(
        (actual) => {
          if (actual !== remoteChainIds[index]) {
            throw new Error(
              `LayerZero EID ${eid}: stored chain ID ${actual} differs from the release pin`,
            )
          }
        },
      ),
    ),
  )
}

/**
 * Returns JSON-safe observed pins only if all stored config matches the reviewed
 * constructor config. Calls must observe blockNumber, either via explicit block
 * reads or a caller-owned same-block fence around a latest-only reader.
 */
export async function verifyBornLockedLayerZero(
  reader: {
    call(
      address: Address,
      data: Hex,
      blockNumber: bigint,
    ): Promise<Hex | undefined>
  },
  {
    endpoint,
    recipient,
    localEid,
    remoteEids,
    blockNumber,
    lzConfig,
  }: BornLockedLayerZeroInput,
) {
  if (
    remoteEids.length === 0 ||
    new Set(remoteEids).size !== remoteEids.length ||
    remoteEids.length !== lzConfig.maxMessageSizes.length ||
    remoteEids.length !== lzConfig.receiveConfirmations.length
  ) {
    throw new Error(
      'LayerZero release vectors must align with distinct remote EIDs',
    )
  }

  const atBlock = {
    call: (address: Address, data: Hex) =>
      reader.call(address, data, blockNumber),
  }
  const actualEndpoint = await read(atBlock, recipient, 'ENDPOINT', [])
  if (
    actualEndpoint === zeroAddress ||
    actualEndpoint.toLowerCase() !== endpoint.toLowerCase()
  ) {
    throw new Error(
      `LayerZero prover endpoint: observed ${actualEndpoint}, release pins ${endpoint}`,
    )
  }

  const [actualEid, delegate, blockedLibrary] = await Promise.all([
    read(atBlock, endpoint, 'eid', []),
    read(atBlock, endpoint, 'delegates', [recipient]),
    read(atBlock, endpoint, 'blockedLibrary', []),
  ])
  if (actualEid !== localEid) {
    throw new Error(
      `LayerZero endpoint EID: observed ${actualEid}, expected ${localEid}`,
    )
  }
  if (delegate.toLowerCase() !== recipient.toLowerCase()) {
    throw new Error(
      `LayerZero delegate: observed ${delegate}, expected self (${recipient})`,
    )
  }
  if (blockedLibrary === zeroAddress) {
    throw new Error('LayerZero endpoint: zero blocked library')
  }

  function checkUln(
    eid: number,
    direction: 'send' | 'receive',
    config: ContractFunctionReturnType<
      typeof getters,
      'view',
      'getAppUlnConfig'
    >,
    expected: string,
  ) {
    const confirmations = config.confirmations.toString()
    // Optional count zero inherits defaults; NIL (255) explicitly pins none.
    if (
      config.confirmations === 0n ||
      config.confirmations === (1n << 64n) - 1n ||
      confirmations !== expected ||
      config.requiredDVNCount === 0 ||
      config.requiredDVNCount > 127 ||
      config.requiredDVNCount !== config.requiredDVNs.length ||
      config.requiredDVNCount !== lzConfig.requiredDVNs.length ||
      !isOrderedDvnList(config.requiredDVNs) ||
      config.requiredDVNs.some(
        (dvn, i) =>
          dvn.toLowerCase() !== lzConfig.requiredDVNs[i].toLowerCase(),
      ) ||
      config.optionalDVNCount !== 255 ||
      config.optionalDVNThreshold !== 0 ||
      config.optionalDVNs.length !== 0
    ) {
      throw new Error(
        `LayerZero EID ${eid} ${direction} ULN: stored config differs from the release pin`,
      )
    }

    return { ...config, confirmations }
  }

  async function checkPath(remoteEid: number, index: number) {
    const args = [recipient, remoteEid] as const
    const [
      sendLibrary,
      sendIsDefault,
      [receiveLibrary, receiveIsDefault],
      [graceLibrary, expiry],
    ] = await Promise.all([
      read(atBlock, endpoint, 'getSendLibrary', args),
      read(atBlock, endpoint, 'isDefaultSendLibrary', args),
      read(atBlock, endpoint, 'getReceiveLibrary', args),
      read(atBlock, endpoint, 'receiveLibraryTimeout', args),
    ])
    if (
      sendIsDefault ||
      sendLibrary === zeroAddress ||
      sendLibrary === blockedLibrary ||
      sendLibrary.toLowerCase() !== lzConfig.sendLibrary.toLowerCase()
    ) {
      throw new Error(
        `LayerZero EID ${remoteEid} send library: expected explicit ${lzConfig.sendLibrary}, observed ${sendLibrary} (default: ${sendIsDefault})`,
      )
    }
    if (
      receiveIsDefault ||
      receiveLibrary === zeroAddress ||
      receiveLibrary === blockedLibrary ||
      receiveLibrary.toLowerCase() !== lzConfig.receiveLibrary.toLowerCase()
    ) {
      throw new Error(
        `LayerZero EID ${remoteEid} receive library: expected explicit ${lzConfig.receiveLibrary}, observed ${receiveLibrary} (default: ${receiveIsDefault})`,
      )
    }
    if (expiry !== 0n || graceLibrary !== zeroAddress) {
      throw new Error(
        `LayerZero EID ${remoteEid} receive grace: expected empty timeout, observed ${graceLibrary} at expiry ${expiry}`,
      )
    }

    const [storedSendUln, storedReceiveUln, [size, executor]] =
      await Promise.all([
        read(atBlock, sendLibrary, 'getAppUlnConfig', args),
        read(atBlock, receiveLibrary, 'getAppUlnConfig', args),
        read(atBlock, sendLibrary, 'executorConfigs', args),
      ])
    const maxMessageSize = size.toString()
    if (
      size === 0 ||
      maxMessageSize !== lzConfig.maxMessageSizes[index] ||
      executor === zeroAddress ||
      executor.toLowerCase() !== lzConfig.executor.toLowerCase()
    ) {
      throw new Error(
        `LayerZero EID ${remoteEid} executor: expected ${lzConfig.executor}/${lzConfig.maxMessageSizes[index]}, observed ${executor}/${maxMessageSize}`,
      )
    }

    return {
      remoteEid,
      sendLibrary,
      receiveLibrary,
      sendUln: checkUln(
        remoteEid,
        'send',
        storedSendUln,
        lzConfig.sendConfirmations,
      ),
      receiveUln: checkUln(
        remoteEid,
        'receive',
        storedReceiveUln,
        lzConfig.receiveConfirmations[index],
      ),
      executor: { address: executor, maxMessageSize },
    }
  }

  // Bound RPC fan-out to one pathway's reads at a time.
  const paths = []
  for (const [index, remoteEid] of remoteEids.entries()) {
    paths.push(await checkPath(remoteEid, index))
  }

  return {
    blockNumber: blockNumber.toString(),
    endpoint: actualEndpoint,
    recipient,
    localEid: actualEid,
    delegate,
    paths,
  }
}
