const { alchemyRpc, checkPinBaselines } = require('../pin-baselines.cjs')

const address = `0x${'a'.repeat(40)}`
const endpoint = `0x${'b'.repeat(40)}`
const other = `0x${'c'.repeat(40)}`
const runtime = `0x${'d'.repeat(64)}`
const empty =
  '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470'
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

function rpc(codeHash: unknown) {
  return jest.fn(async (_chain: string, method: string) => {
    if (method === 'eth_blockNumber') return block
    if (method === 'eth_getProof') return { address, codeHash }
    throw new Error('Unexpected RPC method')
  })
}

it.each([runtime, empty])(
  'accepts a new pin with code hash %s',
  async (codeHash) => {
    const read = rpc(codeHash)
    await checkPinBaselines(wiring(), addresses, {}, read)
    expect(read.mock.calls).toEqual([
      ['1', 'eth_blockNumber', []],
      ['1', 'eth_getProof', [address, [], block]],
    ])
  },
)

it('pins all new address checks on a chain to one block', async () => {
  const candidate = wiring()
  Object.assign(candidate.chains['1'].contracts.Portal, {
    constructor: { nativeErc20: endpoint },
    runtimeCodeHash: runtime,
  })
  const read = jest.fn(async (_chain, method, params) =>
    method === 'eth_blockNumber'
      ? block
      : { address: params[0], codeHash: runtime },
  )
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
    ['1', 'eth_getProof', [address, [], block]],
    ['1', 'eth_getProof', [other, [], block]],
  ])
})

it.each([`0x${'e'.repeat(64)}`, `0x${'0'.repeat(64)}`, '0x', null])(
  'rejects unknown or malformed live code hash %s',
  async (codeHash) => {
    await expect(
      checkPinBaselines(wiring(), addresses, {}, rpc(codeHash)),
    ).rejects.toThrow()
  },
)

it('rejects occupied pins without a published runtime hash', async () => {
  const candidate = wiring()
  Object.assign(candidate.chains['1'].contracts.LayerZeroProver, {
    runtimeCodeHash: undefined,
  })
  await expect(
    checkPinBaselines(candidate, addresses, {}, rpc(runtime)),
  ).rejects.toThrow('missing runtimeCodeHash')
  await checkPinBaselines(candidate, addresses, {}, rpc(empty))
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
  const read = rpc(runtime)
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

it('rejects a proof for a different account even if its runtime hash matches', async () => {
  const read = jest.fn(async (_chain: string, method: string) =>
    method === 'eth_blockNumber'
      ? block
      : { address: other, codeHash: runtime },
  )
  await expect(
    checkPinBaselines(wiring(), addresses, {}, read),
  ).rejects.toThrow('invalid account proof result')
})
