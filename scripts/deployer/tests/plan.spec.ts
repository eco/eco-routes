import type { Hex } from 'viem'
import { chainsFileProblems } from '../chains'
import { combinedHash, precompileProblems, selectionOf } from '../plan'
import { describeError, redact } from '../redact'
import { targetOf } from '../targets'
import type { ChainsFile, Plan } from '../types'
import { isVerified, verifyPlan } from '../verify'
import {
  chainsFile,
  checkout,
  release,
  removeScratch,
  type LocalChain,
} from './harness'

// The release compiles the fixture project twice
jest.setTimeout(180_000)

afterAll(removeScratch)

const chain = (chainId: string): LocalChain => ({
  chainId,
  url: 'http://127.0.0.1:1',
  genesisHash: `0x${'11'.repeat(32)}`,
})

describe('the chain file and the selection', () => {
  const built = release(checkout(), '1.0.0')
  const valid = (): ChainsFile => chainsFile(built, [chain('10'), chain('11')])
  const problems = (
    change: (file: ChainsFile) => void,
    selected = ['10', '11'],
  ): string[] => {
    const file = valid()
    change(file)

    return chainsFileProblems(file, built, 'production', selected)
  }

  it('accepts exactly the release members and their deployment inputs', () => {
    expect(problems(() => undefined)).toEqual([])
  })

  it('rejects a member the release does not put on the chain', () => {
    expect(
      problems((file) => {
        file.production['11'].contracts.HyperProver = {}
      }),
    ).toEqual([
      'chains.json production.11.contracts: unknown field HyperProver',
    ])
  })

  it('rejects operational overrides of release pins and unknown inputs', () => {
    expect(
      problems((file) => {
        file.production['10'].contracts.HyperProver = {
          mailbox: '0x00000000000000000000000000000000000000aa',
        }
      }),
    ).toEqual([
      'chains.json production.10.contracts.HyperProver: unknown field mailbox',
    ])
    expect(
      problems((file) => {
        file.production['10'].contracts.Portal = {
          nativeErc20: '0x00000000000000000000000000000000000000aa',
        }
      }),
    ).toEqual([
      'chains.json production.10.contracts.Portal: unknown field nativeErc20',
    ])
  })

  it('uses the release mailbox even when direct target input tries to override it', () => {
    const settings = valid().production['10']
    settings.contracts.HyperProver.mailbox =
      '0x00000000000000000000000000000000000000bb'

    expect(
      targetOf(built, settings, 'HyperProver', '10').constructor.mailbox,
    ).toBe(built.protocolPins.chains['10'].hyperlane?.mailbox)
  })

  it('keeps requiring operational inputs and rejects release-owned addresses', () => {
    const operational = {
      ...built,
      config: {
        ...built.config,
        production: {
          ...built.config.production,
          Portal: {
            ...built.config.production.Portal,
            deployArgs: ['nativeErc20'],
          },
        },
      },
    }
    const file = valid()
    expect(chainsFileProblems(file, operational, 'production', ['10'])).toEqual(
      [
        'chains.json production.10.contracts.Portal: missing nativeErc20',
        'chains.json production.11.contracts.Portal: missing nativeErc20',
      ],
    )
    file.production['10'].contracts.Portal.nativeErc20 =
      built.addresses.production.HyperProver.address
    file.production['11'].contracts.Portal.nativeErc20 =
      '0x00000000000000000000000000000000000000aa'
    expect(chainsFileProblems(file, operational, 'production', ['10'])).toEqual(
      [
        'chains.json production.10.contracts.Portal.nativeErc20 is an address of this release; the chain file holds only external inputs',
      ],
    )
  })

  it('rejects an operational salt', () => {
    expect(
      problems((file) => {
        Object.assign(file.production['10'], { salt: 1 })
      }),
    ).toEqual(['chains.json production.10: unknown field salt'])
  })

  it('cannot select a chain or an instance outside the release', () => {
    expect(problems(() => undefined, ['10', '42'])).toEqual([
      'chain 42 is not in release v1.0.0',
      'chains.json production has no chain 42',
    ])
    expect(() => selectionOf(built, '11', 'HyperProver')).toThrow(
      'no selected chain hosts HyperProver',
    )
    expect(() => selectionOf(built, '10', 'Gateway')).toThrow(
      'Gateway is not an instance of release v1.0.0',
    )
    expect(selectionOf(built, 'all', 'all')).toEqual({
      '1': ['Portal', 'HyperProver', 'AggregatorProver'],
      '10': ['Portal', 'HyperProver', 'AggregatorProver'],
      '11': ['Portal'],
    })
  })

  it('never reports a chain verified whose plan failed, even with nothing to check', () => {
    const settings = valid().production
    const failed: Plan = {
      schema: 1,
      version: '1.0.0',
      environment: 'production',
      manifestSha256: '',
      deployCommit: '',
      chainsFile: { sha256: '', ref: '' },
      deployer: built.manifest.deployer,
      selection: { chains: ['11'], contracts: ['Portal'] },
      chains: {
        '11': {
          chainId: '11',
          name: 'Fixture chain',
          genesisHash: settings['11'].genesisHash,
          block: '0',
          factory: built.manifest.factories.createx,
          instances: [],
          problems: ['planning failed: the RPC is down'],
          required: '0',
          balance: '0',
          hash: `0x${'00'.repeat(32)}`,
        },
      },
      combinedHash: `0x${'00'.repeat(32)}`,
      approvable: false,
    }

    return verifyPlan(failed, built, settings).then((records) =>
      expect(isVerified(records, settings)).toBe(false),
    )
  })
})

describe('combinedHash', () => {
  const a: Hex = `0x${'aa'.repeat(32)}`
  const b: Hex = `0x${'bb'.repeat(32)}`

  it('is the SHA-256 of the canonical chain map, and changes with any chain hash', () => {
    // sha256('{"10":"0xaa…","11":"0xbb…"}')
    expect(combinedHash({ '11': { hash: b }, '10': { hash: a } })).toBe(
      combinedHash({ '10': { hash: a }, '11': { hash: b } }),
    )
    expect(combinedHash({ '10': { hash: a }, '11': { hash: b } })).toBe(
      '0x81a4948af63f46f2fef0af4bafaec363980c63e2b932bae7ea57c610480c3260',
    )
    expect(combinedHash({ '10': { hash: a }, '11': { hash: a } })).not.toBe(
      combinedHash({ '10': { hash: a }, '11': { hash: b } }),
    )
  })
})

describe('redact', () => {
  it('removes every URL and the value of every secret', () => {
    const env = {
      ALCHEMY_API_KEY: 'k3y-1234567890',
      ETHERSCAN_API_KEY: 'ESKEY-abcdefgh',
    }

    expect(
      redact(
        'fetch https://base-mainnet.g.alchemy.com/v2/k3y-1234567890 failed; key k3y-1234567890 ESKEY-abcdefgh',
        env,
      ),
    ).toBe('fetch <redacted-url> failed; key <redacted> <redacted>')
  })

  it('keeps a provider error to its first line, without the request URL', () => {
    const error = Object.assign(
      new Error('HTTP request failed.\n\nURL: https://rpc.example/v2/secret'),
      {
        shortMessage: 'HTTP request failed. URL: https://rpc.example/v2/secret',
      },
    )

    expect(describeError(error)).toBe(
      'HTTP request failed. URL: <redacted-url>',
    )
  })
})

describe('precompileProblems', () => {
  const answering =
    (answers: Record<string, Hex>) =>
    ({ to }: { to?: string | null }) =>
      Promise.resolve({ data: answers[to ?? ''] })
  const correct = {
    '0x0000000000000000000000000000000000000002':
      '0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    '0x0000000000000000000000000000000000000005': '0x04',
  } as const
  const intentChainer = ['contracts/chain/IntentChainer.sol:IntentChainer']

  it("requires SHA-256 and MODEXP's known answers where IntentChainer is deployed", () => {
    return Promise.all([
      precompileProblems(
        { call: answering(correct) } as never,
        1n,
        intentChainer,
      ),
      precompileProblems(
        {
          call: answering({
            ...correct,
            '0x0000000000000000000000000000000000000005': '0x',
          }),
        } as never,
        1n,
        intentChainer,
      ),
      precompileProblems({ call: answering({}) } as never, 1n, [
        'contracts/Portal.sol:Portal',
      ]),
    ]).then(([fine, noModexp, noneNeeded]) => {
      expect(fine).toEqual([])
      expect(noModexp).toEqual(['the modexp precompile gives 0x'])
      expect(noneNeeded).toEqual([])
    })
  })
})
