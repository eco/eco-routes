import * as fs from 'fs'
import * as path from 'path'
import { pad, toHex, zeroAddress, type AbiParameter } from 'viem'
import { encodeArgs } from '../args'
import {
  isChainInvariant,
  type ArgValue,
  type ReleaseConfig,
  type SaltsConfig,
} from '../config'
import { topologyProblems, validateConfig } from '../rules'
import { resolveSvm } from '../svm'

const DEPLOYER = '0x1111111111111111111111111111111111111111'

const config = (): ReleaseConfig => ({
  schema: 1,
  production: {
    Portal: {
      contract: 'contracts/Portal.sol:Portal',
      args: { nativeErc20: zeroAddress },
    },
    LocalProver: {
      contract: 'contracts/prover/LocalProver.sol:LocalProver',
      args: { portal: '@Portal' },
    },
    HyperProver: {
      contract: 'contracts/prover/HyperProver.sol:HyperProver',
      args: {
        portal: '@Portal',
        provers: ['@self', '$solana_hyper_prover'],
        domainConfig: [{ domain: 1, chainId: 1 }],
      },
      deployArgs: ['mailbox'],
    },
    CCTPProver: {
      contract: 'contracts/prover/CCTPProver.sol:CCTPProver',
      args: {
        portal: '@Portal',
        provers: ['@self', '$solana_cctp_prover'],
        domainConfig: {
          $withoutOwnChain: [{ domain: 5, chainId: 1399811149 }],
        },
        maxPairsConfig: [{ domain: 5, maxPairs: 24 }],
      },
      deployArgs: ['transmitter'],
    },
    PolymerProver: {
      contract: 'contracts/prover/PolymerProver.sol:PolymerProver',
      args: {
        _portal: '@Portal',
        _maxLogDataSize: 2048,
        _solanaPolymerChainId: 2,
        _solanaChainId: 1399811149,
        _proverAddresses: ['@self', '$solana_polymer_prover'],
      },
      deployArgs: ['_crossL2ProverV2'],
    },
    AggregatorProver: {
      contract: 'contracts/prover/AggregatorProver.sol:AggregatorProver',
      args: { members: ['@HyperProver', '@CCTPProver', '@PolymerProver'] },
    },
  },
})

const salts = (): SaltsConfig => ({
  schema: 1,
  production: {
    Portal: { salt: 0 },
    LocalProver: { salt: 0, chains: {} },
    HyperProver: { salt: 0 },
    CCTPProver: { salt: 0 },
    PolymerProver: { salt: 0 },
    AggregatorProver: { salt: 0, chains: {} },
  },
})

/** The problems validateConfig reports after `change` is applied */
function problems(
  change: (config: ReleaseConfig, salts: SaltsConfig) => void,
): string {
  const changed = config()
  const changedSalts = salts()
  change(changed, changedSalts)
  try {
    validateConfig(changed, changedSalts)
  } catch (error) {
    return (error as Error).message
  }
  return ''
}

describe('validateConfig', () => {
  it('accepts a configuration that breaks no rule', () => {
    expect(problems(() => undefined)).toBe('')
  })

  it('refuses an instance without a salts entry, and an entry without an instance', () => {
    expect(problems((_, s) => delete s.production.HyperProver)).toContain(
      'HyperProver: no entry in release/salts.json',
    )
    expect(problems((_, s) => (s.production.Old = { salt: 0 }))).toContain(
      'Old: release/salts.json names an instance that release/instances.json does not have',
    )
  })

  it('refuses a per-chain salt on a contract that must have one address', () => {
    for (const name of ['Portal', 'HyperProver']) {
      expect(
        problems((_, s) => (s.production[name].chains = { '8453': 1 })),
      ).toContain(
        `${name}: this contract must have one address on every chain, so it takes no per-chain salt. Raise its own salt to move it on every chain`,
      )
    }
  })

  it('refuses per-chain arguments on a contract that must have one address', () => {
    expect(
      problems(
        (c) =>
          (c.production.HyperProver.chains = {
            '8453': { args: { domainConfig: [] } },
          }),
      ),
    ).toContain(
      'HyperProver: this contract must have one address on every chain, so it takes no per-chain arguments. Raise its salt in release/salts.json to move it on every chain',
    )
  })

  it('requires the chains block that shows a per-chain salt is possible', () => {
    expect(
      problems((_, s) => delete s.production.LocalProver.chains),
    ).toContain(
      'LocalProver: add "chains": {} in release/salts.json; this contract can have a salt per chain',
    )
  })

  it('refuses a reference to something that is not an instance', () => {
    expect(
      problems((c) => (c.production.LocalProver.args.portal = '@Gateway')),
    ).toContain('LocalProver: @Gateway is not an instance')
  })

  it('refuses instances that refer to each other', () => {
    expect(
      problems((c) => {
        c.production.HyperProver.args.provers = ['@self', '@CCTPProver']
        c.production.CCTPProver.args.provers = ['@self', '@HyperProver']
      }),
    ).toMatch(/HyperProver -> CCTPProver -> HyperProver refer to each other/)
  })

  it('refuses a whitelist with a repeated entry or more than 20', () => {
    expect(
      problems(
        (c) => (c.production.HyperProver.args.provers = ['@self', '@self']),
      ),
    ).toContain('HyperProver: provers lists an entry twice')
    expect(
      problems(
        (c) =>
          (c.production.PolymerProver.args._proverAddresses = Array.from(
            { length: 21 },
            (_, i) => pad(`0x${(i + 1).toString(16)}`),
          )),
      ),
    ).toContain('PolymerProver: _proverAddresses has more than 20 entries')
  })

  it('refuses an aggregator member whose proofs attest no destination', () => {
    expect(
      problems(
        (c) => (c.production.AggregatorProver.args.members = ['@Portal']),
      ),
    ).toContain(
      'AggregatorProver: member @Portal is a Portal, whose proofs carry no bridge-attested destination',
    )
    expect(
      problems(
        (c) => (c.production.AggregatorProver.args.members = ['@LocalProver']),
      ),
    ).toContain('AggregatorProver: @LocalProver can have another address')
  })

  it('refuses an aggregator member that is not an instance of the release', () => {
    expect(
      problems(
        (c) => (c.production.AggregatorProver.args.members = [DEPLOYER]),
      ),
    ).toContain(
      `AggregatorProver: member "${DEPLOYER}" must be an instance of this release, written @Name`,
    )
  })

  it('refuses more than 8 aggregator members, and none', () => {
    expect(
      problems((c) => (c.production.AggregatorProver.args.members = [])),
    ).toContain('AggregatorProver: members must have 1 to 8 entries')
  })

  it('refuses a Hyperlane member without its lanes written out', () => {
    expect(
      problems((c) => (c.production.HyperProver.args.domainConfig = [])),
    ).toContain(
      'AggregatorProver: member @HyperProver needs a non-empty domainConfig',
    )
  })

  it('applies the member rules to the members of one chain', () => {
    expect(
      problems(
        (c) =>
          (c.production.AggregatorProver.chains = {
            '480': { args: { members: ['@Portal'] } },
          }),
      ),
    ).toContain('AggregatorProver on chain 480: member @Portal is a Portal')
  })

  it('refuses a CCTPProver without a cap on the Solana lane', () => {
    expect(
      problems(
        (c) =>
          (c.production.CCTPProver.args.maxPairsConfig = [
            { domain: 6, maxPairs: 24 },
          ]),
      ),
    ).toContain('CCTPProver: maxPairsConfig must cap domain 5 (Solana)')
  })

  it('refuses a PolymerProver without both Solana chain ids', () => {
    expect(
      problems((c) => (c.production.PolymerProver.args._solanaChainId = 0)),
    ).toContain('PolymerProver: _solanaChainId must be set and not 0')
    expect(
      problems(
        (c) => delete c.production.PolymerProver.args._solanaPolymerChainId,
      ),
    ).toContain('PolymerProver: _solanaPolymerChainId must be set and not 0')
  })

  it('refuses a domain table the constructor would revert on', () => {
    const table = (entries: ArgValue): string =>
      problems((c) => (c.production.HyperProver.args.domainConfig = entries))
    const lane = { domain: 1, chainId: 1 }

    expect(table([lane, { domain: 1, chainId: 10 }])).toContain(
      'HyperProver: domainConfig lists a domain twice',
    )
    expect(table([lane, { domain: 10, chainId: 1 }])).toContain(
      'HyperProver: domainConfig lists a chainId twice',
    )
    expect(table([{ domain: 0, chainId: 1 }])).toContain(
      'HyperProver: domainConfig has domain 0',
    )
    expect(table([{ domain: 1, chainId: 0 }])).toContain(
      'HyperProver: domainConfig has chainId 0',
    )
    expect(table([{ domain: 1 }])).toContain(
      'HyperProver: every domainConfig entry needs a whole-number domain and chainId',
    )
  })

  it('holds a CCTP domain table to what CCTPProver accepts', () => {
    const table = (entries: ArgValue): string =>
      problems((c) => (c.production.CCTPProver.args.domainConfig = entries))
    const solana = { domain: 5, chainId: 1399811149 }

    // Circle's domain of Ethereum is 0
    expect(
      table({ $withoutOwnChain: [{ domain: 0, chainId: 1 }, solana] }),
    ).toBe('')
    // A plain list would include the chain deployed to, which reverts
    expect(table([solana])).toContain(
      'CCTPProver: domainConfig must be written { "$withoutOwnChain": [...] }',
    )
    expect(
      table({ $withoutOwnChain: [{ domain: '4294967296', chainId: 1 }] }),
    ).toContain('CCTPProver: a CCTP domain has at most 32 bits')
  })

  it('refuses a CCTP pair cap of 0 and a domain capped twice', () => {
    const caps = (entries: ArgValue): string =>
      problems((c) => (c.production.CCTPProver.args.maxPairsConfig = entries))

    expect(caps([{ domain: 5, maxPairs: 0 }])).toContain(
      'CCTPProver: every maxPairs must be 1 or more',
    )
    expect(
      caps([
        { domain: 5, maxPairs: 6 },
        { domain: 5, maxPairs: 7 },
      ]),
    ).toContain('CCTPProver: maxPairsConfig caps a domain twice')
  })

  it('refuses a Polymer log size the constructor would revert on', () => {
    const size = (value: ArgValue): string =>
      problems((c) => (c.production.PolymerProver.args._maxLogDataSize = value))

    expect(size(32768)).toBe('')
    for (const value of [0, 32769]) {
      expect(size(value)).toContain(
        'PolymerProver: _maxLogDataSize must be 1 to 32768',
      )
    }
  })

  it('refuses a list without own chain that is written wrongly, and null', () => {
    const table = (entries: unknown): string =>
      problems(
        (c) =>
          (c.production.HyperProver.args.domainConfig = entries as ArgValue),
      )
    const wrong =
      'HyperProver: $withoutOwnChain must be the only key and hold a list of entries that each have a chainId'

    expect(table({ $withoutOwnChain: 'x' })).toContain(wrong)
    expect(table({ $withoutOwnChain: [{ domain: 1 }] })).toContain(wrong)
    expect(
      table({ $withoutOwnChain: [{ domain: 1, chainId: 1 }], also: [] }),
    ).toContain(wrong)
    expect(table(null)).toContain('HyperProver: null is not a value')
  })
})

describe('encodeArgs', () => {
  const PROVERS: AbiParameter[] = [{ name: 'provers', type: 'bytes32[]' }]
  const SELF_ADDRESS = '0x2222222222222222222222222222222222222222'
  const PROGRAM =
    '0x0101010101010101010101010101010101010101010101010101010101010101'
  const args = { provers: ['@self', '$solana_hyper_prover'] }
  const words = (encoded: string): string[] =>
    (encoded.slice(2).match(/.{64}/g) ?? []).slice(2).map((word) => `0x${word}`)

  it('writes an instance address into a bytes32 and a deployment input as given', () => {
    const encoded = encodeArgs(PROVERS, args, {
      addresses: {},
      self: SELF_ADDRESS,
      inputs: { solana_hyper_prover: PROGRAM },
    })

    expect(words(encoded)).toEqual([pad(SELF_ADDRESS), PROGRAM])
  })

  it('refuses to encode for a deployment that lacks an input', () => {
    expect(() =>
      encodeArgs(PROVERS, args, {
        addresses: {},
        self: SELF_ADDRESS,
        inputs: {},
      }),
    ).toThrow('$solana_hyper_prover was not given')
  })

  describe('a list without the chain deployed to', () => {
    const DOMAIN_CONFIG: AbiParameter[] = [
      {
        name: 'domainConfig',
        type: 'tuple[]',
        components: [
          { name: 'domain', type: 'uint64' },
          { name: 'chainId', type: 'uint64' },
        ],
      } as AbiParameter,
    ]
    const table = {
      domainConfig: {
        $withoutOwnChain: [
          { domain: 0, chainId: 1 },
          { domain: 6, chainId: 8453 },
          { domain: 5, chainId: '1399811149' },
        ],
      },
    }
    const encode = (chainId?: number): string =>
      encodeArgs(DOMAIN_CONFIG, table, { addresses: {}, chainId })

    it('drops the entry of that chain and keeps the order of the others', () => {
      expect(encode(8453)).toBe(
        encodeArgs(
          DOMAIN_CONFIG,
          {
            domainConfig: [
              { domain: 0, chainId: 1 },
              { domain: 5, chainId: 1399811149 },
            ],
          },
          { addresses: {} },
        ),
      )
    })

    it('is the whole list on a chain it does not name, and at release time', () => {
      expect(encode(10)).toBe(encode())
      expect(encode()).not.toBe(encode(1))
    })

    it('makes the constructor input differ by chain', () => {
      const instance = { contract: 'contracts/X.sol:X', args: table }

      expect(isChainInvariant(instance, instance.args)).toBe(false)
      expect(
        isChainInvariant(instance, {
          domainConfig: [{ domain: 0, chainId: 1 }],
        }),
      ).toBe(true)
    })

    it('counts as a domain table for the member rules', () => {
      expect(
        problems(
          (c) =>
            (c.production.HyperProver.args.domainConfig = {
              $withoutOwnChain: [{ domain: 1, chainId: 1 }],
            }),
        ),
      ).toBe('')
    })
  })

  it('refuses an instance address where the parameter is not an address', () => {
    expect(() =>
      encodeArgs(
        [{ name: 'minGasLimit', type: 'uint256' }],
        { minGasLimit: '@self' },
        { addresses: {}, self: SELF_ADDRESS },
      ),
    ).toThrow('@self cannot fill a uint256')
  })

  it('refuses a number that JSON has already rounded', () => {
    const SELECTOR: AbiParameter[] = [{ name: 'domain', type: 'uint64' }]
    const encode = (domain: ArgValue): string =>
      encodeArgs(SELECTOR, { domain }, { addresses: {} })
    const wrong =
      'domain must be a whole number, written as a string when it is above 2^53'

    // Base's CCIP selector: as a JSON number it reads as ...198912
    expect(() => encode(Number('15971525489660198786'))).toThrow(wrong)
    expect(() => encode('')).toThrow(wrong)
    expect(encode('15971525489660198786')).toBe(
      pad(toHex(15971525489660198786n)),
    )
  })
})

describe('the release configuration of this repository', () => {
  const read = (file: string) =>
    JSON.parse(
      fs.readFileSync(path.join(__dirname, '../../../release', file), 'utf8'),
    )

  it('breaks no rule after resolving the release template offline', () => {
    const programIds = Buffer.from(
      JSON.stringify({
        hyper_prover: {
          address: 'Eco8nUaVtNw3pXDVn8dtyjE5fhe47D4RQ6pykQ3Q5n6o',
        },
        layerzero_prover: {
          address: 'EcoqBdx7pogm3XSw7MesckyvEHEhDBYtMDXSmyfH5drh',
        },
        polymer_prover: {
          address: 'EcoRW3SykP1PEH21hchgmmi7bKpWfvbjUWbtL3C7insw',
        },
        cctp_prover: {
          address: 'Eco15kAffgJXRztRGzc8SLrLasEAkfrsc4jc31VgANSk',
        },
      }),
    )
    const { config } = resolveSvm(read('instances.json'), () => programIds)
    validateConfig(config, read('salts.json'))
  })

  describe('topologyProblems', () => {
    const instances = (): ReleaseConfig => read('instances.json')
    const topology = () => read('topology.json')

    it('finds the release topology, member lists and domain tables in agreement', () => {
      expect(topologyProblems(instances(), topology())).toEqual([])
    })

    it('fails when a chain hosts a bridge prover its aggregator leaves out', () => {
      const config = instances()
      config.production.AggregatorProver.chains!['146'].args.members = [
        '@LayerZeroProver',
      ]

      expect(topologyProblems(config, topology())).toEqual([
        "AggregatorProver on chain 146: members [LayerZeroProver] are not the chain's bridge provers [CCTPProver, LayerZeroProver]",
      ])
    })

    it('fails when a domain table keeps a lane the topology no longer hosts', () => {
      const hosts = topology()
      hosts['57073'].instances = hosts['57073'].instances.filter(
        (name: string) => name !== 'CCTPProver',
      )
      const config = instances()
      config.production.AggregatorProver.chains!['57073'].args.members = [
        '@LayerZeroProver',
      ]

      expect(topologyProblems(config, hosts)).toEqual([
        expect.stringMatching(
          /^CCTPProver: domain table \[.*57073.*\] does not list exactly its lanes \[(?!.*57073)/,
        ),
      ])
    })

    it('fails when a Tron table does not mirror its EVM peer', () => {
      const config = instances()
      const table = config.production.HyperProverTron.args
        .domainConfig as ArgValue[]
      config.production.HyperProverTron.args.domainConfig = table.slice(1)

      expect(topologyProblems(config, topology())).toEqual([
        expect.stringMatching(
          /^HyperProverTron: domain table \[.*\] does not mirror HyperProver's without Tron/,
        ),
      ])
    })
  })
})
