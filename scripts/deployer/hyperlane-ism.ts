import {
  decodeFunctionResult,
  encodeFunctionData,
  encodeFunctionResult,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import type { PinReader } from './pins'

// Hyperlane IInterchainSecurityModule.Types.AGGREGATION and IAggregationIsm.
const AGGREGATION = 2
const abi = parseAbi([
  'function moduleType() view returns (uint8)',
  'function modulesAndThreshold(bytes message) view returns (address[] modules, uint8 threshold)',
])
const moduleTypeCall = encodeFunctionData({ abi, functionName: 'moduleType' })
// Hyperlane's StaticAggregationIsm and StorageAggregationIsm ignore the message.
// This is an empty-message observation, not proof about custom message-dependent ISMs.
const aggregationCall = encodeFunctionData({
  abi,
  functionName: 'modulesAndThreshold',
  args: ['0x'],
})

// AbstractAggregationIsm.verify indexes members with uint8.
const MAX_AGGREGATION_HEX_LENGTH = 2 + (3 + 255) * 64
const MAX_TREE_DEPTH = 8
const MAX_TREE_NODES = 256

export type HyperlaneIsmPin<T> = T & {
  aggregation?: { threshold: number; members: HyperlaneIsmPin<T>[] }
}

function decodeModuleType(address: Address, data: Hex | undefined): number {
  if (!data || !/^0x0{62}[0-9a-f]{2}$/i.test(data)) {
    throw new Error(`${address} moduleType(): missing or malformed uint8`)
  }

  return decodeFunctionResult({ abi, functionName: 'moduleType', data })
}

function decodeAggregation(address: Address, data: Hex | undefined) {
  const what = `${address} modulesAndThreshold(bytes)`

  if (!data || data.length > MAX_AGGREGATION_HEX_LENGTH) {
    throw new Error(`${what}: missing or oversized response`)
  }

  let result
  let canonical

  try {
    result = decodeFunctionResult({
      abi,
      functionName: 'modulesAndThreshold',
      data,
    })
    canonical = encodeFunctionResult({
      abi,
      functionName: 'modulesAndThreshold',
      result,
    })
  } catch (error) {
    throw new Error(`${what}: malformed response (${error})`)
  }

  const [members, threshold] = result

  if (canonical !== data.toLowerCase()) {
    throw new Error(`${what}: non-canonical ABI response`)
  }

  if (threshold === 0 || threshold > members.length) {
    throw new Error(
      `${what}: invalid threshold ${threshold} for ${members.length} members`,
    )
  }

  if (members.includes(zeroAddress)) {
    throw new Error(`${what}: zero member address`)
  }

  return { members, threshold }
}

export function hyperlaneIsmPin<T extends object>(
  reader: PinReader,
  address: Address,
  pinExternal: (
    reader: PinReader,
    address: Address,
    what: string,
  ) => Promise<T>,
): Promise<HyperlaneIsmPin<T>> {
  const ancestors = new Set<string>()
  let remaining = MAX_TREE_NODES

  async function visit(at: Address): Promise<HyperlaneIsmPin<T>> {
    const key = at.toLowerCase()

    if (ancestors.has(key)) {
      throw new Error(`${at}: Hyperlane ISM aggregation cycle`)
    }
    if (ancestors.size >= MAX_TREE_DEPTH) {
      throw new Error(`${at}: Hyperlane ISM aggregation depth limit exceeded`)
    }
    if (remaining === 0) {
      throw new Error(`${at}: Hyperlane ISM aggregation node limit exceeded`)
    }

    remaining -= 1
    ancestors.add(key)

    try {
      const pin = await pinExternal(reader, at, 'Hyperlane ISM')
      const moduleType = decodeModuleType(
        at,
        await reader.call(at, moduleTypeCall),
      )

      if (moduleType !== AGGREGATION) return pin

      const { members: addresses, threshold } = decodeAggregation(
        at,
        await reader.call(at, aggregationCall),
      )
      const members: HyperlaneIsmPin<T>[] = []

      for (const member of addresses) {
        members.push(await visit(member))
      }

      return { ...pin, aggregation: { threshold, members } }
    } finally {
      ancestors.delete(key)
    }
  }

  return visit(address)
}
