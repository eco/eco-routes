import { createHash } from 'crypto'
import type { Address } from 'viem'
import { planSvmReadiness } from '../svm-readiness-plan'
import type { ReleaseConfig } from '../config'

const { alchemyReadAccounts, checkSvmReadiness } = require('../svm-ready.cjs')

const EVM = '0x1111111111111111111111111111111111111111'
const TRON = '0x2222222222222222222222222222222222222222'
const chains = {
  '1': { HyperProver: EVM, LayerZeroProver: EVM, CCTPProver: EVM },
  '728126428': { HyperProverTron: TRON, LayerZeroProverTron: TRON },
} satisfies Record<string, Record<string, Address>>
const config: ReleaseConfig = {
  schema: 1,
  svmVersion: '3.4.0',
  production: {
    HyperProver: { contract: 'HyperProver.sol:HyperProver', args: {} },
    HyperProverTron: {
      contract: 'HyperProver.sol:HyperProver',
      tvm: true,
      args: {},
    },
    LayerZeroProverTron: {
      contract: 'LayerZeroProver.sol:LayerZeroProver',
      tvm: true,
      args: {},
    },
    LayerZeroProver: {
      contract: 'LayerZeroProver.sol:LayerZeroProver',
      args: {
        domainConfig: {
          $withoutOwnChain: [
            { domain: 30101, chainId: 1 },
            { domain: 30420, chainId: 728126428 },
          ],
        },
      },
    },
    CCTPProver: {
      contract: 'CCTPProver.sol:CCTPProver',
      args: { domainConfig: [{ domain: 0, chainId: 1 }] },
    },
  },
}
const programs = {
  hyper_prover: { address: 'Eco8nUaVtNw3pXDVn8dtyjE5fhe47D4RQ6pykQ3Q5n6o' },
  layerzero_prover: { address: 'EcoqBdx7pogm3XSw7MesckyvEHEhDBYtMDXSmyfH5drh' },
  cctp_prover: { address: 'Eco15kAffgJXRztRGzc8SLrLasEAkfrsc4jc31VgANSk' },
}
const archive = Buffer.from(JSON.stringify(programs))
const svm = {
  version: config.svmVersion,
  programIdsSha256: createHash('sha256').update(archive).digest('hex'),
  readiness: planSvmReadiness(config, chains, programs),
}
const peerBytes = (address: Address): string =>
  address.slice(2).padStart(64, '0')
const account = (address: string, hex: string) => ({
  owner: address,
  executable: false,
  lamports: 1,
  data: encoded(Buffer.from(hex, 'hex')),
})
const encoded = (data: Buffer): [string, string] => [
  data.toString('base64'),
  'base64',
]
type RpcAccount = {
  owner: string
  executable: boolean
  data: [string, string]
} | null
const check = (read: (keys: string[]) => Promise<RpcAccount[]>) =>
  checkSvmReadiness(svm, archive, read)

const hyper = account(
  programs.hyper_prover.address,
  `9b0caae01efacc8202000000${peerBytes(TRON)}${peerBytes(EVM)}`,
)
const layerzero = account(
  programs.layerzero_prover.address,
  `8230f7f4b6bf1e1a0200000095750000${peerBytes(EVM)}0100000000000000d4760000${peerBytes(TRON)}dc53662b00000000${'00'.repeat(32)}`,
)
const cctp = account(
  programs.cctp_prover.address,
  `9b0caae01efacc8201000000000000000100000000000000${peerBytes(EVM)}`,
)

it('allows fresh programs and exact immutable peers, even in a different order', async () => {
  const statuses = await check(async (keys) => {
    expect(keys.slice(0, 2)).toEqual([
      'EyS8NG68zjCWpvWqWu5zWGuytv2uvq232MdDhgJQ94hr',
      '9Tv4vZRgRVkbUoExXqofmzV4DQTZxBK732zZi8PixEPF',
    ])
    return [hyper, layerzero, null]
  })
  expect(statuses).toEqual([
    'hyper_prover: initialized with matching peers',
    'layerzero_prover: initialized with matching peers',
    'cctp_prover: not initialized',
  ])
  await expect(check(async () => [hyper, layerzero, cctp])).resolves.toContain(
    'cctp_prover: initialized with matching peers',
  )
})

it('allows a funded but uninitialized config PDA', async () => {
  const funded = account('11111111111111111111111111111111', '')
  await expect(check(async () => [funded, null, null])).resolves.toContain(
    'hyper_prover: not initialized',
  )
})

it('rejects a v3.4.0-style initialized whitelist missing Tron', async () => {
  const stale = account(
    programs.hyper_prover.address,
    `9b0caae01efacc8201000000${peerBytes(EVM)}`,
  )
  await expect(check(async () => [stale, null, null])).rejects.toThrow(
    'hyper_prover is initialized with different peers',
  )
})

it('rejects a LayerZero mapping with the right address and wrong domain', async () => {
  const wrongDomain = Buffer.from(layerzero.data[0], 'base64')
  wrongDomain.writeUInt32LE(30421, 56)
  await expect(
    check(async () => [
      null,
      { ...layerzero, data: encoded(wrongDomain) },
      null,
    ]),
  ).rejects.toThrow('layerzero_prover is initialized with different peers')
})

it('fails closed on truncated account data or an unavailable RPC', async () => {
  await expect(
    check(async () => [
      {
        ...hyper,
        data: encoded(Buffer.from(hyper.data[0], 'base64').subarray(0, 44)),
      },
      null,
      null,
    ]),
  ).rejects.toThrow('invalid hyper_prover config')
  await expect(
    check(async () => {
      throw new Error('RPC unavailable')
    }),
  ).rejects.toThrow('RPC unavailable')
})

it('rejects changed archived program IDs before making an RPC call', async () => {
  const read = jest.fn()
  await expect(checkSvmReadiness(svm, Buffer.from('{}'), read)).rejects.toThrow(
    'Archived Solana program IDs do not match',
  )
  expect(read).not.toHaveBeenCalled()
})

it('requires an Alchemy key and sends finalized account reads only to Alchemy', async () => {
  expect(() => alchemyReadAccounts('')).toThrow('ALCHEMY_API_KEY is required')
  const request = jest.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({ result: { value: [hyper, layerzero, cctp] } }),
  )
  await expect(
    check(alchemyReadAccounts('fixture-key', request)),
  ).resolves.toHaveLength(3)
  expect(request).toHaveBeenCalledTimes(1)
  const [url, init] = request.mock.calls[0]
  expect(url).toBe('https://solana-mainnet.g.alchemy.com/v2/fixture-key')
  expect(JSON.parse(String(init?.body))).toMatchObject({
    method: 'getMultipleAccounts',
    params: [
      svm.readiness.map(({ key }) => key),
      { commitment: 'finalized', encoding: 'base64' },
    ],
  })
})

it('redacts credential-bearing transport failures', async () => {
  const request = jest.fn(async (url: string) => {
    throw new Error(`Network error connecting to ${url}`)
  })
  await expect(
    check(alchemyReadAccounts('fixture-key', request)),
  ).rejects.toEqual(new Error('Alchemy Solana RPC request failed'))
  expect(request).toHaveBeenCalledTimes(1)
})

it.each([429, 500, 503])(
  'retries HTTP %i at most twice and does not retry peer mismatch',
  async (status) => {
    const stale = account(
      programs.hyper_prover.address,
      '9b0caae01efacc8200000000',
    )
    const request = jest
      .fn()
      .mockResolvedValueOnce(new Response(null, { status }))
      .mockResolvedValueOnce(
        Response.json({ result: { value: [stale, null, null] } }),
      )
    await expect(
      check(alchemyReadAccounts('fixture-key', request)),
    ).rejects.toThrow('hyper_prover is initialized with different peers')
    expect(request).toHaveBeenCalledTimes(2)

    const unavailable = jest.fn(async () => new Response(null, { status }))
    await expect(
      check(alchemyReadAccounts('fixture-key', unavailable)),
    ).rejects.toThrow(`HTTP ${status}`)
    expect(unavailable).toHaveBeenCalledTimes(3)
  },
)

it('does not retry HTTP authentication errors', async () => {
  const request = jest.fn(async () => new Response(null, { status: 401 }))
  await expect(
    check(alchemyReadAccounts('fixture-key', request)),
  ).rejects.toThrow('HTTP 401')
  expect(request).toHaveBeenCalledTimes(1)
})

it('finds each chain peer by its contract, whatever the instance is called', () => {
  const { CCTPProver, ...rest } = config.production
  const renamed: ReleaseConfig = {
    ...config,
    production: { ...rest, CctpBridge: CCTPProver },
  }
  const { CCTPProver: address, ...others } = chains['1']
  const renamedChains = { ...chains, '1': { ...others, CctpBridge: address } }

  expect(planSvmReadiness(renamed, renamedChains, programs)).toEqual(
    svm.readiness,
  )
})
