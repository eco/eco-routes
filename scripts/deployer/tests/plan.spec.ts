import type { Hex } from 'viem'
import { chainsFileProblems } from '../chains'
import { combinedHash, selectionOf } from '../plan'
import { describeError, redact } from '../redact'
import type { ChainsFile } from '../types'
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
        file.production['11'].contracts.HyperProver = {
          mailbox: '0x00000000000000000000000000000000000000aa',
        }
      }),
    ).toEqual([
      'chains.json production.11.contracts: unknown field HyperProver',
    ])
  })

  it('rejects a missing or an extra constructor value', () => {
    expect(
      problems((file) => {
        file.production['10'].contracts.HyperProver = {}
      }),
    ).toEqual([
      'chains.json production.10.contracts.HyperProver: missing mailbox',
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

  it('rejects an address of the release and a salt', () => {
    expect(
      problems((file) => {
        file.production['10'].contracts.HyperProver = {
          mailbox: built.addresses.production.Portal.address,
        }
      }),
    ).toEqual([
      'chains.json production.10.contracts.HyperProver.mailbox is an address of this release; the chain file holds only external inputs',
    ])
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
