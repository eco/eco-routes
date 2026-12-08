import * as fs from 'fs'
import * as path from 'path'
import {
  createPublicClient,
  createTestClient,
  encodeAbiParameters,
  http,
  keccak256,
  pad,
  type Address,
  type Hex,
} from 'viem'
import {
  TRON_CHAIN_ID,
  type ReleaseConfig,
  type SaltsConfig,
} from '../../release/config'
import {
  applyPlan,
  assertApproved,
  broadcastRaw,
  RejectedError,
  TransportError,
  type Broadcast,
} from '../apply'
import { observePins } from '../pins'
import { makePlan, selectionOf, type PlanInput } from '../plan'
import { targetOf } from '../targets'
import type { ChainsFile, LoadedRelease, Plan, Status } from '../types'
import { isVerified, verifyPlan } from '../verify'
import {
  chainsFile,
  checkout,
  DEPLOYER,
  DEPLOYER_KEY,
  describeE2e,
  release,
  removeScratch,
  rpcEnv,
  startChain,
  stopChains,
  tempDir,
  type LocalChain,
} from './harness'

// Each release compiles the fixture project twice; each plan forks every chain
jest.setTimeout(240_000)

afterAll(() => {
  stopChains()
  removeScratch()
})

function withMailbox(built: LoadedRelease, mailbox: Address): LoadedRelease {
  const protocolPins = structuredClone(built.protocolPins)
  protocolPins.chains['10'].hyperlane = { mailbox }

  return { ...built, protocolPins }
}

function inputOf(
  built: LoadedRelease,
  chains: LocalChain[],
  file: ChainsFile = chainsFile(built, chains),
  overrides: Partial<PlanInput> = {},
): PlanInput {
  return {
    release: built,
    chainsFile: { chains: file, sha256: 'chains', ref: 'main' },
    environment: 'production',
    chains: chains.map(({ chainId }) => chainId).join(','),
    contracts: 'all',
    deployCommit: 'deploy',
    previous: {},
    env: rpcEnv(chains),
    ...overrides,
  }
}

const statuses = (plan: Plan): Record<string, Record<string, Status>> =>
  Object.fromEntries(
    Object.values(plan.chains).map(({ chainId, instances }) => [
      chainId,
      Object.fromEntries(
        instances.map(({ instance, status }) => [instance, status]),
      ),
    ]),
  )

/** Applies `plan` with the release's own factory calls */
function apply(input: PlanInput, plan: Plan, broadcast?: Broadcast) {
  const settings = input.chainsFile.chains.production
  const selection = selectionOf(input.release, input.chains, input.contracts)
  const callData = Object.fromEntries(
    Object.entries(selection)
      .filter(([chainId]) => chainId !== TRON_CHAIN_ID)
      .map(([chainId, names]) => [
        chainId,
        Object.fromEntries(
          names.map((name) => [
            name,
            targetOf(input.release, settings[chainId], name, chainId).call.data,
          ]),
        ),
      ]),
  )

  return applyPlan(plan, callData, {
    release: input.release,
    settings,
    privateKey: DEPLOYER_KEY,
    recordFile: path.join(tempDir('deployer-record-'), 'record.json'),
    env: input.env,
    broadcast,
    pollMs: 50,
  })
}

/** Every chain's problems, so a failure shows why the plan cannot be approved */
const problemsOf = (plan: Plan): string[] =>
  Object.values(plan.chains).flatMap(({ chainId, problems }) =>
    problems.map((problem) => `${chainId}: ${problem}`),
  )

const nonceOn = (chain: LocalChain): Promise<number> =>
  createPublicClient({ transport: http(chain.url) }).getTransactionCount({
    address: DEPLOYER,
  })

it('distinguishes an HTTP gateway error from a node refusal', () => {
  const fetchResponse = jest.spyOn(globalThis, 'fetch')
  fetchResponse
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'gateway timeout' }), {
        status: 400,
      }),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32000, message: 'refused' },
        }),
        { status: 400 },
      ),
    )

  return expect(broadcastRaw('https://rpc.invalid', '0x'))
    .rejects.not.toBeInstanceOf(RejectedError)
    .then(() =>
      expect(broadcastRaw('https://rpc.invalid', '0x')).rejects.toBeInstanceOf(
        RejectedError,
      ),
    )
    .finally(() => fetchResponse.mockRestore())
})

it.each([
  { error: { code: -32000.5, message: 'refused' } },
  { error: { code: -32000 } },
  {
    error: { code: -32000, message: 'refused' },
    result: `0x${'11'.repeat(32)}`,
  },
])(
  'does not classify a malformed JSON-RPC envelope as a refusal: %j',
  (answer) => {
    const fetchResponse = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...answer })),
      )

    return expect(broadcastRaw('https://rpc.invalid', '0x'))
      .rejects.not.toBeInstanceOf(RejectedError)
      .finally(() => fetchResponse.mockRestore())
  },
)

const lzAddress = (lastByte: string): Address =>
  `0x${lastByte.padStart(40, '0')}`

function layerZeroRelease() {
  const endpoint = lzAddress('1111')
  const sendLibrary = lzAddress('1212')
  const receiveLibrary = lzAddress('1313')
  const domains = [
    { domain: 30101, chainId: 1 },
    { domain: 30111, chainId: 10 },
  ]
  const root = checkout()
  const contractFile = 'LayerZeroResume.sol'
  fs.copyFileSync(
    path.join(__dirname, 'fixtures', contractFile),
    path.join(root, 'contracts', contractFile),
  )
  const update = <T>(name: string, change: (data: T) => void): void => {
    const file = path.join(root, 'release', `${name}.json`)
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    change(value)
    fs.writeFileSync(file, JSON.stringify(value))
  }
  update<ReleaseConfig>('instances', ({ production }) => {
    delete production.HyperProver
    production.LayerZeroProver = {
      contract: `contracts/${contractFile}:LayerZeroProver`,
      args: {
        portal: '@Portal',
        provers: ['@self'],
        domainConfig: { $withoutOwnChain: domains },
      },
      deployArgs: ['endpoint', 'lzConfig'],
    }
    production.AggregatorProver.args.members = ['@LayerZeroProver']
  })
  update<SaltsConfig>('salts', ({ production }) => {
    delete production.HyperProver
    production.LayerZeroProver = { salt: 0 }
  })
  update<LoadedRelease['topology']>('topology', (topology) => {
    for (const { chainId } of domains)
      topology[chainId].instances.splice(1, 1, 'LayerZeroProver')
  })
  update<LoadedRelease['protocolPins']>('protocol-pins', ({ chains }) => {
    for (const { chainId } of domains) delete chains[chainId].hyperlane
  })
  fs.writeFileSync(
    path.join(root, 'release', 'layerzero-policy.json'),
    JSON.stringify({
      schema: 1,
      maxMessageSize: 10_000,
      chains: Object.fromEntries(
        domains.map(({ domain, chainId }) => [
          chainId,
          {
            eid: domain,
            endpoint,
            sendLibrary,
            receiveLibrary,
            executor: lzAddress('14'),
            confirmations: chainId,
            requiredDVNs: ['21', '22', '23'].map(lzAddress),
          },
        ]),
      ),
    }),
  )
  const built = release(root, '1.0.0')
  const codeOf = (name: string): Hex =>
    JSON.parse(
      fs.readFileSync(
        path.join(root, 'out', contractFile, `${name}.json`),
        'utf8',
      ),
    ).deployedBytecode.object

  return { built, endpoint, sendLibrary, receiveLibrary, codeOf }
}

describeE2e('deploy on local chains', () => {
  const built = release(checkout(), '1.0.0')

  it('deploys every instance where the release lists it, then plans only verification', () => {
    return Promise.all([startChain('10'), startChain('11')]).then((chains) => {
      const input = inputOf(built, chains)

      return makePlan(input).then((plan) => {
        expect(problemsOf(plan)).toEqual([])
        expect(statuses(plan)).toEqual({
          '10': { Portal: 'New', HyperProver: 'New', AggregatorProver: 'New' },
          '11': { Portal: 'New' },
        })

        return apply(input, plan)
          .then((records) => {
            expect(records.map(({ outcome }) => outcome)).toEqual([
              'done',
              'done',
            ])

            return Promise.all([makePlan(input), ...chains.map(nonceOn)])
          })
          .then(([again, ...nonces]) => {
            expect(statuses(again)).toEqual({
              '10': {
                Portal: 'Live',
                HyperProver: 'Live',
                AggregatorProver: 'Live',
              },
              '11': { Portal: 'Live' },
            })
            expect(
              Object.values(again.chains).flatMap(({ instances }) =>
                instances.flatMap(({ actions }) => actions),
              ),
            ).toEqual(['Verify', 'Verify', 'Verify', 'Verify'])
            expect(nonces).toEqual([3, 1])
            // HyperProver is listed on chain 10 only
            return createPublicClient({
              transport: http(chains[1].url),
            }).getCode({
              address: built.addresses.production.HyperProver.address,
            })
          })
          .then((code) => {
            expect(code ?? '0x').toBe('0x')

            // A rotation's shape: only the aggregator selected, on top of its live member
            return makePlan(
              inputOf(built, [chains[0]], undefined, {
                contracts: 'AggregatorProver',
              }),
            )
          })
          .then((rotation) =>
            expect(statuses(rotation)).toEqual({
              '10': { AggregatorProver: 'Live' },
            }),
          )
          .then(() => {
            const mismatched = withMailbox(
              built,
              '0x00000000000000000000000000000000000000bb',
            )

            return makePlan(
              inputOf(mismatched, [chains[0]], undefined, {
                contracts: 'AggregatorProver',
              }),
            )
          })
          .then((plan) => {
            expect(plan.approvable).toBe(false)
            expect(problemsOf(plan)).toEqual([
              '10: AggregatorProver: Unsupported (depends on HyperProver, which is Unsupported here and not selected)',
            ])
          })
      })
    })
  })

  it('resumes and verifies born-locked LayerZero without replaying its configured endpoint', async () => {
    const {
      built: locked,
      endpoint,
      sendLibrary,
      receiveLibrary,
      codeOf,
    } = layerZeroRelease()
    const chain = await startChain('10')
    const node = createTestClient({ mode: 'anvil', transport: http(chain.url) })
    const libraryCode = codeOf('ResumeLibrary')
    await Promise.all([
      node.setCode({ address: endpoint, bytecode: codeOf('ResumeEndpoint') }),
      node.setCode({ address: sendLibrary, bytecode: libraryCode }),
      node.setCode({ address: receiveLibrary, bytecode: libraryCode }),
    ])
    const input = inputOf(locked, [chain])
    const settings = input.chainsFile.chains.production
    const first = { ...input, contracts: 'Portal,LayerZeroProver' }
    const initial = await makePlan(first)
    expect(problemsOf(initial)).toEqual([])
    expect(statuses(initial)['10'].LayerZeroProver).toBe('New')
    expect((await apply(first, initial))[0].outcome).toBe('done')

    const resumed = await makePlan(input)
    expect(problemsOf(resumed)).toEqual([])
    expect(statuses(resumed)['10']).toEqual({
      Portal: 'Live',
      LayerZeroProver: 'Live',
      AggregatorProver: 'New',
    })
    const fresh = await makePlan(input)
    assertApproved(fresh, resumed.combinedHash)
    const [result] = await apply(input, fresh)
    expect(result.outcome).toBe('done')
    expect(result.sends.map(({ instance }) => instance)).toEqual([
      'AggregatorProver',
    ])

    const finished = await makePlan(input)
    expect(
      isVerified(await verifyPlan(finished, locked, settings), settings),
    ).toBe(true)
    const address = locked.addresses.production.LayerZeroProver.address
    const observe = () =>
      observePins(finished, locked, {
        '10': {
          ...settings['10'],
          rpc: { provider: 'public', url: chain.url },
        },
      })
    const evidence = await observe()
    expect(evidence.chains['10'].layerzero).toMatchObject({
      delegate: address,
      paths: [{ remoteEid: 30101 }],
    })
    expect(await apply(input, finished)).toMatchObject([
      { outcome: 'done', sends: [] },
    ])

    const domainSlot = keccak256(
      encodeAbiParameters(
        [{ type: 'uint64' }, { type: 'uint256' }],
        [30101n, 0n],
      ),
    )
    await node.setStorageAt({ address, index: domainSlot, value: pad('0x02') })
    const wrongDomain = await makePlan(input)
    expect(wrongDomain.approvable).toBe(false)
    expect(problemsOf(wrongDomain).join('\n')).toMatch(
      /LayerZero EID 30101: stored chain ID 2/,
    )
    await expect(observe()).rejects.toThrow(/stored chain ID 2/)
    await node.setStorageAt({ address, index: domainSlot, value: pad('0x01') })

    // Keep the correct runtime but replace the delegate recorded by the endpoint fixture.
    const delegateSlot = keccak256(
      encodeAbiParameters(
        [{ type: 'address' }, { type: 'uint256' }],
        [address, 0n],
      ),
    )
    await node.setStorageAt({
      address: endpoint,
      index: delegateSlot,
      value: pad(lzAddress('42')),
    })
    const drifted = await makePlan(input)
    expect(drifted.approvable).toBe(false)
    expect(statuses(drifted)['10']).toMatchObject({
      LayerZeroProver: 'Foreign',
      AggregatorProver: 'Unsupported',
    })
    expect(problemsOf(drifted).join('\n')).toMatch(
      /LayerZero delegate.*expected self/,
    )
    expect(
      isVerified(await verifyPlan(drifted, locked, settings), settings),
    ).toBe(false)

    await node.setCode({ address, bytecode: '0x6000' })
    const foreign = await makePlan(input)
    expect(foreign.approvable).toBe(false)
    expect(statuses(foreign)['10'].LayerZeroProver).toBe('Foreign')
    expect(problemsOf(foreign).join('\n')).toMatch(
      /LayerZeroProver.*runtime code hash/,
    )
    expect(await nonceOn(chain)).toBe(3)
  })

  it('rejects a CREATE3 replay with a different published runtime hash', () =>
    startChain('10').then((chain) =>
      makePlan(
        inputOf(
          withMailbox(built, '0x00000000000000000000000000000000000000bb'),
          [chain],
          undefined,
          { contracts: 'Portal,HyperProver' },
        ),
      ).then((plan) => {
        expect(plan.approvable).toBe(false)
        expect(plan.chains['10'].instances[1]).toMatchObject({
          status: 'Unsupported',
          reason: 'the replay runtime code hash differs from wiring.json',
        })
      }),
    ))

  it.each(['hyperlane', 'cctp'] as const)(
    'observes Portal without reading unselected %s',
    (protocol) =>
      startChain('10').then((chain) => {
        const input = inputOf(built, [chain], undefined, {
          contracts: 'Portal',
        })
        const settings = input.chainsFile.chains.production
        const protocolPins = structuredClone(built.protocolPins)
        if (protocol === 'cctp') {
          const address = '0x00000000000000000000000000000000000000dd'
          delete protocolPins.chains['10'].hyperlane
          protocolPins.chains['10'].cctp = {
            messageTransmitter: address,
            tokenMessenger: address,
            tokenMinter: address,
            usdc: address,
          }
        }

        return makePlan(input)
          .then((plan) => apply(input, plan))
          .then(() => makePlan(input))
          .then((plan) => {
            settings['10'].rpc = { provider: 'public', url: chain.url }
            return observePins(plan, { ...built, protocolPins }, settings)
          })
          .then(({ chains }) => {
            expect(chains['10'].instances).toHaveProperty('Portal')
            expect(chains['10']).not.toHaveProperty(protocol)
          })
      }),
  )

  it('plans on a chain whose blocks are smaller than any fixed replay gas limit', () => {
    return startChain('11', true, ['--gas-limit', '1000000']).then((chain) =>
      makePlan(inputOf(built, [chain])).then((plan) => {
        expect(problemsOf(plan)).toEqual([])
        expect(statuses(plan)).toEqual({ '11': { Portal: 'New' } })
      }),
    )
  })

  it('refuses to approve a new deployment above the base-fee cap', () =>
    startChain('11', true, ['--base-fee', '51000000000']).then((chain) =>
      makePlan(inputOf(built, [chain])).then((plan) => {
        expect(statuses(plan)).toEqual({ '11': { Portal: 'New' } })
        expect(problemsOf(plan)).toEqual([
          '11: base fee 51 gwei is above the cap',
        ])
        expect(plan.approvable).toBe(false)
      }),
    ))

  it('caps signed gas padding and ignores gas fees in a verify-only plan', () =>
    startChain('11').then((chain) => {
      const input = inputOf(built, [chain])
      const node = createTestClient({
        mode: 'anvil',
        transport: http(chain.url),
      })

      return makePlan(input)
        .then((plan) => {
          expect(statuses(plan)).toEqual({ '11': { Portal: 'New' } })
          const gasUsed = BigInt(plan.chains['11'].instances[0].gasUsed)
          // Mine a block that can fit actual execution but not the signed 30% padding.
          const gasLimit = (gasUsed * 120n) / 100n

          return node
            .setBlockGasLimit({ gasLimit })
            .then(() => node.mine({ blocks: 1 }))
            .then(() => makePlan(input))
            .then((constrained) => {
              const gas = BigInt(constrained.chains['11'].instances[0].gasUsed)
              expect(gas).toBeLessThan(gasLimit)
              expect((gas * 130n) / 100n).toBeGreaterThan(gasLimit)

              return apply(input, constrained)
            })
        })
        .then(([record]) => {
          expect(record.outcome).toBe('done')

          return node
            .setNextBlockBaseFeePerGas({ baseFeePerGas: 51_000_000_000n })
            .then(() => node.mine({ blocks: 1 }))
        })
        .then(() => makePlan(input))
        .then((plan) => {
          expect(problemsOf(plan)).toEqual([])
          expect(statuses(plan)).toEqual({ '11': { Portal: 'Live' } })
          const settings = input.chainsFile.chains.production
          settings['11'].rpc = { provider: 'public', url: chain.url }
          const portal = plan.chains['11'].instances[0]

          return expect(
            observePins(plan, built, settings),
          ).resolves.toMatchObject({
            chains: {
              '11': {
                block: plan.chains['11'].block,
                instances: {
                  Portal: {
                    address: portal.address,
                    runtimeCodeHash: portal.expected.runtimeCodeHash,
                  },
                },
              },
            },
          })
        })
    }))

  it('leaves the outcome unknown when the node gives no conclusive answer', () => {
    const garbled: Broadcast = () =>
      Promise.reject(new Error('HTTP 400 without a JSON-RPC answer'))

    return startChain('11').then((chain) => {
      const input = inputOf(built, [chain])

      return makePlan(input)
        .then((plan) => apply(input, plan, garbled))
        .then(([record]) => {
          expect(record.outcome).toBe('unknown')
          expect(record.sends.map(({ status }) => status)).toEqual(['unknown'])
        })
    })
  })

  it('stops with an unknown outcome when a mined chain stops before its confirmations', () => {
    return startChain('11').then((chain) => {
      const file = chainsFile(built, [chain])
      file.production['11'].confirmations = 2
      const input = inputOf(built, [chain], file)

      return makePlan(input)
        .then((plan) => apply(input, plan))
        .then(([record]) => {
          expect(record.outcome).toBe('unknown')
          expect(record.sends[0].status).toBe('unknown')
          expect(record.reason).toContain('need 2 confirmations')

          return createTestClient({
            mode: 'anvil',
            transport: http(chain.url),
          }).mine({ blocks: 1 })
        })
        .then(() => makePlan(input))
        .then((plan) =>
          expect(statuses(plan)).toEqual({ '11': { Portal: 'Live' } }),
        )
    })
  })

  it('re-sends the same signed bytes after a transport error and deploys once', () => {
    const sent: Hex[] = []
    const flaky: Broadcast = (url, raw) => {
      sent.push(raw)

      return sent.filter((bytes) => bytes === raw).length === 1
        ? Promise.reject(new TransportError('socket hang up'))
        : broadcastRaw(url, raw)
    }

    return startChain('11').then((chain) => {
      const input = inputOf(built, [chain])

      return makePlan(input)
        .then((plan) => apply(input, plan, flaky))
        .then((records) => {
          expect(records[0].outcome).toBe('done')
          expect(sent).toHaveLength(2)
          expect(sent[0]).toBe(sent[1])

          return nonceOn(chain)
        })
        .then((nonce) => expect(nonce).toBe(1))
    })
  })

  it.each([
    { mined: true, outcome: 'done', status: 'confirmed' },
    { mined: false, outcome: 'unknown', status: 'unknown' },
  ])(
    'reconciles a refused retry with the signed hash (mined=$mined)',
    ({ mined, outcome, status }) =>
      startChain('11').then((chain) => {
        const input = inputOf(built, [chain])
        const client = createPublicClient({ transport: http(chain.url) })
        const sent: Hex[] = []
        const broadcast: Broadcast = (url, raw) => {
          sent.push(raw)

          if (sent.length > 1) return Promise.reject(new RejectedError('busy'))

          const first = mined
            ? broadcastRaw(url, raw).then((hash) =>
                client.waitForTransactionReceipt({ hash }),
              )
            : Promise.resolve()

          return first.then(() => {
            throw new TransportError('no response received')
          })
        }

        return makePlan(input)
          .then((plan) => apply(input, plan, broadcast))
          .then(([record]) => {
            expect(record.outcome).toBe(outcome)
            expect(record.sends.map((send) => send.status)).toEqual([status])
            expect(sent).toHaveLength(2)
            expect(sent[1]).toBe(sent[0])

            return nonceOn(chain)
          })
          .then((nonce) => expect(nonce).toBe(mined ? 1 : 0))
      }),
  )

  it('stops only the chain whose transaction is not mined, then plans it Pending, then Live', () => {
    return Promise.all([startChain('10'), startChain('11')]).then((chains) => {
      const input = inputOf(built, chains)
      const stalled = createTestClient({
        mode: 'anvil',
        transport: http(chains[1].url),
      })

      return stalled
        .setAutomine(false)
        .then(() => makePlan(input))
        .then((plan) => apply(input, plan))
        .then((records) => {
          expect(records.map(({ outcome }) => outcome)).toEqual([
            'done',
            'unknown',
          ])
          expect(records[1].sends.map(({ status }) => status)).toEqual([
            'unknown',
          ])

          return makePlan(input)
        })
        .then((plan) => {
          expect(statuses(plan)['11']).toEqual({ Portal: 'Pending' })
          expect(plan.approvable).toBe(false)

          return stalled.mine({ blocks: 1 }).then(() => makePlan(input))
        })
        .then((plan) =>
          expect(statuses(plan)['11']).toEqual({ Portal: 'Live' }),
        )
    })
  })

  it('shows a reverting constructor and a missing factory before approval', () => {
    return Promise.all([startChain('10'), startChain('11', false)]).then(
      (chains) => {
        const invalidMailbox = withMailbox(
          built,
          '0x00000000000000000000000000000000000000cc',
        )

        return makePlan(inputOf(invalidMailbox, chains)).then((plan) => {
          const chain10 = plan.chains['10']

          expect(plan.approvable).toBe(false)
          expect(statuses(plan)['10']).toEqual({
            Portal: 'New',
            HyperProver: 'Unsupported',
            AggregatorProver: 'Unsupported',
          })
          expect(chain10.instances[1].reason).toBe(
            'the deployment reverts: Error(invalid mailbox)',
          )
          expect(chain10.instances[2].reason).toBe(
            'depends on HyperProver, which is not live or deployable here',
          )
          expect(plan.chains['11'].problems).toEqual([
            'CreateX is missing or has other code',
          ])
        })
      },
    )
  })

  it('plans other code at an address as Foreign', () => {
    return startChain('11').then((chain) =>
      createTestClient({ mode: 'anvil', transport: http(chain.url) })
        .setCode({
          address: built.addresses.production.Portal.address,
          bytecode: '0x6001',
        })
        .then(() => makePlan(inputOf(built, [chain])))
        .then((plan) => {
          expect(plan.approvable).toBe(false)
          expect(statuses(plan)).toEqual({ '11': { Portal: 'Foreign' } })
        }),
    )
  })

  it('refuses to reuse a HyperProver bound to a different Portal', async () => {
    const chain = await startChain('10')
    const input = inputOf(built, [chain])
    const portal = built.addresses.production.Portal.address.toLowerCase()
    const address = built.addresses.production.HyperProver.address
    const client = createPublicClient({ transport: http(chain.url) })

    await apply(input, await makePlan(input))
    expect(statuses(await makePlan(input))['10'].HyperProver).toBe('Live')

    const runtime = await client.getCode({ address })
    if (!runtime) throw new Error('test deployment has no HyperProver runtime')

    const otherPortal = '0000000000000000000000000000000000000001'
    const stale = runtime.replace(
      new RegExp(portal.slice(2), 'g'),
      otherPortal,
    ) as Hex
    expect(stale).not.toBe(runtime)
    await createTestClient({
      mode: 'anvil',
      transport: http(chain.url),
    }).setCode({ address, bytecode: stale })
    const plan = await makePlan(input)

    expect(plan.approvable).toBe(false)
    expect(statuses(plan)['10']).toMatchObject({
      HyperProver: 'Foreign',
      AggregatorProver: 'Unsupported',
    })
  })

  it('refuses a wrong genesis hash', () => {
    return startChain('11').then((chain) => {
      const wrong = { ...chain, genesisHash: `0x${'00'.repeat(32)}` as Hex }

      return makePlan(inputOf(built, [chain], chainsFile(built, [wrong]))).then(
        (plan) => {
          expect(plan.approvable).toBe(false)
          expect(plan.chains['11'].instances).toEqual([])
          expect(plan.chains['11'].problems[0]).toMatch(
            /^genesis hash 0x[0-9a-f]{64} is not 0x0{64}$/,
          )
        },
      )
    })
  })

  it('rejects the whole run when one chain changed after approval, before any write', () => {
    return Promise.all([startChain('10'), startChain('11')]).then((chains) => {
      const input = inputOf(built, chains)

      return makePlan(input).then((approved) =>
        createTestClient({ mode: 'anvil', transport: http(chains[1].url) })
          .setCode({
            address: built.addresses.production.Portal.address,
            bytecode: '0x6001',
          })
          .then(() => makePlan(input))
          .then((replanned) => {
            expect(replanned.chains['10'].hash).toBe(approved.chains['10'].hash)
            expect(() =>
              assertApproved(
                { ...replanned, approvable: true },
                approved.combinedHash,
              ),
            ).toThrow(
              'a chain or an input changed since the plan was approved; dispatch again',
            )
          }),
      )
    })
  })

  it('moves only a salted HyperProver and its aggregator, and never recreates an unchanged instance', () => {
    const root = checkout((dir) => {
      const salts = path.join(dir, 'release', 'salts.json')
      const config = JSON.parse(fs.readFileSync(salts, 'utf8'))
      config.production.HyperProver.salt = 1
      fs.writeFileSync(salts, JSON.stringify(config))
    })
    const next = release(root, '1.0.1', built)
    const previous = JSON.parse(
      fs.readFileSync(path.join(built.dir, 'service-addresses.json'), 'utf8'),
    ).chains

    return Promise.all([startChain('10'), startChain('11')]).then((chains) => {
      const first = inputOf(built, [chains[0]])

      return makePlan(first)
        .then((plan) => apply(first, plan))
        .then(() => makePlan(inputOf(next, chains, undefined, { previous })))
        .then((plan) => {
          expect(statuses(plan)).toEqual({
            '10': {
              Portal: 'Live',
              HyperProver: 'New',
              AggregatorProver: 'New',
            },
            '11': { Portal: 'Unsupported' },
          })
          expect(plan.chains['11'].instances[0].reason).toContain(
            'unchanged since the previous release',
          )
        })
    })
  })

  it('keeps the plan of an unchanged chain when it is planned at another block', () => {
    return startChain('11').then((chain) => {
      const input = inputOf(built, [chain])

      return makePlan(input).then((first) =>
        createTestClient({ mode: 'anvil', transport: http(chain.url) })
          .mine({ blocks: 5 })
          .then(() => makePlan(input))
          .then((second) => {
            expect(second.chains['11'].block).not.toBe(first.chains['11'].block)
            expect(second.combinedHash).toBe(first.combinedHash)
          }),
      )
    })
  })
})
