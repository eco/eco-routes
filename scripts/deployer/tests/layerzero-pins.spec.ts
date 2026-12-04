import {
  BaseError,
  RpcRequestError,
  concat,
  encodeAbiParameters,
  pad,
  parseAbiParameters,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { layerZeroPins } from '../layerzero-pins'
import type { PinReader } from '../pins'

const endpoint = '0x0000000000000000000000000000000000000011'
const recipient = '0x0000000000000000000000000000000000000012'
const deployer = '0x0000000000000000000000000000000000000013'
const send = '0x0000000000000000000000000000000000000014'
const receive = '0x0000000000000000000000000000000000000015'
const blocked = '0x0000000000000000000000000000000000000016'
const dvn1 = '0x0000000000000000000000000000000000000021'
const dvn2 = '0x0000000000000000000000000000000000000022'
const solanaEid = 30168
const tronEid = 30420

const receiveResult = (library: Address, isDefault: boolean) =>
  encodeAbiParameters(parseAbiParameters('address, bool'), [library, isDefault])

const ulnResult = (
  confirmations: bigint,
  required: Address[],
  optional: Address[],
  threshold: number,
) =>
  encodeAbiParameters(parseAbiParameters('bytes'), [
    encodeAbiParameters(
      parseAbiParameters('(uint64, uint8, uint8, uint8, address[], address[])'),
      [
        [
          confirmations,
          required.length,
          optional.length,
          threshold,
          required,
          optional,
        ],
      ],
    ),
  ])

const getter = (signature: string, args: Hex = '0x') =>
  concat([toFunctionSelector(signature), args])
const endpointGetter = getter('ENDPOINT()')
const delegateGetter = getter('delegates(address)', pad(recipient))
const blockedGetter = getter('blockedLibrary()')
const libraryGetter = (direction: 'Send' | 'Receive', eid: number) =>
  getter(
    `get${direction}Library(address,uint32)`,
    encodeAbiParameters(parseAbiParameters('address, uint32'), [
      recipient,
      eid,
    ]),
  )
const configGetter = (library: Address, eid: number) =>
  getter(
    'getConfig(address,address,uint32,uint32)',
    encodeAbiParameters(
      parseAbiParameters('address, address, uint32, uint32'),
      [recipient, library, eid, 2],
    ),
  )

function reverted(signature: string, code = 3, status?: number) {
  return new BaseError('call rejected', {
    cause: new RpcRequestError({
      body: { method: 'eth_call' },
      error: {
        code,
        message: 'execution reverted',
        data: toFunctionSelector(signature),
      },
      status,
      url: 'http://fixture.invalid',
    }),
  })
}

function fixture(remoteEids = [solanaEid]) {
  const responses = new Map<string, Hex | Error | undefined>([
    [endpointGetter, pad(endpoint)],
    [delegateGetter, pad(recipient)],
    [blockedGetter, pad(blocked)],
    [libraryGetter('Send', solanaEid), pad(send)],
    [libraryGetter('Receive', solanaEid), receiveResult(receive, true)],
    [
      configGetter(send, solanaEid),
      ulnResult(9_007_199_254_740_993n, [dvn1], [], 0),
    ],
    [configGetter(receive, solanaEid), ulnResult(0n, [], [dvn1, dvn2], 2)],
  ])
  const reader: PinReader = {
    code: async () => {
      throw new Error('call pinExternal for runtime evidence')
    },
    storage: async () => {
      throw new Error('call pinExternal for proxy evidence')
    },
    call: async (target, calldata) => {
      const expected = calldata === endpointGetter ? recipient : endpoint

      if (target !== expected || !responses.has(calldata)) {
        throw new Error(`unexpected read ${target} ${calldata}`)
      }
      const value = responses.get(calldata)
      if (value instanceof Error) throw value

      return value
    },
  }
  const pinExternal = async (address: Address) => ({ address })

  return {
    responses,
    observe: () =>
      layerZeroPins(reader, { endpoint, recipient, remoteEids }, pinExternal),
  }
}

it('pins the effective send and default receive libraries and lossless DVN configuration', () =>
  expect(fixture().observe()).resolves.toEqual({
    endpoint: { address: endpoint },
    recipient,
    delegate: recipient,
    paths: [
      {
        remoteEid: solanaEid,
        send: {
          status: 'configured',
          library: { address: send },
          uln: {
            confirmations: '9007199254740993',
            requiredDVNs: [dvn1],
            optionalDVNs: [],
            optionalDVNThreshold: 0,
          },
        },
        receive: {
          status: 'configured',
          isDefault: true,
          library: { address: receive },
          uln: {
            confirmations: '0',
            requiredDVNs: [],
            optionalDVNs: [dvn1, dvn2],
            optionalDVNThreshold: 2,
          },
        },
      },
    ],
  }))

it('records the actual deployer and distinguishes missing, blocked, and unconfigured directions', () => {
  const { responses, observe } = fixture([solanaEid, tronEid])
  responses.set(delegateGetter, pad(deployer))
  responses.set(
    libraryGetter('Send', solanaEid),
    reverted('LZ_DefaultSendLibUnavailable()'),
  )
  responses.set(
    configGetter(receive, solanaEid),
    reverted('LZ_ULN_AtLeastOneDVN()'),
  )
  responses.set(libraryGetter('Send', tronEid), pad(blocked))
  responses.set(
    libraryGetter('Receive', tronEid),
    reverted('LZ_DefaultReceiveLibUnavailable()', -32603),
  )

  return expect(observe()).resolves.toMatchObject({
    delegate: deployer,
    paths: [
      {
        remoteEid: solanaEid,
        send: { status: 'library-missing' },
        receive: {
          status: 'uln-unconfigured',
          isDefault: true,
          library: { address: receive },
        },
      },
      {
        remoteEid: tronEid,
        send: { status: 'blocked', library: { address: blocked } },
        receive: { status: 'library-missing', isDefault: true },
      },
    ],
  })
})

it('preserves a non-default receive library and an unset endpoint delegate', () => {
  const { responses, observe } = fixture()
  responses.set(delegateGetter, pad(zeroAddress))
  responses.set(
    libraryGetter('Receive', solanaEid),
    receiveResult(receive, false),
  )

  return expect(observe()).resolves.toMatchObject({
    delegate: zeroAddress,
    paths: [{ receive: { isDefault: false, library: { address: receive } } }],
  })
})

it('rejects a prover pointing at an endpoint other than the approved endpoint', () => {
  const { responses, observe } = fixture()
  responses.set(endpointGetter, pad(send))

  return expect(observe()).rejects.toThrow(/endpoint.*observed/i)
})

it.each([
  new Error('rate limited: LZ_DefaultSendLibUnavailable'),
  reverted('LZ_DefaultSendLibUnavailable()', -32603, 429),
])('does not convert a transport error into path evidence', (error) => {
  const { responses, observe } = fixture()
  responses.set(libraryGetter('Send', solanaEid), error)

  return expect(observe()).rejects.toBe(error)
})

it('refuses to infer absence from an unrelated endpoint revert', () => {
  const { responses, observe } = fixture()
  const error = reverted('LZ_NotImplemented()')
  responses.set(configGetter(receive, solanaEid), error)

  return expect(observe()).rejects.toBe(error)
})

it.each([
  undefined,
  '0x1234',
  concat([receiveResult(receive, true), pad('0x01')]),
] as const)('rejects malformed library return data (%s)', (value) => {
  const { responses, observe } = fixture()
  responses.set(libraryGetter('Receive', solanaEid), value)

  return expect(observe()).rejects.toThrow()
})

it.each([ulnResult(2n, [], [dvn1], 2), ulnResult(2n, [dvn1, dvn1], [], 0)])(
  'rejects a decodable but invalid DVN policy',
  (value) => {
    const { responses, observe } = fixture()
    responses.set(configGetter(receive, solanaEid), value)

    return expect(observe()).rejects.toThrow(/ULN config/)
  },
)
