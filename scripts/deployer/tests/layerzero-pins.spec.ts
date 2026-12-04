import {
  concat,
  encodeAbiParameters,
  pad,
  parseAbiParameters,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { verifyBornLockedLayerZero } from '../layerzero-pins'
import { observeChainPins, type PinReader } from '../pins'

const endpoint = '0x0000000000000000000000000000000000000011'
const recipient = '0x0000000000000000000000000000000000000012'
const deployer = '0x0000000000000000000000000000000000000013'
const send = '0x0000000000000000000000000000000000000014'
const receive = '0x0000000000000000000000000000000000000015'
const blocked = '0x0000000000000000000000000000000000000016'
const dvn1 = '0x0000000000000000000000000000000000000021'
const dvn2 = '0x0000000000000000000000000000000000000022'
const tronEid = 30420

const receiveResult = (library: Address, isDefault: boolean) =>
  encodeAbiParameters(parseAbiParameters('address, bool'), [library, isDefault])

const getter = (signature: string, args: Hex = '0x') =>
  concat([toFunctionSelector(signature), args])
const endpointGetter = getter('ENDPOINT()')
const delegateGetter = getter('delegates(address)', pad(recipient))
const blockedGetter = getter('blockedLibrary()')
describe('born-locked pins', () => {
  const executor = '0x0000000000000000000000000000000000000031'
  const blockNumber = 123n
  const localEid = 30101
  const pathGetter = (name: string) =>
    getter(
      `${name}(address,uint32)`,
      encodeAbiParameters(parseAbiParameters('address, uint32'), [
        recipient,
        tronEid,
      ]),
    )
  const storedUln = (
    confirmations: bigint,
    required: Address[],
    optionalCount = 255,
  ) =>
    encodeAbiParameters(
      parseAbiParameters('(uint64, uint8, uint8, uint8, address[], address[])'),
      [[confirmations, required.length, optionalCount, 0, required, []]],
    )
  const timeout = (lib: Address, expiry: bigint) =>
    encodeAbiParameters(parseAbiParameters('address, uint256'), [lib, expiry])
  const executorResult = (size: number, address: Address) =>
    encodeAbiParameters(parseAbiParameters('uint32, address'), [size, address])

  function lockedFixture() {
    const readings = new Map<string, Hex>([
      [`${recipient}:${endpointGetter}`, pad(endpoint)],
      [`${endpoint}:${delegateGetter}`, pad(recipient)],
      [`${endpoint}:${blockedGetter}`, pad(blocked)],
      [`${endpoint}:${getter('eid()')}`, pad('0x7595')],
      [`${endpoint}:${pathGetter('getSendLibrary')}`, pad(send)],
      [`${endpoint}:${pathGetter('isDefaultSendLibrary')}`, pad('0x00')],
      [
        `${endpoint}:${pathGetter('getReceiveLibrary')}`,
        receiveResult(receive, false),
      ],
      [
        `${endpoint}:${pathGetter('receiveLibraryTimeout')}`,
        timeout(zeroAddress, 0n),
      ],
      [
        `${send}:${pathGetter('getAppUlnConfig')}`,
        storedUln(9007199254740993n, [dvn1, dvn2]),
      ],
      [
        `${receive}:${pathGetter('getAppUlnConfig')}`,
        storedUln(19n, [dvn1, dvn2]),
      ],
      [
        `${send}:${pathGetter('executorConfigs')}`,
        executorResult(10000, executor),
      ],
    ])
    const input = {
      endpoint,
      recipient,
      localEid,
      blockNumber,
      remoteEids: [tronEid],
      lzConfig: {
        sendLibrary: send,
        receiveLibrary: receive,
        executor,
        maxMessageSizes: ['10000'],
        requiredDVNs: [dvn1, dvn2],
        sendConfirmations: '9007199254740993',
        receiveConfirmations: ['19'],
      },
    } satisfies Parameters<typeof verifyBornLockedLayerZero>[1]
    const reader: PinReader = {
      code: async () => '0x6000',
      storage: async () => pad('0x00'),
      call: async (target, data) => {
        const value = readings.get(`${target}:${data}`)
        if (value === undefined)
          throw new Error(`unexpected pin read: ${target}:${data}`)

        return value
      },
    }
    return {
      readings,
      input,
      observe: () =>
        observeChainPins(reader, { instances: [], layerzero: input }),
      verify: () =>
        verifyBornLockedLayerZero(
          {
            call: async (target: Address, data: Hex, block: bigint) => {
              expect(block).toBe(blockNumber)
              const value = readings.get(`${target}:${data}`)
              if (value === undefined)
                throw new Error(`unexpected pin read: ${target}:${data}`)
              return value
            },
          },
          input,
        ),
    }
  }

  it('returns block-pinned, lossless stored evidence', () =>
    expect(lockedFixture().verify()).resolves.toMatchObject({
      blockNumber: '123',
      localEid,
      delegate: recipient,
      paths: [
        {
          remoteEid: tronEid,
          sendLibrary: send,
          receiveLibrary: receive,
          sendUln: {
            confirmations: '9007199254740993',
            requiredDVNs: [dvn1, dvn2],
            optionalDVNCount: 255,
          },
          receiveUln: { confirmations: '19' },
          executor: { address: executor, maxMessageSize: '10000' },
        },
      ],
    }))

  it('records the locked policy in deployment evidence', () =>
    expect(lockedFixture().observe()).resolves.toMatchObject({
      layerzero: {
        localEid,
        delegate: recipient,
        paths: [{ remoteEid: tronEid }],
      },
    }))

  it('refuses deployment evidence if a previous receive library is still accepted', () => {
    const { readings, observe } = lockedFixture()
    readings.set(
      `${endpoint}:${pathGetter('receiveLibraryTimeout')}`,
      timeout(send, blockNumber + 1n),
    )

    return expect(observe()).rejects.toThrow(/receive grace/)
  })

  it.each([
    [recipient, endpointGetter, pad(send), /endpoint: observed/],
    [endpoint, pathGetter('getSendLibrary'), pad(blocked), /send library/],
    [
      endpoint,
      pathGetter('getReceiveLibrary'),
      concat([receiveResult(receive, false), pad('0x01')]),
      /malformed return data/,
    ],
    [endpoint, getter('eid()'), pad('0x01'), /eid/i],
    [endpoint, delegateGetter, pad(deployer), /delegate/],
    [endpoint, pathGetter('getSendLibrary'), pad(receive), /send library/],
    [endpoint, pathGetter('isDefaultSendLibrary'), pad('0x01'), /send library/],
    [
      endpoint,
      pathGetter('getReceiveLibrary'),
      receiveResult(receive, true),
      /receive library/,
    ],
    [
      endpoint,
      pathGetter('receiveLibraryTimeout'),
      timeout(receive, 0n),
      /grace/,
    ],
    [
      endpoint,
      pathGetter('receiveLibraryTimeout'),
      timeout(receive, 1n),
      /grace/,
    ],
    [
      endpoint,
      pathGetter('receiveLibraryTimeout'),
      timeout(zeroAddress, 124n),
      /grace/,
    ],
    [
      send,
      pathGetter('getAppUlnConfig'),
      storedUln(0n, [dvn1, dvn2]),
      /send ULN/,
    ],
    [
      receive,
      pathGetter('getAppUlnConfig'),
      storedUln(19n, [dvn2, dvn1]),
      /receive ULN/,
    ],
    [
      receive,
      pathGetter('getAppUlnConfig'),
      storedUln(20n, [dvn1, dvn2]),
      /receive ULN/,
    ],
    [
      receive,
      pathGetter('getAppUlnConfig'),
      storedUln(19n, [dvn1, dvn2], 0),
      /receive ULN/,
    ],
    [
      send,
      pathGetter('executorConfigs'),
      executorResult(0, executor),
      /executor/,
    ],
    [
      send,
      pathGetter('executorConfigs'),
      executorResult(10000, zeroAddress),
      /executor/,
    ],
  ] as const)(
    'rejects differing stored evidence (%s %s)',
    (target, call, value, error) => {
      const { readings, verify } = lockedFixture()
      readings.set(`${target}:${call}`, value)
      return expect(verify()).rejects.toThrow(error)
    },
  )

  it('rejects release vectors not aligned with the supplied EIDs', () => {
    const { input, verify } = lockedFixture()
    input.lzConfig.maxMessageSizes.pop()
    return expect(verify()).rejects.toThrow(/align/)
  })

  it('fails closed when the provider cannot serve a stored getter', () => {
    const { readings, verify } = lockedFixture()
    readings.delete(`${send}:${pathGetter('getAppUlnConfig')}`)
    return expect(verify()).rejects.toThrow(/unexpected pin read/)
  })
})
