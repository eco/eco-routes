/**
 * Local chains and releases for the deployer's end-to-end tests: anvil
 * chains with CreateX at its canonical address, and releases built from the
 * release pipeline's fixture project with a deployer whose key anvil knows.
 */
import type { ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  createPublicClient,
  createTestClient,
  http,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { buildRelease } from '../../release/build'
import { CREATEX } from '../../release/derive'
import { loadRelease } from '../release'
import { startAnvil } from '../replay'
import type { ChainSettings, ChainsFile, LoadedRelease } from '../types'

/** anvil's first default account */
export const DEPLOYER_KEY: Hex =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
export const DEPLOYER: Address = privateKeyToAccount(DEPLOYER_KEY).address

const FIXTURE = path.join(
  __dirname,
  '..',
  '..',
  'release',
  'tests',
  'fixtures',
  'project',
)
const CREATEX_CODE = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'createx.hex'), 'utf8')
  .trim() as Hex

/** Gates the tests that need anvil 1.x (the release pipeline's Foundry pin) */
export const describeE2e =
  process.env.DEPLOYER_E2E === '1' ? describe : describe.skip

const scratch: string[] = []

export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  scratch.push(dir)

  return dir
}

export function removeScratch(): void {
  scratch
    .splice(0)
    .forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }))
}

/**
 * The fixture project, changed to look like production where it matters: the
 * Portal creates its Vault and Executor, HyperProver's Solana peer is fixed,
 * and HyperProver refuses a zero mailbox, so a bad input reverts.
 */
export function checkout(edit?: (root: string) => void): string {
  const root = tempDir('deployer-release-')
  const replace = (file: string, from: string, to: string): void => {
    const target = path.join(root, file)
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace(from, to))
  }

  fs.cpSync(FIXTURE, root, { recursive: true })
  replace(
    'contracts/Portal.sol',
    'import {IPortal} from "./IPortal.sol";',
    'import {IPortal} from "./IPortal.sol";\nimport {Executor} from "./Executor.sol";\nimport {Vault} from "./vault/Vault.sol";',
  )
  replace(
    'contracts/Portal.sol',
    'NATIVE_ERC20 = nativeErc20;',
    'NATIVE_ERC20 = nativeErc20;\n        new Vault();\n        new Executor();',
  )
  replace(
    'contracts/HyperProver.sol',
    'MAILBOX = mailbox;',
    'require(mailbox != address(0), "no mailbox");\n        MAILBOX = mailbox;',
  )
  replace(
    'release/instances.json',
    '"$solana_hyper_prover"',
    '"0x4f65633ed6e413e5c931d342e0f43bb55d060b3d415f0127712c574ded9d07b4"',
  )
  edit?.(root)

  return root
}

/** Builds a release of `root` and returns its asset directory */
export function release(
  root: string,
  version: string,
  previous?: LoadedRelease,
): LoadedRelease {
  buildRelease({
    rootDir: root,
    version,
    commit: '1111111111111111111111111111111111111111',
    deployer: DEPLOYER,
    previous: previous?.addresses,
    prefix: 'e',
  })

  return loadRelease(path.join(root, 'dist'))
}

export interface LocalChain {
  chainId: string
  url: string
  genesisHash: Hex
}

const processes: ChildProcess[] = []

export function stopChains(): void {
  processes.splice(0).forEach((child) => child.kill())
}

/** An anvil chain with CreateX deployed, ready for requests; `args` go to anvil */
export function startChain(
  chainId: string,
  withCreatex = true,
  args: string[] = [],
): Promise<LocalChain> {
  return startAnvil(['--chain-id', chainId, ...args]).then(({ child, url }) => {
    const client = createPublicClient({ transport: http(url) })

    processes.push(child)

    return (
      withCreatex
        ? createTestClient({ mode: 'anvil', transport: http(url) }).setCode({
            address: CREATEX.address,
            bytecode: CREATEX_CODE,
          })
        : Promise.resolve()
    )
      .then(() => client.getBlock({ blockNumber: 0n }))
      .then(({ hash }) => ({ chainId, url, genesisHash: hash }))
  })
}

/** A chain file for local chains; every chain lists what the release hosts there */
export function chainsFile(
  release: LoadedRelease,
  chains: LocalChain[],
  inputs: Record<string, Record<string, Record<string, Address>>> = {},
): ChainsFile {
  return {
    schema: 1,
    production: Object.fromEntries(
      chains.map(({ chainId, genesisHash }) => [
        chainId,
        {
          name: release.topology[chainId].name,
          genesisHash,
          rpc: { provider: 'public', url: 'https://rpc.invalid' },
          confirmations: 1,
          receiptTimeoutSeconds: 3,
          gas: {
            maxFeePerGasGwei: 50,
            maxPriorityFeePerGasGwei: 1,
            limitMultiplierPercent: 130,
          },
          explorers: [],
          contracts: Object.fromEntries(
            release.topology[chainId].instances.map((name) => [
              name,
              inputs[chainId]?.[name] ??
                (name === 'HyperProver'
                  ? { mailbox: '0x00000000000000000000000000000000000000aa' }
                  : {}),
            ]),
          ),
        } satisfies ChainSettings,
      ]),
    ),
  }
}

/** The environment that points the deployer at the local chains */
export function rpcEnv(chains: LocalChain[]): typeof process.env {
  return Object.fromEntries(
    chains.map(({ chainId, url }) => [`DEPLOYER_RPC_${chainId}`, url]),
  )
}
