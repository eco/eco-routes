/**
 * Drives the real deploy-tron-next-gen-prover.ts CLI (argv + env, `main()` runs on import)
 * against a mocked TronWeb and stub prover artifacts, so it needs neither a network nor
 * `forge build`. Covers the dry run, the hyper/polymer preflights, the occupied-address
 * rerun and the --execute energy gate.
 */
import { ethers } from 'ethers'
import { TronWeb } from 'tronweb'
import { predictTronCreate2Address } from '../layerzero-tron-prover'
import {
  NEXT_GEN,
  aggregatorProverConstructorArgs,
  buildInitCode,
  leftPad,
  parseTronAddress,
  toTronBase58,
} from '../next-gen-tron-provers'

jest.mock('tronweb', () => ({ TronWeb: jest.fn() }))

// Stub artifacts: the CLI only needs each constructor ABI and some creation bytecode.
jest.mock('fs', () => {
  const actual = jest.requireActual('fs')
  const t = jest.requireActual('../next-gen-tron-provers')
  const types: Record<string, string[]> = {
    AggregatorProver: t.AGGREGATOR_PROVER_CONSTRUCTOR_TYPES,
    HyperProver: t.HYPER_PROVER_CONSTRUCTOR_TYPES,
    PolymerProver: t.POLYMER_PROVER_CONSTRUCTOR_TYPES,
  }
  const stub = (p: unknown) => {
    const name = /(\w+)\.sol\/\1\.json$/.exec(String(p))?.[1]
    return name && types[name]
      ? JSON.stringify({
          abi: [`constructor(${types[name].join(', ')})`],
          bytecode: { object: '0x6080604052' },
        })
      : undefined
  }
  return {
    ...actual,
    existsSync: (p: unknown) => stub(p) !== undefined || actual.existsSync(p),
    readFileSync: (p: unknown, ...rest: unknown[]) =>
      stub(p) ?? actual.readFileSync(p, ...rest),
  }
})

const coder = ethers.AbiCoder.defaultAbiCoder()
const FACTORY = parseTronAddress(
  'TRoohco2jc4Cmfbh92CWcfNtdBmBDj3fzy',
  'factory',
)
const HYPER = '0x' + '11'.repeat(20)
const LAYERZERO = '0x' + '22'.repeat(20)
const SALT = ethers.zeroPadValue('0xec04', 32)
const ARGS = aggregatorProverConstructorArgs([HYPER, LAYERZERO])
const PREDICTED = predictTronCreate2Address(
  FACTORY,
  SALT,
  buildInitCode('0x6080604052', ARGS.encoded),
)
const DEPLOYER = 'TTestDeployerAddressForDeploySpec'
const DEPLOYED_TOPIC = ethers.id('Deployed(address,bytes32)').slice(2)
const SIM_ENERGY = 1_000_000
const CLI_ARGS = [
  '--contract',
  'aggregator',
  '--salt',
  SALT,
  '--hyper',
  HYPER,
  '--layerzero',
  LAYERZERO,
]

type Tw = ReturnType<typeof fakeTronWeb>

const ok = (hex: string) => ({
  result: { result: true },
  constant_result: [hex.slice(2)],
})

/** A Tron node where the factory and both members hold code, plus `extraCode`. */
function fakeTronWeb(
  opts: { extraCode?: string[]; energy?: number; localDomain?: number } = {},
) {
  const withCode = new Set(
    [FACTORY, HYPER, LAYERZERO, ...(opts.extraCode ?? [])].map(toTronBase58),
  )
  const proofType: Record<string, string> = {
    [toTronBase58(HYPER)]: 'Hyperlane',
    [toTronBase58(LAYERZERO)]: 'LayerZero',
    [toTronBase58(PREDICTED)]: 'Aggregator',
  }
  return {
    defaultAddress: { base58: DEPLOYER as string | false },
    trx: {
      getContract: jest.fn(async (b58: string) =>
        withCode.has(b58) ? { code_hash: 'ab'.repeat(32) } : {},
      ),
      getBalance: jest.fn(async () => 1_000_000_000),
      getAccountResources: jest.fn(async () => ({
        EnergyLimit: opts.energy ?? 0,
        EnergyUsed: 0,
      })),
      getChainParameters: jest.fn(async () => [
        { key: 'getEnergyFee', value: 100 },
      ]),
      sign: jest.fn(async (tx: object) => ({ ...tx, signature: ['sig'] })),
      sendRawTransaction: jest.fn(async () => ({ result: true, txid: 'aa' })),
      getTransactionInfo: jest.fn(
        async (): Promise<object> => ({
          id: 'aa',
          receipt: { result: 'SUCCESS', energy_usage_total: SIM_ENERGY },
          fee: 0,
          log: [
            {
              topics: [DEPLOYED_TOPIC, PREDICTED.slice(2).padStart(64, '0')],
            },
          ],
        }),
      ),
    },
    transactionBuilder: {
      triggerConstantContract: jest.fn(
        async (
          target: string,
          signature: string,
          options: { rawParameter?: string },
        ): Promise<object> => {
          switch (signature) {
            case 'PORTAL()':
              return ok(coder.encode(['address'], [NEXT_GEN.portalTron]))
            case 'localDomain()':
              return ok(
                coder.encode(['uint32'], [opts.localDomain ?? 728126428]),
              )
            case 'getProofType()':
              return ok(coder.encode(['string'], [proofType[target]]))
            case 'getMembers()':
              return ok(coder.encode(['address[]'], [[HYPER, LAYERZERO]]))
            case 'getWhitelist()':
              return ok(
                coder.encode(['bytes32[]'], [[HYPER, LAYERZERO].map(leftPad)]),
              )
            case 'deploy(bytes,bytes32)': {
              // Behaves like the factory: the address follows from the calldata.
              const [initCode, salt] = coder.decode(
                ['bytes', 'bytes32'],
                '0x' + options.rawParameter,
              )
              return {
                ...ok(
                  coder.encode(
                    ['address'],
                    [predictTronCreate2Address(FACTORY, salt, initCode)],
                  ),
                ),
                energy_used: SIM_ENERGY,
              }
            }
          }
          return { result: {} }
        },
      ),
      triggerSmartContract: jest.fn(async () => ({
        result: { result: true },
        transaction: { txID: 'aa' },
      })),
    },
  }
}

const savedArgv = process.argv
const savedEnv = { ...process.env }
let logs: jest.SpyInstance
let errors: jest.SpyInstance

beforeEach(() => {
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
    fn()
    return 0
  }) as unknown as typeof setTimeout)
  logs = jest.spyOn(console, 'log').mockImplementation(() => {})
  errors = jest.spyOn(console, 'error').mockImplementation(() => {})
  for (const k of [
    'PRIVATE_KEY',
    'TRON_RPC_URL',
    'TRON_CREATE2_FACTORY',
    'TRON_PRO_API_KEY',
  ])
    delete process.env[k]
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
  process.argv = ['node', 'deploy-tron-next-gen-prover.ts', ...args]
  process.exitCode = undefined
  jest.isolateModules(() => {
    require('../deploy-tron-next-gen-prover')
  })
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r))
  if (process.exitCode !== 1) return undefined
  return errors.mock.calls.map((c) => String(c[0])).join('\n')
}

const key = () => ({ PRIVATE_KEY: ethers.hexlify(ethers.randomBytes(32)) })
const output = () => logs.mock.calls.map((c) => String(c[0])).join('\n')
const simulated = (tw: Tw) =>
  tw.transactionBuilder.triggerConstantContract.mock.calls.some(
    (c) => c[1] === 'deploy(bytes,bytes32)',
  )

function expectNothingSigned(tw: Tw) {
  expect(tw.transactionBuilder.triggerSmartContract).not.toHaveBeenCalled()
  expect(tw.trx.sign).not.toHaveBeenCalled()
  expect(tw.trx.sendRawTransaction).not.toHaveBeenCalled()
}

describe('deploy-tron-next-gen-prover.ts dry run', () => {
  it('is the default: simulates the predicted address and signs nothing', async () => {
    const tw = fakeTronWeb()
    expect(await run(tw, CLI_ARGS)).toBeUndefined()
    const opts = (TronWeb as unknown as jest.Mock).mock.calls[0][0]
    expect(opts.privateKey).toBeUndefined()
    expect(simulated(tw)).toBe(true)
    expect(output()).toContain(`predicted: ${toTronBase58(PREDICTED)}`)
    expect(output()).toContain('[dry run] nothing signed or sent')
    expectNothingSigned(tw)
  })

  it('refuses a simulation that lands off the predicted address', async () => {
    const tw = fakeTronWeb()
    const view = tw.transactionBuilder.triggerConstantContract
    const real = view.getMockImplementation()!
    view.mockImplementation(async (target, signature, options) =>
      signature === 'deploy(bytes,bytes32)'
        ? ok(coder.encode(['address'], ['0x' + '33'.repeat(20)]))
        : real(target, signature, options),
    )
    expect(await run(tw, CLI_ARGS)).toMatch(/Simulation deploys at/)
    expectNothingSigned(tw)
  })
})

describe('deploy-tron-next-gen-prover.ts hyper and polymer preflight', () => {
  const hyper = ['--contract', 'hyper', '--salt', SALT]
  const polymer = ['--contract', 'polymer', '--salt', SALT]
  const { portalTron, tronMailbox, tronCrossL2ProverV2 } = NEXT_GEN

  it('hyper: dry-runs when the Mailbox localDomain() is Tron', async () => {
    const tw = fakeTronWeb({ extraCode: [portalTron, tronMailbox] })
    expect(await run(tw, hyper)).toBeUndefined()
    expect(output()).toContain('Mailbox localDomain() = 728126428')
    expect(output()).toContain('[dry run] nothing signed or sent')
    expectNothingSigned(tw)
  })

  it('hyper: refuses a Mailbox whose localDomain() is not Tron', async () => {
    const tw = fakeTronWeb({
      extraCode: [portalTron, tronMailbox],
      localDomain: 1,
    })
    expect(await run(tw, hyper)).toMatch(
      /Mailbox localDomain\(\) is 1, expected 728126428/,
    )
    expect(simulated(tw)).toBe(false)
    expectNothingSigned(tw)
  })

  it('hyper: refuses a codeless Mailbox', async () => {
    const tw = fakeTronWeb({ extraCode: [portalTron] })
    expect(await run(tw, hyper)).toMatch(/Mailbox .* has no code on Tron/)
    expect(simulated(tw)).toBe(false)
  })

  it('polymer: dry-runs when PortalTron and CrossL2ProverV2 hold code', async () => {
    const tw = fakeTronWeb({ extraCode: [portalTron, tronCrossL2ProverV2] })
    expect(await run(tw, polymer)).toBeUndefined()
    expect(output()).toContain('[dry run] nothing signed or sent')
    expectNothingSigned(tw)
  })

  it('polymer: refuses a codeless CrossL2ProverV2', async () => {
    const tw = fakeTronWeb({ extraCode: [portalTron] })
    expect(await run(tw, polymer)).toMatch(
      /CrossL2ProverV2 .* has no code on Tron/,
    )
    expect(simulated(tw)).toBe(false)
  })
})

describe('deploy-tron-next-gen-prover.ts occupied address', () => {
  it('reads the contract back instead of deploying', async () => {
    const tw = fakeTronWeb({ extraCode: [PREDICTED] })
    expect(await run(tw, [...CLI_ARGS, '--execute'], key())).toBeUndefined()
    expect(output()).toContain('already exists at the predicted address')
    expect(output()).toContain('all 3 checks passed')
    expect(simulated(tw)).toBe(false)
    expectNothingSigned(tw)
  })

  it('fails when the occupant does not read back as this aggregator', async () => {
    const tw = fakeTronWeb({ extraCode: [PREDICTED] })
    const view = tw.transactionBuilder.triggerConstantContract
    const real = view.getMockImplementation()!
    view.mockImplementation(async (target, signature, options) =>
      signature === 'getMembers()'
        ? ok(coder.encode(['address[]'], [[LAYERZERO, HYPER]]))
        : real(target, signature, options),
    )
    expect(await run(tw, CLI_ARGS)).toMatch(/1 of 3 read-back checks failed/)
    expectNothingSigned(tw)
  })
})

describe('deploy-tron-next-gen-prover.ts --execute', () => {
  it('refuses without PRIVATE_KEY', async () => {
    const tw = fakeTronWeb()
    expect(await run(tw, [...CLI_ARGS, '--execute'])).toMatch(
      /PRIVATE_KEY is required with --execute/,
    )
    expect(TronWeb).not.toHaveBeenCalled()
  })

  it('refuses when energy is below the simulation + 10%', async () => {
    const tw = fakeTronWeb({ energy: SIM_ENERGY })
    expect(await run(tw, [...CLI_ARGS, '--execute'], key())).toMatch(
      /Deployer has 1000000 energy, needs ~110000\d/,
    )
    expectNothingSigned(tw)
  })

  it('deploys with enough energy and reads the result back', async () => {
    const tw = fakeTronWeb({ energy: 2 * SIM_ENERGY })
    expect(await run(tw, [...CLI_ARGS, '--execute'], key())).toBeUndefined()
    const sim = tw.transactionBuilder.triggerConstantContract.mock.calls.find(
      (c) => c[1] === 'deploy(bytes,bytes32)',
    )!
    // The broadcast carries the exact calldata that was simulated.
    expect(tw.transactionBuilder.triggerSmartContract).toHaveBeenCalledWith(
      toTronBase58(FACTORY),
      'deploy(bytes,bytes32)',
      {
        feeLimit: 5_000_000_000,
        callValue: 0,
        rawParameter: sim[2].rawParameter,
      },
      [],
      DEPLOYER,
    )
    expect(tw.trx.sendRawTransaction).toHaveBeenCalledTimes(1)
    expect(output()).toContain('all 3 checks passed')
  })

  it('--allow-trx-burn lets a short-energy deploy proceed', async () => {
    const tw = fakeTronWeb({ energy: 0 })
    expect(
      await run(tw, [...CLI_ARGS, '--execute', '--allow-trx-burn'], key()),
    ).toBeUndefined()
    expect(tw.trx.sendRawTransaction).toHaveBeenCalledTimes(1)
  })

  it('fails on a reverted deploy receipt', async () => {
    const tw = fakeTronWeb({ energy: 2 * SIM_ENERGY })
    tw.trx.getTransactionInfo.mockResolvedValue({
      id: 'aa',
      receipt: { result: 'REVERT' },
    })
    expect(await run(tw, [...CLI_ARGS, '--execute'], key())).toMatch(
      /Deploy reverted/,
    )
  })
})
