/**
 * Drives the real rent-energy-mainnet.ts CLI (argv + env, `main()` runs on import) against a
 * mocked TronWeb, so nothing here touches a network or a real key.
 */
import { ethers } from 'ethers'
import { TronWeb } from 'tronweb'

jest.mock('tronweb', () => ({ TronWeb: jest.fn() }))

const RENTAL = 'TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd'
const ME = 'TTestDeployerAddressForRentalSpec1'
const ME_HEX = '41' + '12'.repeat(20)
const coder = ethers.AbiCoder.defaultAbiCoder()
const word = (n: bigint) => n.toString(16).padStart(64, '0')

// Fixed chain state: 9 energy per staked TRX and a rental rate of 1e9 (1e18-scaled, per second).
// TARGET_ENERGY 900_000 → delegate 100_000 TRX. Hand-computed from the documented formula:
//   prepay = 1e11 sun * 1e9 * (7_200 + 86_400) / 1e18 * 125% + max(20 TRX, 0.01% of 1e11)
//          = 11_700_000 + 20_000_000 = 31_700_000 sun (31.7 TRX)
const TRX_AMOUNT_SUN = 100_000_000_000n
const PREPAY_SUN = 31_700_000
const MIN_BALANCE_SUN = PREPAY_SUN + 50_000_000 // prepay + bandwidth margin

type Tw = ReturnType<typeof fakeTronWeb>

function fakeTronWeb(opts: { rentalAmount?: bigint } = {}) {
  const tw = {
    defaultAddress: {
      base58: ME as string | false,
      hex: ME_HEX as string | false,
    },
    setAddress: jest.fn((address: string) => {
      tw.defaultAddress.base58 = address
    }),
    trx: {
      getAccountResources: jest.fn(async () => ({
        TotalEnergyLimit: 90_000_000_000,
        TotalEnergyWeight: 10_000_000_000,
        EnergyLimit: 900_000,
        EnergyUsed: 0,
      })),
      getBalance: jest.fn(async () => MIN_BALANCE_SUN),
      sign: jest.fn(async (tx: object) => ({ ...tx, signature: ['sig'] })),
      sendRawTransaction: jest.fn(async () => ({ result: true, txid: 'aa' })),
      getTransactionInfo: jest.fn(
        async (): Promise<object> => ({
          id: 'aa',
          receipt: { result: 'SUCCESS' },
        }),
      ),
    },
    transactionBuilder: {
      triggerConstantContract: jest.fn(async (_t: string, selector: string) => {
        const results: Record<string, string> = {
          '_rentalRate(uint256,uint256)': word(1_000_000_000n),
          'getRentInfo(address,address,uint256)': coder
            .encode(['uint256', 'uint256'], [5_000_000n, 0n])
            .slice(2),
          'rentals(address,address,uint256)': coder
            .encode(
              ['uint256', 'uint256', 'uint256'],
              [opts.rentalAmount ?? TRX_AMOUNT_SUN, 5_000_000n, 1n],
            )
            .slice(2),
        }
        return {
          result: { result: true },
          constant_result: [results[selector]],
        }
      }),
      triggerSmartContract: jest.fn(
        async (): Promise<object> => ({
          result: { result: true },
          transaction: { txID: 'aa' },
        }),
      ),
    },
  }
  return tw
}

const ENV_KEYS = [
  'PRIVATE_KEY',
  'TARGET_ENERGY',
  'RENT_HOURS',
  'MAX_PREPAY_TRX',
  'TRON_RPC_URL',
  'TRON_PRO_API_KEY',
]
const savedArgv = process.argv
const savedEnv = { ...process.env }
let errors: jest.SpyInstance

beforeEach(() => {
  // Collapse the script's sleeps (receipt polling, rate-limit back-off) to zero.
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
    fn()
    return 0
  }) as unknown as typeof setTimeout)
  jest.spyOn(console, 'log').mockImplementation(() => {})
  errors = jest.spyOn(console, 'error').mockImplementation(() => {})
  for (const k of ENV_KEYS) delete process.env[k]
  process.env.TARGET_ENERGY = '900000'
})

afterEach(() => {
  jest.restoreAllMocks()
  process.argv = savedArgv
  process.env = { ...savedEnv }
  process.exitCode = undefined
})

/** Runs the CLI once and resolves with its failure message, or undefined on success. */
async function run(
  tw: Tw,
  args: string[],
  env: Record<string, string> = {},
): Promise<string | undefined> {
  ;(TronWeb as unknown as jest.Mock).mockReset().mockImplementation(() => tw)
  Object.assign(process.env, env)
  process.argv = ['node', 'rent-energy-mainnet.ts', ...args]
  process.exitCode = undefined
  jest.isolateModules(() => {
    require('../rent-energy-mainnet')
  })
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))
  if (process.exitCode !== 1) return undefined
  return errors.mock.calls.map((c) => String(c[0])).join('\n')
}

const key = () => ({ PRIVATE_KEY: ethers.hexlify(ethers.randomBytes(32)) })

function expectNothingSigned(tw: Tw) {
  expect(tw.transactionBuilder.triggerSmartContract).not.toHaveBeenCalled()
  expect(tw.trx.sign).not.toHaveBeenCalled()
  expect(tw.trx.sendRawTransaction).not.toHaveBeenCalled()
}

describe('rent-energy-mainnet.ts --quote', () => {
  it('is the default mode and never signs', async () => {
    const tw = fakeTronWeb()
    expect(await run(tw, [], key())).toBeUndefined()
    expect(tw.transactionBuilder.triggerConstantContract).toHaveBeenCalledWith(
      RENTAL,
      '_rentalRate(uint256,uint256)',
      {},
      [
        { type: 'uint256', value: TRX_AMOUNT_SUN.toString() },
        { type: 'uint256', value: '1' },
      ],
      ME,
    )
    expectNothingSigned(tw)
  })

  it('quotes for --address without a key, and the client holds no key', async () => {
    const tw = fakeTronWeb()
    const other = 'TOtherAccountQuotedWithoutAnyKey11'
    expect(await run(tw, ['--quote', '--address', other])).toBeUndefined()
    const opts = (TronWeb as unknown as jest.Mock).mock.calls[0][0]
    expect(opts.privateKey).toBeUndefined()
    expect(tw.setAddress).toHaveBeenCalledWith(other)
    expect(tw.trx.getBalance).toHaveBeenCalledWith(other)
    expectNothingSigned(tw)
  })

  it('refuses without PRIVATE_KEY or --address', async () => {
    const tw = fakeTronWeb()
    expect(await run(tw, ['--quote'])).toMatch(/PRIVATE_KEY required/)
    expect(TronWeb).not.toHaveBeenCalled()
  })

  it('retries a TronGrid 429 instead of failing', async () => {
    const tw = fakeTronWeb()
    tw.trx.getBalance
      .mockRejectedValueOnce(new Error('Request failed with status code 429'))
      .mockResolvedValue(MIN_BALANCE_SUN)
    expect(await run(tw, [], key())).toBeUndefined()
    expect(tw.trx.getBalance).toHaveBeenCalledTimes(2)
  })
})

describe('rent-energy-mainnet.ts --execute', () => {
  it('rents with the exact calldata and call value', async () => {
    const tw = fakeTronWeb()
    expect(await run(tw, ['--execute'], key())).toBeUndefined()
    expect(tw.transactionBuilder.triggerSmartContract).toHaveBeenCalledTimes(1)
    expect(tw.transactionBuilder.triggerSmartContract).toHaveBeenCalledWith(
      RENTAL,
      'rentResource(address,uint256,uint256)',
      { feeLimit: 300_000_000, callValue: PREPAY_SUN },
      [
        { type: 'address', value: ME },
        { type: 'uint256', value: TRX_AMOUNT_SUN.toString() },
        { type: 'uint256', value: '1' },
      ],
      ME_HEX,
    )
    expect(tw.trx.sign).toHaveBeenCalledWith({ txID: 'aa' })
    expect(tw.trx.sendRawTransaction).toHaveBeenCalledTimes(1)
  })

  it('refuses without PRIVATE_KEY even with --address', async () => {
    const tw = fakeTronWeb()
    expect(
      await run(tw, [
        '--execute',
        '--address',
        'TOtherAccountQuotedWithoutAnyKey11',
      ]),
    ).toMatch(/PRIVATE_KEY required/)
    expect(TronWeb).not.toHaveBeenCalled()
  })

  it('refuses a prepay above MAX_PREPAY_TRX', async () => {
    const tw = fakeTronWeb()
    const error = await run(tw, ['--execute'], {
      ...key(),
      MAX_PREPAY_TRX: '31', // prepay is 31.7 TRX
    })
    expect(error).toMatch(/exceeds MAX_PREPAY_TRX/)
    expectNothingSigned(tw)
  })

  it('accepts a prepay at or under MAX_PREPAY_TRX', async () => {
    const tw = fakeTronWeb()
    expect(
      await run(tw, ['--execute'], { ...key(), MAX_PREPAY_TRX: '32' }),
    ).toBeUndefined()
    expect(tw.trx.sendRawTransaction).toHaveBeenCalledTimes(1)
  })

  it.each(['31.5', 'abc'])(
    'refuses a MAX_PREPAY_TRX of %p that is not whole TRX',
    async (cap) => {
      const tw = fakeTronWeb()
      expect(
        await run(tw, ['--execute'], { ...key(), MAX_PREPAY_TRX: cap }),
      ).toMatch(/MAX_PREPAY_TRX must be a whole number of TRX/)
      expectNothingSigned(tw)
    },
  )

  it('refuses when the balance is below prepay + 50 TRX', async () => {
    const tw = fakeTronWeb()
    tw.trx.getBalance.mockResolvedValue(MIN_BALANCE_SUN - 1)
    expect(await run(tw, ['--execute'], key())).toMatch(/insufficient TRX/)
    expectNothingSigned(tw)
  })

  it('fails when the transaction cannot be built, before signing', async () => {
    const tw = fakeTronWeb()
    tw.transactionBuilder.triggerSmartContract.mockResolvedValue({
      result: {},
    })
    expect(await run(tw, ['--execute'], key())).toMatch(/build failed/)
    expect(tw.trx.sign).not.toHaveBeenCalled()
    expect(tw.trx.sendRawTransaction).not.toHaveBeenCalled()
  })

  it('fails when the broadcast is rejected', async () => {
    const tw = fakeTronWeb()
    tw.trx.sendRawTransaction.mockResolvedValue({ result: false } as never)
    expect(await run(tw, ['--execute'], key())).toMatch(/broadcast failed/)
    expect(tw.trx.getTransactionInfo).not.toHaveBeenCalled()
  })

  it('fails on a reverted receipt', async () => {
    const tw = fakeTronWeb()
    tw.trx.getTransactionInfo.mockResolvedValue({
      id: 'aa',
      receipt: { result: 'REVERT' },
    })
    expect(await run(tw, ['--execute'], key())).toMatch(/tx failed/)
  })

  it('times out after 30 polls without a receipt', async () => {
    const tw = fakeTronWeb()
    tw.trx.getTransactionInfo.mockResolvedValue({})
    expect(await run(tw, ['--execute'], key())).toMatch(
      /tx confirmation timed out/,
    )
    expect(tw.trx.getTransactionInfo).toHaveBeenCalledTimes(30)
  })

  it('fails when energy is still below target after the rental', async () => {
    const tw = fakeTronWeb()
    tw.trx.getAccountResources.mockResolvedValue({
      TotalEnergyLimit: 90_000_000_000,
      TotalEnergyWeight: 10_000_000_000,
      EnergyLimit: 899_999,
      EnergyUsed: 0,
    })
    expect(await run(tw, ['--execute'], key())).toMatch(
      /energy below target after rent/,
    )
  })
})

describe('rent-energy-mainnet.ts --return', () => {
  it('returns the full delegation with no call value', async () => {
    const tw = fakeTronWeb({ rentalAmount: 123_000_000n })
    expect(await run(tw, ['--return'], key())).toBeUndefined()
    const lookup = [
      { type: 'address', value: ME },
      { type: 'address', value: ME },
      { type: 'uint256', value: '1' },
    ]
    expect(tw.transactionBuilder.triggerConstantContract).toHaveBeenCalledWith(
      RENTAL,
      'rentals(address,address,uint256)',
      {},
      lookup,
      ME,
    )
    expect(tw.transactionBuilder.triggerSmartContract).toHaveBeenCalledTimes(1)
    expect(tw.transactionBuilder.triggerSmartContract).toHaveBeenCalledWith(
      RENTAL,
      'returnResource(address,uint256,uint256)',
      { feeLimit: 300_000_000, callValue: 0 },
      [
        { type: 'address', value: ME },
        { type: 'uint256', value: '123000000' },
        { type: 'uint256', value: '1' },
      ],
      ME_HEX,
    )
    expect(tw.trx.sendRawTransaction).toHaveBeenCalledTimes(1)
  })

  it('refuses when there is no active rental order', async () => {
    const tw = fakeTronWeb({ rentalAmount: 0n })
    expect(await run(tw, ['--return'], key())).toMatch(/no active rental order/)
    expectNothingSigned(tw)
  })

  it('fails on a reverted return receipt', async () => {
    const tw = fakeTronWeb()
    tw.trx.getTransactionInfo.mockResolvedValue({
      id: 'aa',
      receipt: { result: 'REVERT' },
    })
    expect(await run(tw, ['--return'], key())).toMatch(/tx failed/)
  })
})
