import type { Address, Hex } from 'viem'
import {
  type ExplorerDeps,
  verifyContract,
  type VerificationRequest,
} from '../explorers'
import type { ExplorerSettings } from '../types'
import blockscoutFixtures from './fixtures/explorers/blockscout.json'
import etherscanFixtures from './fixtures/explorers/etherscan.json'
import sourcifyFixtures from './fixtures/explorers/sourcify.json'

// Not a real key: the tests prove it never leaves the request
const KEY = 'TESTKEYQ9W8E7R6T5Y4U3I2O1P0ASDFG'
const ADDRESS: Address = '0x5Bb6dC1a0b5A1E4FfC1C3C7B5c2a0B0D7d0e0E0F'
const CONSTRUCTOR_ARGS: Hex =
  '0x0000000000000000000000001111111111111111111111111111111111111111'
// The release's compiler settings: foundry.toml
const STANDARD_JSON_INPUT = {
  language: 'Solidity',
  sources: { 'contracts/Executor.sol': { content: 'contract Executor {}' } },
  settings: {
    optimizer: { enabled: true, runs: 1000000 },
    viaIR: true,
    evmVersion: 'paris',
    metadata: { bytecodeHash: 'none', appendCBOR: false },
  },
}

interface Reply {
  status: number
  body: unknown
}

interface Call {
  url: string
  init?: Parameters<typeof fetch>[1]
}

function request(explorer: ExplorerSettings): VerificationRequest {
  return {
    chainId: '8453',
    explorer,
    address: ADDRESS,
    contract: 'contracts/Executor.sol:Executor',
    standardJsonInput: STANDARD_JSON_INPUT,
    compilerVersion: 'v0.8.27+commit.40a35a09',
    constructorArgs: CONSTRUCTOR_ARGS,
  }
}

const SOURCIFY: ExplorerSettings = { type: 'sourcify', required: true }
const ETHERSCAN: ExplorerSettings = { type: 'etherscan', required: true }
const BLOCKSCOUT: ExplorerSettings = {
  type: 'blockscout',
  url: 'https://base.blockscout.com/',
  required: false,
}

/** Explorer responses served in order; every request is recorded */
function explorer(replies: Array<Reply | Error>, attempts?: number) {
  const calls: Call[] = []
  const waits: number[] = []
  const queue = [...replies]
  const fetch = ((url: string, init?: Call['init']) => {
    calls.push({ url: String(url), init })

    const reply = queue.shift()

    if (reply === undefined) {
      return Promise.reject(new Error(`unexpected request ${url}`))
    }

    // Not `instanceof Error`: jest's DOMException comes from another realm
    if (!('status' in reply)) {
      return Promise.reject(reply)
    }

    const text =
      typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)

    return Promise.resolve(new Response(text, { status: reply.status }))
  }) as typeof globalThis.fetch
  const deps: ExplorerDeps = {
    fetch,
    sleep: (ms) => {
      waits.push(ms)

      return Promise.resolve()
    },
    apiKey: () => KEY,
    attempts,
  }

  return { deps, calls, waits, unused: () => queue.length }
}

/** `GET /server/v2/contract/…` or `GET /v2/api getsourcecode` */
function endpoint(call: Call): string {
  const url = new URL(call.url)
  const action = url.searchParams.get('action')

  return [call.init?.method ?? 'GET', url.pathname, action]
    .filter(Boolean)
    .join(' ')
}

function timeout(): Error {
  return new DOMException(
    'The operation was aborted due to timeout',
    'TimeoutError',
  )
}

describe('verifyContract on Sourcify', () => {
  it('checks first and submits nothing when the contract is already verified', () => {
    const run = explorer([sourcifyFixtures.contractVerified])

    return verifyContract(request(SOURCIFY), run.deps).then((outcome) => {
      expect(outcome).toEqual({
        status: 'verified',
        detail: 'sourcify: runtime match',
      })
      expect(run.calls.map(endpoint)).toEqual([
        `GET /server/v2/contract/8453/${ADDRESS}`,
      ])
    })
  })

  it('submits the standard JSON input and polls the job until it is verified', () => {
    const run = explorer([
      sourcifyFixtures.contractNotVerified,
      sourcifyFixtures.verifyAccepted,
      sourcifyFixtures.jobPending,
      sourcifyFixtures.jobVerified,
    ])

    return verifyContract(request(SOURCIFY), run.deps).then((outcome) => {
      expect(outcome.status).toBe('verified')
      expect(run.calls.map(endpoint)).toEqual([
        `GET /server/v2/contract/8453/${ADDRESS}`,
        `POST /server/v2/verify/8453/${ADDRESS}`,
        'GET /server/v2/verify/72d12273-0723-448e-a9f6-f7957128efa5',
        'GET /server/v2/verify/72d12273-0723-448e-a9f6-f7957128efa5',
      ])
      expect(JSON.parse(String(run.calls[1].init?.body))).toEqual({
        stdJsonInput: STANDARD_JSON_INPUT,
        compilerVersion: 'v0.8.27+commit.40a35a09',
        contractIdentifier: 'contracts/Executor.sol:Executor',
      })
      expect(run.waits).toEqual([2_000])
    })
  })

  it('treats a 409 already_verified on submission as verified', () => {
    const run = explorer([
      sourcifyFixtures.contractNotVerified,
      sourcifyFixtures.verifyAlreadyVerified,
    ])

    return verifyContract(request(SOURCIFY), run.deps).then((outcome) =>
      expect(outcome.status).toBe('verified'),
    )
  })

  it('retries a 429 with backoff, then succeeds', () => {
    const run = explorer([
      sourcifyFixtures.tooManyRequests,
      sourcifyFixtures.tooManyRequests,
      sourcifyFixtures.contractVerified,
    ])

    return verifyContract(request(SOURCIFY), run.deps).then((outcome) => {
      expect(outcome.status).toBe('verified')
      expect(run.waits).toEqual([2_000, 4_000])
    })
  })

  it('resubmits after the job finds no contract yet, then succeeds', () => {
    const run = explorer([
      sourcifyFixtures.contractNotVerified,
      sourcifyFixtures.verifyAccepted,
      sourcifyFixtures.jobNotDeployed,
      sourcifyFixtures.contractNotVerified,
      sourcifyFixtures.verifyAccepted,
      sourcifyFixtures.jobVerified,
    ])

    return verifyContract(request(SOURCIFY), run.deps).then((outcome) => {
      expect(outcome.status).toBe('verified')
      expect(run.unused()).toBe(0)
    })
  })

  it('stops at a bytecode mismatch without retrying', () => {
    const run = explorer([
      sourcifyFixtures.contractNotVerified,
      sourcifyFixtures.verifyAccepted,
      sourcifyFixtures.jobNoMatch,
    ])

    return verifyContract(request(SOURCIFY), run.deps).then((outcome) => {
      expect(outcome).toEqual({
        status: 'failed',
        detail:
          "sourcify: no_match: The onchain and recompiled bytecodes don't match.",
      })
      expect(run.waits).toEqual([])
    })
  })
})

describe('verifyContract on Etherscan', () => {
  it('waits out indexing lag, then submits and verifies', () => {
    const run = explorer([
      etherscanFixtures.sourceNotVerified,
      etherscanFixtures.submitNotIndexed,
      etherscanFixtures.sourceNotVerified,
      etherscanFixtures.submitAccepted,
      etherscanFixtures.statusPending,
      etherscanFixtures.statusPass,
    ])

    return verifyContract(request(ETHERSCAN), run.deps).then((outcome) => {
      expect(outcome).toEqual({
        status: 'verified',
        detail: 'etherscan: Pass - Verified',
      })
      expect(run.calls.map(endpoint)).toEqual([
        'GET /v2/api getsourcecode',
        'POST /v2/api verifysourcecode',
        'GET /v2/api getsourcecode',
        'POST /v2/api verifysourcecode',
        'GET /v2/api checkverifystatus',
        'GET /v2/api checkverifystatus',
      ])

      const form = new URLSearchParams(String(run.calls[3].init?.body))

      expect(Object.fromEntries(form)).toEqual({
        apikey: KEY,
        contractaddress: ADDRESS,
        sourceCode: JSON.stringify(STANDARD_JSON_INPUT),
        codeformat: 'solidity-standard-json-input',
        contractname: 'contracts/Executor.sol:Executor',
        compilerversion: 'v0.8.27+commit.40a35a09',
        constructorArguments: CONSTRUCTOR_ARGS.slice(2),
      })
      expect(new URL(run.calls[3].url).searchParams.get('chainid')).toBe('8453')
    })
  })

  it('accepts getsourcecode with the released name, compiler and settings', () => {
    const run = explorer([etherscanFixtures.sourceVerified])

    return verifyContract(request(ETHERSCAN), run.deps).then((outcome) =>
      expect(outcome).toEqual({
        status: 'verified',
        detail: 'etherscan: verified as Executor (v0.8.27+commit.40a35a09)',
      }),
    )
  })

  const [published] = etherscanFixtures.sourceVerified.body.result
  const viaIROff = published.SourceCode.replace('"viaIR":true', '"viaIR":false')

  it.each([
    ['compiler', { CompilerVersion: 'v0.8.26+commit.8a97fa7a' }],
    ['optimizer', { OptimizationUsed: '0' }],
    ['runs', { Runs: '200' }],
    ['evmVersion', { EVMVersion: 'cancun' }],
    ['viaIR', { SourceCode: viaIROff }],
  ])(
    'fails when the address is verified with another %s',
    (setting, change) => {
      const reply = {
        status: 200,
        body: {
          ...etherscanFixtures.sourceVerified.body,
          result: [{ ...published, ...change }],
        },
      }
      const run = explorer([reply])

      return verifyContract(request(ETHERSCAN), run.deps).then((outcome) => {
        expect(outcome.status).toBe('failed')
        expect(outcome.detail).toMatch(
          new RegExp(`^etherscan: verified with other settings: ${setting} `),
        )
        expect(run.calls).toHaveLength(1)
      })
    },
  )

  it('spends the budget on submissions that keep answering "not verified"', () => {
    const run = explorer(
      [
        etherscanFixtures.sourceNotVerified,
        etherscanFixtures.submitNotVerified,
        etherscanFixtures.sourceNotVerified,
        etherscanFixtures.submitNotVerified,
        etherscanFixtures.sourceNotVerified,
        etherscanFixtures.submitNotVerified,
      ],
      3,
    )

    return verifyContract(request(ETHERSCAN), run.deps).then((outcome) => {
      expect(outcome).toEqual({
        status: 'pending',
        detail: 'etherscan: Contract source code not verified',
      })
      expect(run.unused()).toBe(0)
      expect(run.waits).toEqual([2_000, 4_000])
    })
  })

  it('stops at a bytecode mismatch without retrying', () => {
    const run = explorer([
      etherscanFixtures.sourceNotVerified,
      etherscanFixtures.submitAccepted,
      etherscanFixtures.statusMismatch,
    ])

    return verifyContract(request(ETHERSCAN), run.deps).then((outcome) => {
      expect(outcome.status).toBe('failed')
      expect(outcome.detail).toMatch(/does NOT match/)
      expect(run.waits).toEqual([])
    })
  })

  it('retries a rate limit reported in the body, then succeeds', () => {
    const run = explorer([
      etherscanFixtures.rateLimited,
      etherscanFixtures.sourceVerified,
    ])

    return verifyContract(request(ETHERSCAN), run.deps).then((outcome) => {
      expect(outcome.status).toBe('verified')
      expect(run.waits).toEqual([2_000])
    })
  })

  it('checks after a timed-out submission and submits once more', () => {
    const run = explorer([
      etherscanFixtures.sourceNotVerified,
      timeout(),
      etherscanFixtures.sourceNotVerified,
      etherscanFixtures.submitAccepted,
      etherscanFixtures.statusPass,
    ])

    return verifyContract(request(ETHERSCAN), run.deps).then((outcome) => {
      expect(outcome.status).toBe('verified')
      expect(run.calls.map(endpoint)).toEqual([
        'GET /v2/api getsourcecode',
        'POST /v2/api verifysourcecode',
        'GET /v2/api getsourcecode',
        'POST /v2/api verifysourcecode',
        'GET /v2/api checkverifystatus',
      ])
    })
  })

  it('reports pending, not a third submission, when the resubmission times out too', () => {
    const run = explorer([
      etherscanFixtures.sourceNotVerified,
      timeout(),
      etherscanFixtures.sourceNotVerified,
      timeout(),
    ])

    return verifyContract(request(ETHERSCAN), run.deps).then((outcome) => {
      expect(outcome.status).toBe('pending')
      expect(run.unused()).toBe(0)
      expect(run.calls).toHaveLength(4)
    })
  })

  it('fails without a request when no key is configured', () => {
    const run = explorer([])

    return verifyContract(request(ETHERSCAN), {
      ...run.deps,
      apiKey: () => undefined,
    }).then((outcome) => {
      expect(outcome).toEqual({
        status: 'failed',
        detail: 'etherscan: no API key',
      })
      expect(run.calls).toEqual([])
    })
  })
})

describe('verifyContract on Blockscout', () => {
  it('reports pending when the budget runs out before the job lands', () => {
    const run = explorer(
      [
        blockscoutFixtures.contractNotVerified,
        blockscoutFixtures.started,
        blockscoutFixtures.contractNotVerified,
        blockscoutFixtures.contractNotVerified,
        blockscoutFixtures.contractNotVerified,
      ],
      3,
    )

    return verifyContract(request(BLOCKSCOUT), run.deps).then((outcome) => {
      expect(outcome).toEqual({
        status: 'pending',
        detail: 'blockscout: verification not finished',
      })
      expect(run.calls.map(endpoint)).toEqual([
        `GET /api/v2/smart-contracts/${ADDRESS}`,
        `POST /api/v2/smart-contracts/${ADDRESS}/verification/via/standard-input`,
        `GET /api/v2/smart-contracts/${ADDRESS}`,
        `GET /api/v2/smart-contracts/${ADDRESS}`,
        `GET /api/v2/smart-contracts/${ADDRESS}`,
      ])
      expect(run.waits).toEqual([2_000, 4_000])
    })
  })

  it('submits the standard input as a JSON upload and verifies on is_verified', () => {
    const run = explorer([
      blockscoutFixtures.notIndexed,
      blockscoutFixtures.challengePage,
      blockscoutFixtures.contractNotVerified,
      blockscoutFixtures.started,
      blockscoutFixtures.contractVerified,
    ])

    return verifyContract(request(BLOCKSCOUT), run.deps).then((outcome) => {
      expect(outcome.status).toBe('verified')

      const form = run.calls[3].init?.body as FormData
      const upload = form.get('files[0]') as Blob

      expect(form.get('compiler_version')).toBe('v0.8.27+commit.40a35a09')
      expect(form.get('contract_name')).toBe('Executor')
      expect(form.get('constructor_args')).toBe(CONSTRUCTOR_ARGS.slice(2))
      expect(upload.type).toBe('application/json')

      return upload
        .text()
        .then((text) => expect(JSON.parse(text)).toEqual(STANDARD_JSON_INPUT))
    })
  })

  it('treats "Already verified" on submission as verified', () => {
    const run = explorer([
      blockscoutFixtures.contractNotVerified,
      blockscoutFixtures.alreadyVerified,
    ])

    return verifyContract(request(BLOCKSCOUT), run.deps).then((outcome) =>
      expect(outcome.status).toBe('verified'),
    )
  })
})

describe('API keys', () => {
  it('never reach a detail, even when the explorer or the transport echoes them', () => {
    const rejected = explorer([etherscanFixtures.invalidKey])
    // One attempt: the transport error is the detail returned
    const echoed = explorer(
      [
        new TypeError(
          `fetch failed for https://api.etherscan.io/v2/api?chainid=8453&apikey=${KEY} key=${KEY}`,
        ),
      ],
      1,
    )
    const blockscoutEcho = explorer([
      { status: 401, body: { message: `Wrong API key ${KEY}` } },
    ])

    return Promise.all([
      verifyContract(request(ETHERSCAN), rejected.deps),
      verifyContract(request(ETHERSCAN), echoed.deps),
      verifyContract(request(BLOCKSCOUT), blockscoutEcho.deps),
    ]).then(([invalid, transport, blockscout]) => {
      expect(invalid).toEqual({
        status: 'failed',
        detail: 'etherscan: Invalid API Key (#err2)',
      })
      expect(transport.status).toBe('pending')
      expect(blockscout.status).toBe('failed')

      for (const outcome of [invalid, transport, blockscout]) {
        expect(outcome.detail).not.toContain(KEY)
        expect(outcome.detail).not.toMatch(/https?:\/\//)
      }
    })
  })

  it('keeps the key out of the submission URL', () => {
    const run = explorer([
      etherscanFixtures.sourceNotVerified,
      etherscanFixtures.submitAccepted,
      etherscanFixtures.statusPass,
    ])

    return verifyContract(request(ETHERSCAN), run.deps).then(() =>
      expect(run.calls[1].url).not.toContain(KEY),
    )
  })
})
