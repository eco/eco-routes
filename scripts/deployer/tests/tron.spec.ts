/**
 * planTron / applyTron against recorded Tron mainnet responses (block 0,
 * chain parameters, Create2Factory_Tron's code) and a node double for what
 * mainnet cannot show: the release's instances, deployed or not.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { utils } from 'tronweb'
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  slice,
  stringToHex,
  toFunctionSelector,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { applyPlan } from '../apply'
import { applyTron, planTron, type TronContext } from '../tron'
import type {
  Artifact,
  ChainRecord,
  ChainSettings,
  LoadedRelease,
} from '../types'
import mainnet from './fixtures/tron/mainnet.json'
import { tronRelease } from './fixtures/tron/release'

// anvil's first well-known test key; never a real account
const KEY: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const DEPLOYER = privateKeyToAccount(KEY).address
const CHAIN_ID = '728126428'
const FACTORY = {
  address: '0xadbad184d33775a855eb40008752a23d5da34db0' as Address,
  runtimeCodeHash:
    '0x723c1bf028a0759ebbb4ac80e0b8a20d337f959e0a93e6814b1a547945a37941' as Hex,
}
const ZERO_WORD = '00'.repeat(32)
const PROXY: Hex = '0x3d602d80600a3d3981f3'
const VAULT = getAddress('0x1000000000000000000000000000000000000001')
const EXECUTOR = getAddress('0x2000000000000000000000000000000000000002')
const INTENT_HASH = keccak256(stringToHex('sample intent'))

const PORTAL = 'contracts/PortalTron.sol:PortalTron'
const EVM_PORTAL = 'contracts/Portal.sol:Portal'
const LOCAL = 'contracts/prover/LocalProverTron.sol:LocalProverTron'
const AGGREGATOR = 'contracts/prover/AggregatorProver.sol:AggregatorProver'

const word = (address: Address): string =>
  pad(address.toLowerCase() as Hex).slice(2)
const vaultBody = (creator: string): string =>
  `${'aa'.repeat(8)}${creator}${'bb'.repeat(4)}`
const executorBody = (creator: string): string =>
  `${'cc'.repeat(8)}${creator}${'dd'.repeat(4)}`
/** The EVM Portal's Vault: other bytes than VaultTron's */
const evmVaultBody = (creator: string): string =>
  `${'a1'.repeat(8)}${creator}${'b1'.repeat(4)}`

const PORTAL_ABI = parseAbi([
  'constructor(address nativeErc20)',
  'function executor() view returns (address)',
  'struct TokenAmount { address token; uint256 amount; }',
  'struct Reward { uint64 deadline; address creator; address prover; uint256 nativeAmount; TokenAmount[] tokens; }',
  'function getIntentHash(uint64 destination, bytes route, Reward reward) pure returns (bytes32, bytes32, bytes32)',
  'function intentVaultAddress(uint64 destination, bytes route, Reward reward) view returns (address)',
])

/**
 * Stand-ins with the shape that matters: PortalTron's creation code carries
 * the vault's and executor's runtimes with their creator word zeroed; its
 * runtime holds the vault (twice), the executor and the native token as
 * immutables. The EVM Portal's creation code carries the same executor and
 * another vault. LocalProverTron's one immutable is its portal.
 */
const ARTIFACTS: Record<string, Artifact> = {
  [PORTAL]: {
    abi: PORTAL_ABI,
    bytecode: {
      object: `0x6080${vaultBody(ZERO_WORD)}${executorBody(ZERO_WORD)}00`,
    },
    deployedBytecode: {
      object: `0x${'ee'.repeat(4)}${ZERO_WORD}ef${ZERO_WORD}${ZERO_WORD}ffff${ZERO_WORD}`,
      immutableReferences: {
        1: [
          { start: 4, length: 32 },
          { start: 103, length: 32 },
        ],
        2: [{ start: 37, length: 32 }],
        3: [{ start: 69, length: 32 }],
      },
    },
  },
  [EVM_PORTAL]: {
    abi: PORTAL_ABI,
    bytecode: {
      object: `0x6080${evmVaultBody(ZERO_WORD)}${executorBody(ZERO_WORD)}01`,
    },
    deployedBytecode: { object: '0x' },
  },
  [LOCAL]: {
    abi: parseAbi([
      'constructor(address portal)',
      'function PORTAL() view returns (address)',
    ]),
    bytecode: { object: '0x6081' },
    deployedBytecode: {
      object: `0x111111${ZERO_WORD}22`,
      immutableReferences: { 7: [{ start: 3, length: 32 }] },
    },
  },
  [AGGREGATOR]: {
    abi: parseAbi([
      'constructor(bytes32[] members)',
      'function getWhitelist() view returns (bytes32[])',
    ]),
    bytecode: { object: '0x6082' },
    deployedBytecode: { object: '0x3333333333' },
  },
}

const SETTINGS: ChainSettings = {
  name: 'Tron',
  genesisHash: `0x${mainnet.getblockbynum.blockID}`,
  rpc: { provider: 'public', url: 'https://tron.invalid' },
  confirmations: 2,
  receiptTimeoutSeconds: 30,
  tron: { feeLimitSun: 5_000_000_000 },
  explorers: [],
  contracts: {},
}

function release(): LoadedRelease {
  return tronRelease({
    dir: fs.mkdtempSync(path.join(os.tmpdir(), 'tron-release-')),
    chainId: CHAIN_ID,
    factory: FACTORY,
    deployer: DEPLOYER,
    instances: {
      PortalTron: {
        contract: PORTAL,
        tvm: true,
        args: { nativeErc20: '0x0000000000000000000000000000000000000000' },
      },
      LocalProverTron: {
        contract: LOCAL,
        tvm: true,
        args: { portal: '@PortalTron' },
      },
      AggregatorProverTron: {
        contract: AGGREGATOR,
        tvm: true,
        args: { members: ['@LocalProverTron'] },
      },
    },
    artifacts: ARTIFACTS,
    proxyCreationCode: PROXY,
  })
}

const addressOf = (loaded: LoadedRelease, name: string): Address =>
  loaded.addresses.production[name].address

/** Each instance's runtime once deployed as the release says */
function deployedCode(loaded: LoadedRelease): Record<string, Hex> {
  const portal = addressOf(loaded, 'PortalTron')

  return {
    [portal.toLowerCase()]: `0x${'ee'.repeat(4)}${word(VAULT)}ef${word(EXECUTOR)}${ZERO_WORD}ffff${word(VAULT)}`,
    [VAULT.toLowerCase()]: `0x${vaultBody(word(portal))}`,
    [EXECUTOR.toLowerCase()]: `0x${executorBody(word(portal))}`,
    [addressOf(loaded, 'LocalProverTron').toLowerCase()]:
      `0x111111${word(portal)}22`,
    [addressOf(loaded, 'AggregatorProverTron').toLowerCase()]: '0x3333333333',
  }
}

const FACTORY_ABI = parseAbi([
  'function deploy(bytes bytecode, bytes32 salt) returns (address)',
])

interface Answer {
  ok: boolean
  output: Hex
}

/** A Tron node: recorded mainnet answers for the chain, the instance state from `chain` */
function tronNode(loaded: LoadedRelease) {
  const portal = addressOf(loaded, 'PortalTron')
  const chain = {
    genesis: mainnet.getblockbynum as { blockID: string },
    parameters: structuredClone(mainnet.getchainparameters),
    factoryCode: (
      mainnet.getcontractinfo as Record<string, { runtimecode: string }>
    )[`41${FACTORY.address.slice(2)}`].runtimecode,
    code: {} as Record<string, Hex>,
    balance: 1_000_000_000_000,
    /** What deploying an address puts on chain */
    deploys: deployedCode(loaded),
    /** Overrides for reads, by `<address>:<selector>` */
    reads: {} as Record<string, Answer>,
    broadcasts: [] as string[],
    /** Per broadcast: 'transport' fails the request; otherwise the node's answer */
    broadcastAnswers: [] as ('transport' | Record<string, unknown>)[],
    includes: true,
    /** Changes what the node builds for triggersmartcontract, before its ID is computed */
    editTransaction: (() => undefined) as (raw: {
      contract: {
        parameter: { value: Record<string, unknown> }
        Permission_id?: number
      }[]
      expiration: number
      data?: string
    }) => void,
    infos: {} as Record<string, unknown>,
    events: [] as string[],
  }

  function readOf(to: Address, data: Hex): Answer {
    const override = chain.reads[`${to.toLowerCase()}:${slice(data, 0, 4)}`]
    const isPortal = to.toLowerCase() === portal.toLowerCase()

    if (override) return override

    if (to.toLowerCase() === FACTORY.address) {
      const { args } = decodeFunctionData({ abi: FACTORY_ABI, data })
      const created = slice(
        keccak256(
          concat(['0x41', FACTORY.address, args[1], keccak256(args[0])]),
        ),
        12,
      )

      return { ok: true, output: pad(created) }
    }

    if (
      isPortal &&
      slice(data, 0, 4) === toFunctionSelector('function executor()')
    ) {
      return { ok: true, output: pad(EXECUTOR) }
    }

    if (isPortal && slice(data, 0, 4) === toFunctionSelector(PORTAL_ABI[2])) {
      return {
        ok: true,
        output: concat([INTENT_HASH, INTENT_HASH, INTENT_HASH]),
      }
    }

    if (isPortal && slice(data, 0, 4) === toFunctionSelector(PORTAL_ABI[3])) {
      const implementation = keccak256(
        concat([PROXY, encodeAbiParameters([{ type: 'address' }], [VAULT])]),
      )

      return {
        ok: true,
        output: pad(
          slice(
            keccak256(concat(['0x41', portal, INTENT_HASH, implementation])),
            12,
          ),
        ),
      }
    }

    if (slice(data, 0, 4) === toFunctionSelector('function PORTAL()')) {
      return { ok: true, output: pad(portal.toLowerCase() as Hex) }
    }

    if (slice(data, 0, 4) === toFunctionSelector('function getWhitelist()')) {
      return {
        ok: true,
        output: encodeAbiParameters(
          [{ type: 'bytes32[]' }],
          [[pad(addressOf(loaded, 'LocalProverTron').toLowerCase() as Hex)]],
        ),
      }
    }

    return { ok: false, output: '0x' }
  }

  function include(transaction: {
    txID: string
    raw_data: { contract: { parameter: { value: { data: string } } }[] }
  }) {
    const { args } = decodeFunctionData({
      abi: FACTORY_ABI,
      data: `0x${transaction.raw_data.contract[0].parameter.value.data}`,
    })
    const created = slice(
      keccak256(concat(['0x41', FACTORY.address, args[1], keccak256(args[0])])),
      12,
    )

    Object.entries(chain.deploys)
      .filter(
        ([address]) => address === created || created === portal.toLowerCase(),
      )
      .filter(
        ([address]) =>
          address === created ||
          address === VAULT.toLowerCase() ||
          address === EXECUTOR.toLowerCase(),
      )
      .forEach(([address, code]) => {
        chain.code[address] = code
      })
    chain.infos[transaction.txID] = {
      id: transaction.txID,
      blockNumber: 100,
      receipt: { result: 'SUCCESS' },
    }
  }

  const answer = (body: unknown) =>
    Promise.resolve(new Response(JSON.stringify(body)))

  const fetchImpl = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const route = String(input).split('/wallet/')[1]
    const body = JSON.parse(String(init?.body ?? '{}'))
    const hex20 = (value: string): Address => `0x${value.slice(2)}` as Address

    chain.events.push(route)

    if (route === 'getblockbynum') return answer(chain.genesis)
    if (route === 'getchainparameters') return answer(chain.parameters)
    if (route === 'getnowblock')
      return answer({ block_header: { raw_data: { number: 1000 } } })
    if (route === 'getaccount') return answer({ balance: chain.balance })

    if (route === 'getcontractinfo') {
      const address = hex20(body.value).toLowerCase()
      const code =
        address === FACTORY.address
          ? `0x${chain.factoryCode}`
          : chain.code[address]

      return answer(code ? { runtimecode: code.slice(2) } : {})
    }

    if (route === 'triggerconstantcontract') {
      const read = readOf(hex20(body.contract_address), `0x${body.data}`)

      return answer({
        result: { result: true },
        constant_result: [read.output.slice(2)],
        energy_used: 1_000_000,
        transaction: { ret: [read.ok ? {} : { ret: 'FAILED' }] },
      })
    }

    if (route === 'triggersmartcontract') {
      const transaction: Record<string, unknown> = {
        visible: false,
        raw_data: {
          contract: [
            {
              parameter: {
                value: {
                  data: body.data,
                  owner_address: body.owner_address,
                  contract_address: body.contract_address,
                },
                type_url: 'type.googleapis.com/protocol.TriggerSmartContract',
              },
              type: 'TriggerSmartContract',
            },
          ],
          ref_block_bytes: '0002',
          ref_block_hash: '592a2393518ff4ac',
          expiration: Date.now() + 60_000,
          fee_limit: body.fee_limit,
          timestamp: Date.now(),
        },
      }

      chain.editTransaction(
        transaction.raw_data as Parameters<typeof chain.editTransaction>[0],
      )

      const pb = utils.transaction.txJsonToPb(transaction)

      transaction.raw_data_hex = utils.transaction
        .txPbToRawDataHex(pb)
        .toLowerCase()
      transaction.txID = utils.transaction.txPbToTxID(pb).replace(/^0x/, '')

      return answer({ result: { result: true }, transaction })
    }

    if (route === 'broadcasttransaction') {
      const next = chain.broadcastAnswers.shift() ?? { result: true }

      chain.broadcasts.push(String(init?.body))

      if (next === 'transport')
        return Promise.reject(new TypeError('fetch failed'))

      if (next.result === true && chain.includes) include(body)

      return answer(next)
    }

    if (route === 'gettransactioninfobyid')
      return answer(chain.infos[body.value] ?? {})

    return Promise.reject(new Error(`unexpected route ${route}`))
  }

  return { chain, fetch: fetchImpl as typeof fetch }
}

type TestNode = ReturnType<typeof tronNode>

function contextOf(
  loaded: LoadedRelease,
  node: TestNode,
  instances?: string[],
): TronContext {
  return {
    chainId: CHAIN_ID,
    settings: SETTINGS,
    release: loaded,
    instances: instances ?? loaded.topology[CHAIN_ID].instances,
    deployer: DEPLOYER,
    url: 'https://tron.invalid',
    fetch: node.fetch,
  }
}

const statusesOf = (chain: {
  instances: { instance: string; status: string }[]
}) =>
  Object.fromEntries(
    chain.instances.map(({ instance, status }) => [instance, status]),
  )

describe('planTron', () => {
  it('plans every instance New on an empty chain, simulating only those whose dependencies are live', async () => {
    const loaded = release()
    const node = tronNode(loaded)
    const plan = await planTron(contextOf(loaded, node))

    expect(plan.problems).toEqual([])
    expect(statusesOf(plan)).toEqual({
      PortalTron: 'New',
      LocalProverTron: 'New',
      AggregatorProverTron: 'New',
    })
    expect(plan.instances.map(({ gasUsed }) => gasUsed)).toEqual([
      '1000000',
      '0',
      '0',
    ])
    expect(plan.factory).toEqual(FACTORY)
    expect(BigInt(plan.required)).toBeGreaterThan(3n * 5_000_000_000n)
  })

  it('classifies the release as deployed Live, with what PortalTron created', async () => {
    const loaded = release()
    const node = tronNode(loaded)

    Object.assign(node.chain.code, node.chain.deploys)

    const plan = await planTron(contextOf(loaded, node))
    const portal = plan.instances[0]

    expect(plan.problems).toEqual([])
    expect(statusesOf(plan)).toEqual({
      PortalTron: 'Live',
      LocalProverTron: 'Live',
      AggregatorProverTron: 'Live',
    })
    expect(portal.observedRuntimeCodeHash).toBe(
      keccak256(node.chain.deploys[portal.address.toLowerCase()]),
    )
    expect(portal.observedRuntimeCodeHash).not.toBe(
      portal.expected.runtimeCodeHash,
    )
    expect(
      portal.created.map(({ contract, address }) => [contract, address]),
    ).toEqual([
      ['contracts/vault/VaultTron.sol:VaultTron', VAULT],
      ['contracts/Executor.sol:Executor', EXECUTOR],
    ])
    expect(portal.created[0].runtimeCodeHash).toBe(
      keccak256(node.chain.deploys[VAULT.toLowerCase()]),
    )
  })

  it.each([
    [
      'other runtime bytes',
      (node: TestNode, loaded: LoadedRelease) => {
        const address = addressOf(loaded, 'LocalProverTron').toLowerCase()

        node.chain.code[address] = node.chain.code[address].replace(
          '111111',
          '111112',
        ) as Hex
      },
      'LocalProverTron',
      'its code is not the released runtime',
    ],
    [
      'an immutable with two values',
      (node: TestNode, loaded: LoadedRelease) => {
        const address = addressOf(loaded, 'PortalTron').toLowerCase()

        node.chain.code[address] = (node.chain.code[address].slice(0, -64) +
          word(EXECUTOR)) as Hex
      },
      'PortalTron',
      'immutable 1 holds different values in its code',
    ],
    [
      'constructor state that disagrees',
      (node: TestNode, loaded: LoadedRelease) => {
        node.chain.reads[
          `${addressOf(loaded, 'LocalProverTron').toLowerCase()}:${toFunctionSelector('function PORTAL()')}`
        ] = {
          ok: true,
          output: pad(EXECUTOR),
        }
      },
      'LocalProverTron',
      'PORTAL() is',
    ],
    [
      'an executor the Portal did not create',
      (node: TestNode) => {
        node.chain.code[EXECUTOR.toLowerCase()] =
          `0x${executorBody(word(VAULT))}`
      },
      'PortalTron',
      `contracts/Executor.sol:Executor at ${EXECUTOR} is not code this Portal created`,
    ],
    [
      'its Executor and VaultTron swapped',
      (node: TestNode, loaded: LoadedRelease) => {
        const portal = word(addressOf(loaded, 'PortalTron'))

        node.chain.code[VAULT.toLowerCase()] = `0x${executorBody(portal)}`
        node.chain.code[EXECUTOR.toLowerCase()] = `0x${vaultBody(portal)}`
      },
      'PortalTron',
      `contracts/vault/VaultTron.sol:VaultTron at ${VAULT} is the code of the other contract this Portal creates; contracts/Executor.sol:Executor at ${EXECUTOR} is the code of the other contract this Portal creates`,
    ],
    [
      'a vault the Portal does not clone',
      (node: TestNode, loaded: LoadedRelease) => {
        node.chain.reads[
          `${addressOf(loaded, 'PortalTron').toLowerCase()}:${toFunctionSelector(PORTAL_ABI[3])}`
        ] = {
          ok: true,
          output: pad(EXECUTOR),
        }
      },
      'PortalTron',
      'no immutable of the Portal is the vault implementation it clones',
    ],
  ])('calls code with %s Foreign', async (_, mutate, instance, reason) => {
    const loaded = release()
    const node = tronNode(loaded)

    Object.assign(node.chain.code, node.chain.deploys)
    mutate(node, loaded)

    const plan = await planTron(contextOf(loaded, node))
    const planned = plan.instances.find(
      (candidate) => candidate.instance === instance,
    )!

    expect(planned.status).toBe('Foreign')
    expect(planned.reason).toContain(reason)
    expect(plan.problems).toContainEqual(
      expect.stringContaining(`${instance}: Foreign`),
    )
  })

  it('refuses a chain whose block 0 is another chain', async () => {
    const loaded = release()
    const node = tronNode(loaded)

    // A local node's block 0 (tronbox/tre), chain 0xc845df2f
    node.chain.genesis = {
      blockID:
        '0000000000000000c93baa76a4a508f798a96f59156d9eb17ecede8ec845df2f',
    }

    const plan = await planTron(contextOf(loaded, node))

    expect(plan.problems).toEqual(
      expect.arrayContaining([
        `the node serves chain 3360022319, not ${CHAIN_ID}`,
        expect.stringContaining(
          "the node's genesis block is 0x0000000000000000c93b",
        ),
      ]),
    )
    expect(plan.instances.every(({ status }) => status === 'Unsupported')).toBe(
      true,
    )
    expect(node.chain.events).not.toContain('triggerconstantcontract')
  })

  it("refuses a factory whose code is not the manifest's", async () => {
    const loaded = release()
    const node = tronNode(loaded)

    node.chain.factoryCode = node.chain.factoryCode.replace(/.$/, '0')

    const plan = await planTron(contextOf(loaded, node))

    expect(plan.problems[0]).toMatch(
      /^the factory 0xadbad184d33775a855eb40008752a23d5da34db0 has code hash 0x[0-9a-f]{64}, not the manifest's 0x723c/,
    )
    expect(statusesOf(plan).PortalTron).toBe('Unsupported')
  })

  it('refuses an aggregator unless the chain restricts SELFDESTRUCT', async () => {
    const loaded = release()
    const node = tronNode(loaded)
    const restriction = node.chain.parameters.chainParameter.find(
      ({ key }) => key === 'getAllowTvmSelfdestructRestriction',
    )!

    restriction.value = 0

    const plan = await planTron(contextOf(loaded, node))

    expect(statusesOf(plan)).toEqual({
      PortalTron: 'New',
      LocalProverTron: 'New',
      AggregatorProverTron: 'Unsupported',
    })
    expect(plan.problems).toEqual([
      'AggregatorProverTron: Unsupported (getAllowTvmSelfdestructRestriction is not 1 on this chain)',
    ])
  })

  it('refuses an aggregator whose member is neither live nor deployed by the plan', async () => {
    const loaded = release()
    const node = tronNode(loaded)

    node.chain.code[addressOf(loaded, 'PortalTron').toLowerCase()] =
      node.chain.deploys[addressOf(loaded, 'PortalTron').toLowerCase()]
    Object.assign(node.chain.code, {
      [VAULT.toLowerCase()]: node.chain.deploys[VAULT.toLowerCase()],
      [EXECUTOR.toLowerCase()]: node.chain.deploys[EXECUTOR.toLowerCase()],
    })

    const plan = await planTron(
      contextOf(loaded, node, ['AggregatorProverTron']),
    )

    expect(plan.problems).toEqual([
      'AggregatorProverTron: Unsupported (needs LocalProverTron, which is New and not deployed by this plan)',
    ])
  })

  it('refuses init code that does not hash to the recorded initCodeHash, without simulating it', async () => {
    const loaded = release()
    const node = tronNode(loaded)

    loaded.addresses.production.PortalTron.initCodeHash = keccak256('0x00')

    const plan = await planTron(contextOf(loaded, node, ['PortalTron']))

    expect(plan.instances[0].status).toBe('Unsupported')
    expect(plan.instances[0].reason).toMatch(
      /not the release's 0x[0-9a-f]{64}; refusing to simulate or send it$/,
    )
    expect(node.chain.events).not.toContain('triggerconstantcontract')
  })
})

describe('applyTron', () => {
  function applyWith(
    loaded: LoadedRelease,
    node: TestNode,
    instances?: string[],
  ) {
    const records: ChainRecord[] = []

    return planTron(contextOf(loaded, node, instances)).then((plan) =>
      applyTron(
        { ...plan, hash: '0x00' },
        {
          ...contextOf(loaded, node, instances),
          privateKey: KEY,
          record: (update) => {
            records.push(update)
            node.chain.events.push(
              `record:${update.sends[update.sends.length - 1]?.status ?? update.outcome}`,
            )
          },
          sleep: () => Promise.resolve(),
          pollMs: 1000,
        },
      ).then((result) => ({ result, records })),
    )
  }

  it('deploys in order, recording each signed transaction before it is broadcast', async () => {
    const loaded = release()
    const node = tronNode(loaded)
    const { result } = await applyWith(loaded, node)
    const firstBroadcast = node.chain.events.indexOf('broadcasttransaction')

    expect([result.outcome, result.reason]).toEqual(['done', undefined])
    expect(
      result.sends.map(({ instance, status }) => [instance, status]),
    ).toEqual([
      ['PortalTron', 'confirmed'],
      ['LocalProverTron', 'confirmed'],
      ['AggregatorProverTron', 'confirmed'],
    ])
    expect(node.chain.events.slice(firstBroadcast - 2, firstBroadcast)).toEqual(
      ['triggersmartcontract', 'record:signed'],
    )
    expect(result.sends[0].transactionHash).toBe(
      `0x${JSON.parse(node.chain.broadcasts[0]).txID}`,
    )
  })

  it('re-sends the same signed bytes after a transport error', async () => {
    const loaded = release()
    const node = tronNode(loaded)

    node.chain.broadcastAnswers.push('transport', 'transport')

    const { result } = await applyWith(loaded, node, ['PortalTron'])

    expect(result.outcome).toBe('done')
    expect(node.chain.broadcasts).toHaveLength(3)
    expect(new Set(node.chain.broadcasts).size).toBe(1)
    expect(
      node.chain.events.filter((event) => event === 'triggersmartcontract'),
    ).toHaveLength(1)
  })

  it('stops the chain at an unknown outcome', async () => {
    const loaded = release()
    const node = tronNode(loaded)

    node.chain.includes = false

    const { result, records } = await applyWith(loaded, node)

    expect(result.outcome).toBe('unknown')
    expect(result.reason).toBe('no receipt within 30s')
    expect(
      result.sends.map(({ instance, status }) => [instance, status]),
    ).toEqual([['PortalTron', 'unknown']])
    expect(records[records.length - 1]).toEqual(result)
  })

  it('stops the chain when the node rejects the first broadcast', async () => {
    const loaded = release()
    const node = tronNode(loaded)

    node.chain.broadcastAnswers.push({
      code: 'CONTRACT_VALIDATE_ERROR',
      message: stringToHex('balance is not sufficient').slice(2),
    })

    const { result } = await applyWith(loaded, node)

    expect(result.outcome).toBe('stopped')
    expect(result.reason).toBe(
      'the node rejected it: CONTRACT_VALIDATE_ERROR balance is not sufficient',
    )
    expect(result.sends).toEqual([
      expect.objectContaining({ instance: 'PortalTron', status: 'failed' }),
    ])
  })

  it('writes a valid redacted record for a rejected Tron transaction', async () => {
    const loaded = release()
    const node = tronNode(loaded)
    const secret = 'fixture-key-123456'
    const recordFile = path.join(loaded.dir, 'record.json')
    const chain = await planTron(contextOf(loaded, node, ['PortalTron']))
    node.chain.broadcastAnswers.push({
      code: 'CONTRACT_VALIDATE_ERROR',
      message: stringToHex(
        `provider refused "https://rpc.invalid/${secret}" key ${secret}`,
      ).slice(2),
    })
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(node.fetch)

    try {
      await applyPlan(
        {
          schema: 1,
          version: loaded.version,
          environment: 'production',
          manifestSha256: loaded.manifestSha256,
          deployCommit: '',
          chainsFile: { sha256: '', ref: '' },
          deployer: DEPLOYER,
          selection: { chains: [CHAIN_ID], contracts: ['PortalTron'] },
          chains: { [CHAIN_ID]: { ...chain, hash: '0x00' } },
          combinedHash: '0x00',
          approvable: true,
        },
        {},
        {
          release: loaded,
          settings: { [CHAIN_ID]: SETTINGS },
          privateKey: KEY,
          recordFile,
          env: { ALCHEMY_API_KEY: secret },
        },
      )

      expect(JSON.parse(fs.readFileSync(recordFile, 'utf8'))).toMatchObject([
        {
          outcome: 'stopped',
          reason:
            'the node rejected it: CONTRACT_VALIDATE_ERROR provider refused "<redacted-url>" key <redacted>',
          sends: [{ instance: 'PortalTron', status: 'failed' }],
        },
      ])
    } finally {
      fetch.mockRestore()
      fs.rmSync(recordFile, { force: true })
    }
  })

  it.each([
    [
      'a TRC10 amount',
      (raw: {
        contract: { parameter: { value: Record<string, unknown> } }[]
      }) => {
        raw.contract[0].parameter.value.call_token_value = 1_000_000
      },
      'it carries a TRC10 transfer field',
    ],
    [
      'a TRC10 token',
      (raw: {
        contract: { parameter: { value: Record<string, unknown> } }[]
      }) => {
        raw.contract[0].parameter.value.token_id = 1_000_001
      },
      'it carries a TRC10 transfer field',
    ],
    [
      'an expiration 11 minutes out',
      (raw: { expiration: number }) => {
        raw.expiration = Date.now() + 11 * 60 * 1000
      },
      'it does not expire within 10 minutes from now',
    ],
    [
      'an unexpected memo',
      (raw: { data?: string }) => {
        raw.data = '6d656d6f'
      },
      'it carries a memo',
    ],
    [
      'a non-default permission',
      (raw: { contract: { Permission_id?: number }[] }) => {
        raw.contract[0].Permission_id = 2
      },
      'it uses a non-default permission',
    ],
  ])(
    'refuses to sign a node-built transaction with %s',
    async (_, edit, problem) => {
      const loaded = release()
      const node = tronNode(loaded)

      node.chain.editTransaction = edit

      const { result } = await applyWith(loaded, node)

      expect(result.outcome).toBe('stopped')
      expect(result.reason).toBe(
        `the node built a transaction that cannot be signed: ${problem}`,
      )
      expect(result.sends).toEqual([])
      expect(node.chain.broadcasts).toEqual([])
    },
  )

  it('refuses init code that no longer hashes to the approved initCodeHash, before building a transaction', async () => {
    const loaded = release()
    const node = tronNode(loaded)
    const plan = await planTron(contextOf(loaded, node, ['PortalTron']))

    loaded.artifacts[PORTAL] = {
      ...ARTIFACTS[PORTAL],
      bytecode: { object: `${ARTIFACTS[PORTAL].bytecode.object}00` },
    }

    const result = await applyTron(
      { ...plan, hash: '0x00' },
      {
        ...contextOf(loaded, node, ['PortalTron']),
        privateKey: KEY,
        record: () => undefined,
        sleep: () => Promise.resolve(),
      },
    )

    expect(result.outcome).toBe('stopped')
    expect(result.reason).toMatch(
      /^PortalTron cannot be sent now: its init code hashes to 0x[0-9a-f]{64}, not the release's 0x[0-9a-f]{64}; refusing to simulate or send it$/,
    )
    expect(node.chain.events).not.toContain('triggersmartcontract')
    expect(result.sends).toEqual([])
  })
})
