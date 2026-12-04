import * as fs from 'fs'
import * as path from 'path'
import { createPublicClient, createTestClient, http, type Hex } from 'viem'
import { TRON_CHAIN_ID } from '../../release/config'
import {
  applyPlan,
  assertApproved,
  broadcastRaw,
  TransportError,
  type Broadcast,
} from '../apply'
import { makePlan, selectionOf, type PlanInput } from '../plan'
import { targetOf } from '../targets'
import type { ChainsFile, LoadedRelease, Plan, Status } from '../types'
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

const nonceOn = (chain: LocalChain): Promise<number> =>
  createPublicClient({ transport: http(chain.url) }).getTransactionCount({
    address: DEPLOYER,
  })

describeE2e('deploy on local chains', () => {
  const built = release(checkout(), '1.0.0')

  it('deploys every instance where the release lists it, then plans only verification', () => {
    return Promise.all([startChain('10'), startChain('11')]).then((chains) => {
      const input = inputOf(built, chains)

      return makePlan(input).then((plan) => {
        expect(plan.approvable).toBe(true)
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
          .then((code) => expect(code ?? '0x').toBe('0x'))
      })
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
        const zeroMailbox = chainsFile(built, chains, {
          '10': {
            HyperProver: {
              mailbox: '0x0000000000000000000000000000000000000000',
            },
          },
        })

        return makePlan(inputOf(built, chains, zeroMailbox)).then((plan) => {
          const chain10 = plan.chains['10']

          expect(plan.approvable).toBe(false)
          expect(statuses(plan)['10']).toEqual({
            Portal: 'New',
            HyperProver: 'Unsupported',
            AggregatorProver: 'Unsupported',
          })
          expect(chain10.instances[1].reason).toBe(
            'the deployment reverts: Error(no mailbox)',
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
