import {
  keccak256,
  zeroAddress,
  type Abi,
  type AbiParameter,
  type Address,
  type Hex,
} from 'viem'
import type { ReleaseConfig, SaltsConfig } from '../config'
import {
  codeVersions,
  create2Address,
  create3Address,
  createxSalt,
  deriveRelease,
  guardedSalt,
  type AddressesFile,
  type ContractBuild,
} from '../derive'

const DEPLOYER = '0x1111111111111111111111111111111111111111'

const address = (name: string): AbiParameter => ({ name, type: 'address' })
const PROVERS: AbiParameter = { name: 'provers', type: 'bytes32[]' }
const DOMAIN_CONFIG = {
  name: 'domainConfig',
  type: 'tuple[]',
  components: [
    { name: 'domain', type: 'uint64' },
    { name: 'chainId', type: 'uint64' },
  ],
}

const constructorOf = (...inputs: AbiParameter[]): Abi => [
  { type: 'constructor', stateMutability: 'nonpayable', inputs },
]

// Stand-ins with the constructors of the real contracts. The code is any
// bytes: a contract "changes" when they do.
const SOURCES: Record<string, { abi: Abi; code: Hex }> = {
  'contracts/Portal.sol:Portal': {
    abi: constructorOf(address('nativeErc20')),
    code: '0x6001',
  },
  'contracts/chain/IntentChainer.sol:IntentChainer': {
    abi: [],
    code: '0x6002',
  },
  'contracts/prover/LocalProver.sol:LocalProver': {
    abi: constructorOf(address('portal')),
    code: '0x6003',
  },
  'contracts/prover/HyperProver.sol:HyperProver': {
    abi: constructorOf(
      address('mailbox'),
      address('portal'),
      PROVERS,
      DOMAIN_CONFIG,
    ),
    code: '0x6004',
  },
  'contracts/prover/LayerZeroProver.sol:LayerZeroProver': {
    abi: constructorOf(
      address('endpoint'),
      address('delegate'),
      address('portal'),
      PROVERS,
      { name: 'minGasLimit', type: 'uint256' },
      DOMAIN_CONFIG,
    ),
    code: '0x6005',
  },
  'contracts/prover/AggregatorProver.sol:AggregatorProver': {
    abi: constructorOf({ name: 'members', type: 'bytes32[]' }),
    code: '0x6006',
  },
}

const HYPER = 'contracts/prover/HyperProver.sol:HyperProver'
const PORTAL = 'contracts/Portal.sol:Portal'

const config = (): ReleaseConfig => ({
  schema: 1,
  production: {
    Portal: { contract: PORTAL, args: { nativeErc20: zeroAddress } },
    IntentChainer: {
      contract: 'contracts/chain/IntentChainer.sol:IntentChainer',
      args: {},
    },
    LocalProver: {
      contract: 'contracts/prover/LocalProver.sol:LocalProver',
      args: { portal: '@Portal' },
    },
    HyperProver: {
      contract: HYPER,
      args: {
        portal: '@Portal',
        provers: ['@self', '$solana_hyper_prover'],
        domainConfig: [{ domain: 1, chainId: 1 }],
      },
      deployArgs: ['mailbox'],
    },
    LayerZeroProver: {
      contract: 'contracts/prover/LayerZeroProver.sol:LayerZeroProver',
      args: {
        portal: '@Portal',
        provers: ['@self', '$solana_layerzero_prover'],
        minGasLimit: '200000',
        domainConfig: [{ domain: 30101, chainId: 1 }],
      },
      deployArgs: ['endpoint', 'delegate'],
    },
    AggregatorProver: {
      contract: 'contracts/prover/AggregatorProver.sol:AggregatorProver',
      args: { members: ['@HyperProver', '@LayerZeroProver'] },
    },
  },
})

const salts = (): SaltsConfig => ({
  schema: 1,
  production: {
    Portal: { salt: 0 },
    IntentChainer: { salt: 0, chains: {} },
    LocalProver: { salt: 0, chains: {} },
    HyperProver: { salt: 0 },
    LayerZeroProver: { salt: 0 },
    AggregatorProver: { salt: 0, chains: {} },
  },
})

interface Change {
  config?: ReleaseConfig
  salts?: SaltsConfig
  /** Contracts whose code differs from the first release, with the new code */
  code?: Record<string, Hex>
  deployer?: string
  prefix?: string
}

/** One release, built the way the release tool builds it */
function release(
  version: string,
  previous?: AddressesFile,
  change: Change = {},
): AddressesFile {
  const releaseConfig = change.config ?? config()
  const code = (contract: string): Hex =>
    change.code?.[contract] ?? SOURCES[contract].code
  const versions = codeVersions(
    releaseConfig,
    Object.fromEntries(
      Object.keys(SOURCES).map((contract) => [
        contract,
        keccak256(code(contract)),
      ]),
    ),
    version,
    previous,
  )
  const contracts: Record<string, ContractBuild> = Object.fromEntries(
    Object.entries(SOURCES).map(([contract, { abi }]) => [
      contract,
      {
        abi,
        placeholderCodeHash: keccak256(code(contract)),
        // The real code carries its version; here that is the last byte
        creationCode: `${code(contract)}${versions[contract] === '1.0.0' ? '00' : '01'}`,
        codeVersion: versions[contract],
      },
    ]),
  )
  return deriveRelease({
    config: releaseConfig,
    deployer: (change.deployer ?? DEPLOYER) as Address,
    salts: change.salts ?? salts(),
    version,
    contracts,
    previous,
    // One hex character keeps the search for an address short
    prefix: change.prefix ?? 'e',
  })
}

const moved = (before: AddressesFile, after: AddressesFile): string[] =>
  Object.keys(after.production).filter(
    (name) =>
      after.production[name].address !== before.production[name]?.address,
  )

const versionsOf = (file: AddressesFile): Record<string, string> =>
  Object.fromEntries(
    Object.entries(file.production).map(([name, record]) => [
      name,
      record.codeVersion,
    ]),
  )

describe('deriveRelease', () => {
  const first = release('1.0.0')

  it('gives every instance one address that starts with the prefix', () => {
    const pinned = release('1.0.0', undefined, { prefix: 'ec0' })

    expect(
      Object.fromEntries(
        Object.entries(pinned.production).map(([name, record]) => [
          name,
          `${record.kind} ${record.address}`,
        ]),
      ),
    ).toEqual({
      Portal: 'create2 0xec03cF259FdCdb646eb28e2Ac2c79b5C9b946c0f',
      IntentChainer: 'create2 0xec05A7F119Bf95636831Cd2Cc5FAb211Ed069FC7',
      LocalProver: 'create2 0xEC095E0eBD483469d399E7FFAca61CA19b2498A7',
      HyperProver: 'create3 0xeC02035136B02bB0F0f2ef15dB6f9aEe7085919D',
      LayerZeroProver: 'create3 0xeC020C2793Cbf798CfaE23B7400011d12FDD864C',
      AggregatorProver: 'create2 0xec0b3A13496433A7A191B9f051559a7F685a3cbF',
    })
    expect(pinned.exceptions).toEqual([])
  })

  it('keeps every address and version when nothing changed', () => {
    const second = release('1.1.0', first)

    expect(moved(first, second)).toEqual([])
    expect(new Set(Object.values(versionsOf(second)))).toEqual(
      new Set(['1.0.0']),
    )
    expect(second.exceptions).toEqual([])
    expect(second.previousVersion).toBe('1.0.0')
  })

  it('moves a changed contract and what refers to it, and versions only the changed one', () => {
    const second = release('1.1.0', first, { code: { [HYPER]: '0x7004' } })

    expect(moved(first, second)).toEqual(['HyperProver', 'AggregatorProver'])
    expect(versionsOf(second)).toEqual({
      ...versionsOf(first),
      HyperProver: '1.1.0',
    })
    expect(second.exceptions).toEqual([
      { instance: 'AggregatorProver', rule: 'E1', cause: 'HyperProver moved' },
    ])
  })

  it('moves everything bound to the Portal when the Portal changes', () => {
    const second = release('1.1.0', first, { code: { [PORTAL]: '0x7001' } })

    expect(moved(first, second)).toEqual([
      'Portal',
      'LocalProver',
      'HyperProver',
      'LayerZeroProver',
      'AggregatorProver',
    ])
    expect(versionsOf(second)).toEqual({
      ...versionsOf(first),
      Portal: '1.1.0',
    })
    expect(
      second.exceptions.map(({ instance, rule }) => [instance, rule]),
    ).toEqual([
      ['LocalProver', 'E1'],
      ['HyperProver', 'E1'],
      ['LayerZeroProver', 'E1'],
      ['AggregatorProver', 'E1'],
    ])
  })

  it('moves an instance whose release argument changed', () => {
    const changed = config()
    changed.production.AggregatorProver.args.members = [
      '@LayerZeroProver',
      '@HyperProver',
    ]
    const second = release('1.1.0', first, { config: changed })

    expect(moved(first, second)).toEqual(['AggregatorProver'])
    expect(second.exceptions).toEqual([
      {
        instance: 'AggregatorProver',
        rule: 'E2',
        cause: 'a release argument changed',
      },
    ])
  })

  it('moves an instance on every chain when its salt is raised', () => {
    const raised = salts()
    raised.production.HyperProver.salt = 1
    const second = release('1.1.0', first, { salts: raised })

    expect(moved(first, second)).toEqual(['HyperProver', 'AggregatorProver'])
    expect(second.exceptions).toEqual([
      { instance: 'HyperProver', rule: 'E3', cause: 'its salt was raised' },
      { instance: 'AggregatorProver', rule: 'E1', cause: 'HyperProver moved' },
    ])
    expect(versionsOf(second)).toEqual(versionsOf(first))
  })

  it('moves an instance on one chain when its salt for that chain is raised', () => {
    const raised = salts()
    raised.production.AggregatorProver.chains = { '8453': 1 }
    const second = release('1.1.0', first, { salts: raised })
    const aggregator = second.production.AggregatorProver

    expect(moved(first, second)).toEqual([])
    expect(Object.keys(aggregator.chains)).toEqual(['8453'])
    expect(aggregator.chains['8453'].address).not.toBe(aggregator.address)
    expect(second.exceptions).toEqual([
      {
        instance: 'AggregatorProver',
        chain: '8453',
        rule: 'E3',
        cause: 'its salt was raised',
      },
    ])
  })

  it('gives an instance another address on a chain with its own arguments', () => {
    const changed = config()
    changed.production.AggregatorProver.chains = {
      '480': { args: { members: ['@HyperProver'] } },
    }
    const second = release('1.1.0', first, { config: changed })
    const aggregator = second.production.AggregatorProver

    expect(moved(first, second)).toEqual([])
    expect(aggregator.chains['480'].address).not.toBe(aggregator.address)
    expect(aggregator.chains['480'].dependencies).toEqual({
      HyperProver: second.production.HyperProver.address,
    })
    expect(second.exceptions).toEqual([
      {
        instance: 'AggregatorProver',
        chain: '480',
        rule: 'E2',
        cause: 'a release argument changed',
      },
    ])
  })

  it('lists no chain whose salt and arguments are those of every other chain', () => {
    const listed = salts()
    listed.production.AggregatorProver.chains = { '8453': 0 }

    expect(
      release('1.0.0', undefined, { salts: listed }).production.AggregatorProver
        .chains,
    ).toEqual({})
  })

  it('moves every instance when the deployer changes', () => {
    const second = release('1.1.0', first, {
      deployer: '0x2222222222222222222222222222222222222222',
    })

    expect(moved(first, second)).toEqual(Object.keys(first.production))
    expect(new Set(second.exceptions.map(({ rule }) => rule))).toEqual(
      new Set(['derivation', 'E1']),
    )
    expect(second.deployer).toBe('0x2222222222222222222222222222222222222222')
  })

  it('refuses a missing or zero deployer', () => {
    for (const deployer of [zeroAddress, '', '0x1234']) {
      expect(() => release('1.0.0', undefined, { deployer })).toThrow(
        'The deployer must be the address that deploys every instance',
      )
    }
  })

  it('refuses a salt lower than in the previous release', () => {
    const raised = salts()
    raised.production.HyperProver.salt = 2
    const second = release('1.1.0', first, { salts: raised })

    expect(() => release('1.2.0', second)).toThrow(
      /HyperProver: its salt is lower than in v1\.1\.0/,
    )
  })

  it('refuses a per-chain salt that was removed', () => {
    const raised = salts()
    raised.production.LocalProver.chains = { '10': 1 }
    const second = release('1.1.0', first, { salts: raised })

    expect(() => release('1.2.0', second)).toThrow(
      /LocalProver on chain 10: its salt is lower than in v1\.1\.0/,
    )
  })

  it('refuses an unchanged contract that compiles to other bytes', () => {
    const second = release('1.1.0', first)
    second.production.Portal.creationCodeHash = keccak256('0x00')

    expect(() => release('1.2.0', second)).toThrow(
      /Portal: nothing about it changed, but it compiles to other bytes than in v1\.1\.0/,
    )
  })

  it('refuses a constructor parameter that nothing supplies', () => {
    const changed = config()
    delete changed.production.LayerZeroProver.args.minGasLimit

    expect(() => release('1.0.0', undefined, { config: changed })).toThrow(
      /LayerZeroProver: .*In neither args nor deployArgs: minGasLimit\. Not a constructor parameter: none/,
    )
  })

  it('refuses an argument the constructor does not take', () => {
    const changed = config()
    changed.production.Portal.args.owner = DEPLOYER

    expect(() => release('1.0.0', undefined, { config: changed })).toThrow(
      /Portal: .*In neither args nor deployArgs: none\. Not a constructor parameter: owner/,
    )
  })

  it('refuses an argument that does not fit its parameter', () => {
    const changed = config()
    changed.production.HyperProver.args.domainConfig = [{ domain: 1 }]

    expect(() => release('1.0.0', undefined, { config: changed })).toThrow(
      'HyperProver: domainConfig needs chainId',
    )
  })

  it('gives a contract the release version only when it is new or changed', () => {
    const hashes = {
      [PORTAL]: keccak256('0x6001'),
      [HYPER]: keccak256('0x7004'),
    }
    const two: ReleaseConfig = {
      ...config(),
      production: {
        Portal: config().production.Portal,
        HyperProver: config().production.HyperProver,
        Second: {
          ...config().production.Portal,
          contract: 'contracts/New.sol:New',
        },
      },
    }

    expect(codeVersions(two, hashes, '1.1.0', first)).toEqual({
      [PORTAL]: '1.0.0',
      [HYPER]: '1.1.0',
      'contracts/New.sol:New': '1.1.0',
    })
  })
})

describe('CreateX addresses', () => {
  // Each expected address is what CreateX itself returned for
  // eth_call(from: DEPLOYER) on Ethereum mainnet and on Base, with this salt and
  // init code 0x6001600c60003960016000f300
  const salt = createxSalt(DEPLOYER, keccak256('0x01'), 7)
  const guarded = guardedSalt(DEPLOYER, salt)

  it('builds a salt that binds the deployer and no chain', () => {
    expect(salt).toBe(
      '0x111111111111111111111111111111111111111100b76eef6d4d92d07b06a85f',
    )
  })

  it('matches deployCreate2', () => {
    expect(
      create2Address(guarded, keccak256('0x6001600c60003960016000f300')),
    ).toBe('0xC77ceC317228caBE27257b26395f8E1099F88265')
  })

  it('matches deployCreate3', () => {
    expect(create3Address(guarded)).toBe(
      '0x64b4ee8279Fc78779EA6E5bfF8a22Ef8eD0c48B3',
    )
  })
})
