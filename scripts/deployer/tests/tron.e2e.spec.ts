/**
 * planTron → applyTron → liveTron against a local Tron node (tronbox/tre),
 * with the real compiled contracts and mainnet's Create2Factory_Tron code
 * (deployed to the local node first). Opt-in: TRON_E2E=1, docker, and forge
 * build output in TRON_E2E_ARTIFACTS (default ./out). Starts its own
 * container on port 9090 and stops it afterwards.
 */
import { execFileSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { TronWeb } from 'tronweb'
import { keccak256, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { applyTron, liveTron, planTron, type TronContext } from '../tron'
import type { Artifact, ChainSettings } from '../types'
import factory from './fixtures/tron/factory.json'
import { tronRelease } from './fixtures/tron/release'

const URL = 'http://127.0.0.1:9090'
const CONTAINER = `tron-deployer-e2e-${process.pid}`
const ARTIFACTS =
  process.env.TRON_E2E_ARTIFACTS ?? path.join(__dirname, '../../../out')
const run = process.env.TRON_E2E === '1' ? describe : describe.skip

const post = <T>(route: string, body: unknown): Promise<T> =>
  fetch(`${URL}/wallet/${route}`, {
    method: 'POST',
    body: JSON.stringify(body),
  }).then((response) => response.json() as Promise<T>)

function artifact(source: string, name: string): Artifact {
  return JSON.parse(
    fs.readFileSync(
      path.join(ARTIFACTS, `${source}.sol`, `${name}.json`),
      'utf8',
    ),
  )
}

/** The node's first funded account; tronbox/tre generates fresh keys per container, shortly after it serves blocks */
function firstKey(attempts: number): Promise<string> {
  return fetch(`${URL}/admin/accounts`)
    .then((response) => response.text())
    .then(
      (text) =>
        text.split('Private Keys')[1]?.match(/\(0\) ([0-9a-f]{64})/)?.[1],
    )
    .then((key) => {
      if (key) return key

      if (attempts <= 1) throw new Error('tronbox/tre printed no private key')

      return new Promise((resolve) => setTimeout(resolve, 1000)).then(() =>
        firstKey(attempts - 1),
      )
    })
}

function untilReady(attempts: number): Promise<void> {
  return post<{ blockID?: string }>('getnowblock', {})
    .then((block) => {
      if (!block.blockID) throw new Error('no block yet')
    })
    .catch((error) => {
      if (attempts <= 1) throw error

      return new Promise((resolve) => setTimeout(resolve, 1000)).then(() =>
        untilReady(attempts - 1),
      )
    })
}

function deployFactory(key: string): Promise<Address> {
  const tronWeb = new TronWeb({ fullHost: URL, privateKey: key })

  return tronWeb.transactionBuilder
    .createSmartContract(
      {
        abi: factory.abi,
        bytecode: factory.bytecode,
        feeLimit: 1_000_000_000,
        userFeePercentage: 100,
        originEnergyLimit: 10_000_000,
      },
      tronWeb.defaultAddress.hex as string,
    )
    .then((transaction) => tronWeb.trx.sign(transaction))
    .then((signed) =>
      tronWeb.trx.sendRawTransaction(signed).then(() => signed.txID),
    )
    .then(function receipt(txID: string): Promise<Address> {
      return post<{ contract_address?: string }>('gettransactioninfobyid', {
        value: txID,
      }).then((info) =>
        info.contract_address
          ? (`0x${info.contract_address.slice(2)}` as Address)
          : new Promise((resolve) => setTimeout(resolve, 1000)).then(() =>
              receipt(txID),
            ),
      )
    })
}

run('Tron deployment on a local node', () => {
  const started = Date.now()

  beforeAll(() => {
    execFileSync('docker', [
      'run',
      '--rm',
      '-d',
      '--name',
      CONTAINER,
      '-p',
      '9090:9090',
      'tronbox/tre',
      'sh',
      '-c',
      // tronbox/tre builds transactions that expire after 12 h; mainnet's java-tron default is 60 s
      "sed -i 's/^trx.expiration.timeInMilliseconds = .*/trx.expiration.timeInMilliseconds = 60000/' FullNode/fullnode.conf && exec ./quickstart v2.0.0",
    ])

    return untilReady(90)
  }, 120_000)

  afterAll(() => {
    execFileSync('docker', ['stop', CONTAINER])
    console.log(`Tron e2e took ${Math.round((Date.now() - started) / 1000)}s`)
  })

  it('deploys the Tron instances through the factory and finds them Live', async () => {
    const key = await firstKey(60)
    const factoryAddress = await deployFactory(key)
    const genesis = await post<{ blockID: string }>('getblockbynum', { num: 0 })
    const chainId = BigInt(`0x${genesis.blockID.slice(-8)}`).toString()
    const deployer = privateKeyToAccount(`0x${key}`).address
    const factoryCode = await post<{ runtimecode: string }>('getcontractinfo', {
      value: `41${factoryAddress.slice(2)}`,
    })
    const release = tronRelease({
      dir: fs.mkdtempSync(path.join(os.tmpdir(), 'tron-e2e-')),
      chainId,
      factory: {
        address: factoryAddress,
        runtimeCodeHash: keccak256(`0x${factoryCode.runtimecode}`),
      },
      deployer,
      instances: {
        PortalTron: {
          contract: 'contracts/PortalTron.sol:PortalTron',
          tvm: true,
          args: { nativeErc20: '0x0000000000000000000000000000000000000000' },
        },
        LocalProverTron: {
          contract: 'contracts/prover/LocalProverTron.sol:LocalProverTron',
          tvm: true,
          args: { portal: '@PortalTron' },
        },
        HyperProverTron: {
          contract: 'contracts/prover/HyperProver.sol:HyperProver',
          tvm: true,
          args: {
            mailbox: '0x6d5bee57a58e282150c236ed8985550492a69788',
            portal: '@PortalTron',
            provers: [`0x${'ec'.repeat(32)}`],
            domainConfig: [
              { domain: 1, chainId: 1 },
              { domain: 10, chainId: 10 },
            ],
          },
        },
        AggregatorProverTron: {
          contract: 'contracts/prover/AggregatorProver.sol:AggregatorProver',
          tvm: true,
          args: { members: ['@HyperProverTron', '@LocalProverTron'] },
        },
      },
      artifacts: {
        'contracts/PortalTron.sol:PortalTron': artifact(
          'PortalTron',
          'PortalTron',
        ),
        'contracts/prover/LocalProverTron.sol:LocalProverTron': artifact(
          'LocalProverTron',
          'LocalProverTron',
        ),
        'contracts/prover/HyperProver.sol:HyperProver': artifact(
          'HyperProver',
          'HyperProver',
        ),
        'contracts/prover/AggregatorProver.sol:AggregatorProver': artifact(
          'AggregatorProver',
          'AggregatorProver',
        ),
        // Tells PortalTron's Executor from its VaultTron
        'contracts/Portal.sol:Portal': artifact('Portal', 'Portal'),
      },
      proxyCreationCode: artifact('Proxy', 'Proxy').bytecode.object,
    })
    const settings: ChainSettings = {
      name: 'Tron (tronbox/tre)',
      genesisHash: `0x${genesis.blockID}`,
      rpc: { provider: 'public', url: URL },
      // tronbox/tre makes a block only when a transaction arrives
      confirmations: 0,
      receiptTimeoutSeconds: 60,
      // The local node's maximum
      tron: { feeLimitSun: 1_000_000_000 },
      explorers: [],
      contracts: {},
    }
    const context: TronContext = {
      chainId,
      settings,
      release,
      instances: release.topology[chainId].instances,
      deployer,
      url: URL,
    }

    const plan = await planTron(context)

    expect(plan.problems).toEqual([])
    expect(plan.instances.map(({ status }) => status)).toEqual([
      'New',
      'New',
      'New',
      'New',
    ])

    const record = await applyTron(
      { ...plan, hash: '0x00' },
      {
        ...context,
        privateKey: `0x${key}` as Hex,
        record: () => undefined,
        pollMs: 1000,
      },
    )

    expect([record.outcome, record.reason]).toEqual(['done', undefined])
    expect(record.sends.map(({ status }) => status)).toEqual([
      'confirmed',
      'confirmed',
      'confirmed',
      'confirmed',
    ])

    const live = await liveTron({ ...plan, hash: '0x00' }, context)
    const [portal] = live.instances

    expect(
      live.instances.map(({ status, reason }) => [status, reason]),
    ).toEqual([
      ['Live', undefined],
      ['Live', undefined],
      ['Live', undefined],
      ['Live', undefined],
    ])
    expect(portal.created.map(({ contract }) => contract)).toEqual([
      'contracts/vault/VaultTron.sol:VaultTron',
      'contracts/Executor.sol:Executor',
    ])
    expect(live.instances.map(({ actions }) => actions)).toEqual([
      ['Verify'],
      ['Verify'],
      ['Verify'],
      ['Verify'],
    ])
  }, 280_000)
})
