const { alchemyRpc, checkPinBaselines } = require('../pin-baselines.cjs')

const address = `0x${'a'.repeat(40)}`
const endpoint = `0x${'b'.repeat(40)}`
const other = `0x${'c'.repeat(40)}`
const code = '0x00'
// Keccak-256 of one zero byte, not empty bytecode.
const runtime =
  '0xbc36789e7a1e281436464229828f817d6612f7b477d66591ff96a9e064bcc98a'
const block = '0x1234'

function wiring() {
  return {
    chains: {
      '1': {
        contracts: {
          LayerZeroProver: {
            address: address.toUpperCase().replace('0X', '0x'),
            constructor: { endpoint },
            runtimeCodeHash: runtime,
          },
          Portal: { address: other },
        },
      },
    },
  }
}

const addresses = { pinCommitments: { '1': { [address]: { endpoint } } } }

function rpc(bytecode: unknown) {
  return jest.fn(async (_chain: string, method: string) => {
    if (method === 'eth_blockNumber') return block
    if (method === 'eth_getCode') return bytecode
    throw new Error('Unexpected RPC method')
  })
}

it.each([code, '0x'])(
  'accepts a new pin with bytecode %s',
  async (bytecode) => {
    const read = rpc(bytecode)
    await checkPinBaselines(wiring(), addresses, {}, read)
    expect(read.mock.calls).toEqual([
      ['1', 'eth_blockNumber', []],
      ['1', 'eth_getCode', [address, block]],
    ])
  },
)

it('pins all new address checks on a chain to one block', async () => {
  const candidate = wiring()
  Object.assign(candidate.chains['1'].contracts.Portal, {
    constructor: { nativeErc20: endpoint },
    runtimeCodeHash: runtime,
  })
  const read = rpc(code)
  await checkPinBaselines(
    candidate,
    {
      pinCommitments: {
        '1': { [address]: { endpoint }, [other]: { nativeErc20: endpoint } },
      },
    },
    {},
    read,
  )
  expect(read.mock.calls).toEqual([
    ['1', 'eth_blockNumber', []],
    ['1', 'eth_getCode', [address, block]],
    ['1', 'eth_getCode', [other, block]],
  ])
})

it.each(['0x0', '0xzz', '0X', '0x\n', '0x00\n', null, { codeHash: runtime }])(
  'rejects malformed live bytecode %j',
  async (bytecode) => {
    await expect(
      checkPinBaselines(wiring(), addresses, {}, rpc(bytecode)),
    ).rejects.toThrow('invalid bytecode result')
  },
)

it('rejects live bytecode with a different Keccak-256 hash', async () => {
  await expect(
    checkPinBaselines(wiring(), addresses, {}, rpc('0x01')),
  ).rejects.toThrow('live runtime hash does not match')
})

it('rejects occupied pins without a published runtime hash', async () => {
  const candidate = wiring()
  Object.assign(candidate.chains['1'].contracts.LayerZeroProver, {
    runtimeCodeHash: undefined,
  })
  await expect(
    checkPinBaselines(candidate, addresses, {}, rpc(code)),
  ).rejects.toThrow('missing runtimeCodeHash')
  await checkPinBaselines(candidate, addresses, {}, rpc('0x'))
})

it('skips unchanged commitments even if absent from the previous active address map', async () => {
  const read = rpc(null)
  await checkPinBaselines(
    wiring(),
    addresses,
    { ...addresses, production: {} },
    read,
  )
  expect(read).not.toHaveBeenCalled()
})

it('rejects prior commitment drift and disagreement with current wiring before RPC', async () => {
  const read = rpc(null)
  const changed = {
    pinCommitments: { '1': { [address]: { endpoint: other } } },
  }
  await expect(
    checkPinBaselines(wiring(), addresses, changed, read),
  ).rejects.toThrow('previous commitment')
  await expect(checkPinBaselines(wiring(), changed, {}, read)).rejects.toThrow(
    'constructor pin',
  )
  expect(read).not.toHaveBeenCalled()
})

it('matches LayerZero tuples by field and preserves array order and prior values', async () => {
  const lzConfig = {
    sendLibrary: address,
    receiveLibrary: endpoint,
    executor: other,
    maxMessageSizes: ['10000', '392'],
    requiredDVNs: [endpoint],
    sendConfirmations: '19',
    receiveConfirmations: ['20', '21'],
  }
  const commitment = (tuple: unknown) => ({
    pinCommitments: { '1': { [address]: { endpoint, lzConfig: tuple } } },
  })
  const withTuple = (tuple: unknown) => {
    const candidate = wiring()
    Object.assign(candidate.chains['1'].contracts.LayerZeroProver.constructor, {
      lzConfig: tuple,
    })
    return candidate
  }
  const { sendLibrary, ...rest } = lzConfig
  const reordered = { ...rest, sendLibrary }
  const read = rpc(code)
  await checkPinBaselines(
    withTuple({
      ...rest,
      sendLibrary: `0x${sendLibrary.slice(2).toUpperCase()}`,
    }),
    commitment(lzConfig),
    commitment(reordered),
    read,
  )

  const changed = { ...lzConfig, maxMessageSizes: ['10000', '393'] }
  await expect(
    checkPinBaselines(
      withTuple(changed),
      commitment(changed),
      commitment(lzConfig),
      read,
    ),
  ).rejects.toThrow('previous commitment')
  await expect(
    checkPinBaselines(
      withTuple({ ...lzConfig, receiveConfirmations: ['21', '20'] }),
      commitment(lzConfig),
      {},
      read,
    ),
  ).rejects.toThrow('constructor pin lzConfig does not match wiring')
  const invalid = { ...lzConfig, executor: 'https://host/secret-fixture' }
  await expect(
    checkPinBaselines(withTuple(lzConfig), commitment(invalid), {}, read),
  ).rejects.toThrow(
    /^Candidate addresses.json has invalid constructor pins for 1 0x[a-f0-9]{40}$/,
  )
  expect(read).not.toHaveBeenCalled()
})

it('rejects dropping a retired commitment from a publication candidate', async () => {
  const previous = {
    pinCommitments: { '10': { [other]: { endpoint } } },
  }
  const read = rpc(null)
  await expect(
    checkPinBaselines(wiring(), addresses, previous, read),
  ).rejects.toThrow('does not preserve previous commitment')
  expect(read).not.toHaveBeenCalled()
})

it('redacts transport errors containing the Alchemy key', async () => {
  const read = alchemyRpc('secret-fixture', async (url: string) => {
    throw new Error(`Failed to connect to ${url}`)
  })
  await expect(read('10', 'eth_blockNumber', [])).rejects.toThrow(
    /^Alchemy RPC 10 eth_blockNumber request failed$/,
  )
})

it('fails closed when the provider cannot return code at the pinned block', async () => {
  const read = alchemyRpc(
    'fixture-key',
    async (_url: string, init: RequestInit) =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        ...(JSON.parse(String(init.body)).method === 'eth_blockNumber'
          ? { result: block }
          : {
              error: { code: -32000, message: 'historical state unavailable' },
            }),
      }),
  )
  await expect(
    checkPinBaselines(wiring(), addresses, {}, read),
  ).rejects.toThrow('Alchemy RPC 1 eth_getCode did not return a result')
})
