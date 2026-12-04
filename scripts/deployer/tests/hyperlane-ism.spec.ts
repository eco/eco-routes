import {
  concat,
  encodeAbiParameters,
  pad,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { hyperlaneIsmPin } from '../hyperlane-ism'
import type { PinReader } from '../pins'

const root = '0x0000000000000000000000000000000000000011'
const first = '0x0000000000000000000000000000000000000012'
const second = '0x0000000000000000000000000000000000000013'
const implementation = '0x0000000000000000000000000000000000000014'
const moduleTypeCall = toFunctionSelector('moduleType()')
const aggregationCall = concat([
  toFunctionSelector('modulesAndThreshold(bytes)'),
  encodeAbiParameters([{ type: 'bytes' }], ['0x']),
])
const aggregateType = pad('0x02')
const leafType = pad('0x05')
const basePin = {
  runtimeCodeHash:
    '0x1111111111111111111111111111111111111111111111111111111111111111',
  proxy: { kind: 'none' },
} as const
const proxyPin = {
  runtimeCodeHash:
    '0x2222222222222222222222222222222222222222222222222222222222222222',
  proxy: {
    kind: 'eip1167',
    implementation: {
      address: implementation,
      runtimeCodeHash: basePin.runtimeCodeHash,
    },
  },
} as const

function aggregation(members: Address[], threshold: number): Hex {
  return encodeAbiParameters(
    [{ type: 'address[]' }, { type: 'uint8' }],
    [members, threshold],
  )
}

function reader(responses: Record<string, Hex | Error | undefined>): PinReader {
  return {
    code: () => Promise.reject(new Error('unexpected runtime read')),
    storage: () => Promise.reject(new Error('unexpected storage read')),
    call: async (address, data) => {
      const key = `${address}:${data}`

      if (!(key in responses)) throw new Error(`unexpected ISM call: ${key}`)

      const result = responses[key]

      if (result instanceof Error) throw result

      return result
    },
  }
}

function pinExternal(_reader: PinReader, address: Address) {
  return Promise.resolve({
    address,
    ...(address === second ? proxyPin : basePin),
  })
}

it('pins ordered aggregation members with their runtime and proxy evidence', () => {
  const rpc = reader({
    [`${root}:${moduleTypeCall}`]: aggregateType,
    [`${root}:${aggregationCall}`]: aggregation([second, first], 2),
    [`${first}:${moduleTypeCall}`]: leafType,
    [`${second}:${moduleTypeCall}`]: leafType,
  })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).resolves.toEqual({
    address: root,
    ...basePin,
    aggregation: {
      threshold: 2,
      members: [
        { address: second, ...proxyPin },
        { address: first, ...basePin },
      ],
    },
  })
})

it('pins nested aggregation without treating a shared leaf as a cycle', () => {
  const rpc = reader({
    [`${root}:${moduleTypeCall}`]: aggregateType,
    [`${root}:${aggregationCall}`]: aggregation([second, first], 1),
    [`${second}:${moduleTypeCall}`]: aggregateType,
    [`${second}:${aggregationCall}`]: aggregation([first], 1),
    [`${first}:${moduleTypeCall}`]: leafType,
  })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).resolves.toEqual({
    address: root,
    ...basePin,
    aggregation: {
      threshold: 1,
      members: [
        {
          address: second,
          ...proxyPin,
          aggregation: {
            threshold: 1,
            members: [{ address: first, ...basePin }],
          },
        },
        { address: first, ...basePin },
      ],
    },
  })
})

it('keeps a nonaggregate ISM pin usable without the aggregation ABI', () => {
  const rpc = reader({ [`${root}:${moduleTypeCall}`]: leafType })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).resolves.toEqual({
    address: root,
    ...basePin,
  })
})

it('fails closed if the ISM type word is malformed', () => {
  const rpc = reader({ [`${root}:${moduleTypeCall}`]: pad('0x0102') })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).rejects.toThrow(
    `${root} moduleType()`,
  )
})

it.each([
  ['missing output', undefined],
  ['truncated output', pad('0x01')],
  ['trailing data', concat([aggregation([first], 1), '0x00'])],
  [
    'out-of-range uint8',
    concat([pad('0x40'), pad('0x0102'), pad('0x01'), pad(first)]),
  ],
  ['zero threshold', aggregation([first], 0)],
  ['threshold above member count', aggregation([first], 2)],
  ['zero member address', aggregation([zeroAddress], 1)],
] as const)('rejects aggregation with %s', (_case, result) => {
  const rpc = reader({
    [`${root}:${moduleTypeCall}`]: aggregateType,
    [`${root}:${aggregationCall}`]: result,
    [`${first}:${moduleTypeCall}`]: leafType,
  })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).rejects.toThrow(
    `${root} modulesAndThreshold(bytes)`,
  )
})

it('propagates a nested aggregation read failure instead of omitting it', () => {
  const failure = new Error('RPC timed out')
  const rpc = reader({
    [`${root}:${moduleTypeCall}`]: aggregateType,
    [`${root}:${aggregationCall}`]: aggregation([second], 1),
    [`${second}:${moduleTypeCall}`]: aggregateType,
    [`${second}:${aggregationCall}`]: failure,
  })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).rejects.toBe(failure)
})

it('rejects a cycle instead of recording a partial ISM tree', () => {
  const rpc = reader({
    [`${root}:${moduleTypeCall}`]: aggregateType,
    [`${root}:${aggregationCall}`]: aggregation([second], 1),
    [`${second}:${moduleTypeCall}`]: aggregateType,
    [`${second}:${aggregationCall}`]: aggregation([root], 1),
  })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).rejects.toThrow(
    /cycle/i,
  )
})

it('rejects an oversized tree even when each individual aggregation fits', () => {
  const rpc = reader({
    [`${root}:${moduleTypeCall}`]: aggregateType,
    [`${root}:${aggregationCall}`]: aggregation(
      Array<Address>(17).fill(second),
      1,
    ),
    [`${second}:${moduleTypeCall}`]: aggregateType,
    [`${second}:${aggregationCall}`]: aggregation(
      Array<Address>(16).fill(first),
      1,
    ),
    [`${first}:${moduleTypeCall}`]: leafType,
  })

  return expect(hyperlaneIsmPin(rpc, root, pinExternal)).rejects.toThrow(
    /node limit/i,
  )
})

it('rejects an overdeep acyclic aggregation tree', () => {
  const chain = Array.from({ length: 10 }, (_, index) =>
    toHex(index + 1, { size: 20 }),
  )
  const responses: Record<string, Hex> = {}

  for (const [i, address] of chain.entries()) {
    const child = chain[i + 1]
    responses[`${address}:${moduleTypeCall}`] = child ? aggregateType : leafType

    if (child)
      responses[`${address}:${aggregationCall}`] = aggregation([child], 1)
  }

  const rpc = reader(responses)

  return expect(hyperlaneIsmPin(rpc, chain[0], pinExternal)).rejects.toThrow(
    /depth limit/i,
  )
})
