/**
 * Fork replay (plan §4.7.3): fork the chain at the plan's pinned block with
 * anvil, act as the deployer, clear anything at the instance's address, and
 * send the exact deployment transaction. The code and the storage it leaves
 * are what the chain must hold for the instance to be `Live`, and what a
 * deployment must produce.
 */
import { spawn, type ChildProcess } from 'child_process'
import { createServer as createHttpServer } from 'http'
import {
  concat,
  createPublicClient,
  createTestClient,
  decodeErrorResult,
  getAddress,
  http,
  keccak256,
  parseEther,
  slice,
  toHex,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { CREATE3_PROXY_INIT_CODE_HASH, guardedSalt } from '../release/derive'
import { describeError } from './redact'
import { request } from './rpc'
import type { Target } from './targets'

export interface ReplayResult {
  /** The revert, decoded where the contract's ABI knows it */
  revert?: string
  runtimeCodeHash: Hex
  /** Slot → value the constructor changed at the instance's address */
  slots: Record<Hex, Hex>
  /** Other contracts' storage the constructor changed */
  external: Record<Address, Record<Hex, Hex>>
  gasUsed: bigint
  /** Runtime code hash of each contract the constructor created */
  created: Record<Address, Hex>
}

/** How long anvil may take to listen before the plan gives up on the chain */
const ANVIL_START_MS = 60_000

/**
 * Starts anvil on a port it picks itself, so concurrent chains and forks
 * cannot race for one, and resolves once it listens.
 */
export function startAnvil(
  args: string[],
): Promise<{ child: ChildProcess; url: string }> {
  const child = spawn('anvil', ['--port', '0', ...args], {
    stdio: ['ignore', 'pipe', 'ignore'],
  })

  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`anvil did not listen within ${ANVIL_START_MS / 1000}s`))
    }, ANVIL_START_MS)

    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`anvil exited with ${code}`))
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8')
      const listening = output.match(/Listening on (\S+)/)

      if (listening) {
        clearTimeout(timer)
        child.stdout?.removeAllListeners('data')
        child.stdout?.resume()
        resolve({ child, url: `http://${listening[1]}` })
      }
    })
  })
}

/** The CREATE3 proxy CreateX makes for `salt`; replaying a create3 instance needs it gone */
function create3Proxy(createx: Address, deployer: Address, salt: Hex): Address {
  return getAddress(
    slice(
      keccak256(
        concat([
          '0xff',
          createx,
          guardedSalt(deployer, salt),
          CREATE3_PROXY_INIT_CODE_HASH,
        ]),
      ),
      12,
    ),
  )
}

interface PrestateDiff {
  post: Record<string, { storage?: Record<Hex, Hex> }>
}

/**
 * A local HTTP relay to the chain's RPC. anvil forks the relay, so the RPC
 * URL (which may hold a key) never appears in anvil's arguments, a process
 * list, or anything anvil logs.
 */
function startRelay(rpc: string): Promise<{ url: string; close: () => void }> {
  const server = createHttpServer((incoming, outgoing) => {
    const chunks: Buffer[] = []

    incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
    incoming.on('end', () => {
      fetch(rpc, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.concat(chunks),
      })
        .then((response) =>
          response.text().then((body) => {
            outgoing.writeHead(response.status, {
              'content-type': 'application/json',
            })
            outgoing.end(body)
          }),
        )
        .catch(() => {
          outgoing.writeHead(502)
          outgoing.end()
        })
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => {
          server.closeAllConnections()
          server.close()
        },
      })
    })
  })
}

/** One anvil fork of one chain at one block */
export class Fork {
  private constructor(
    private readonly process: ChildProcess,
    private readonly relay: { close: () => void },
    readonly url: string,
  ) {}

  /** Forks `rpc` at `block`, through a local relay */
  static start(rpc: string, block: bigint): Promise<Fork> {
    return startRelay(rpc).then((relay) =>
      startAnvil([
        '--fork-url',
        relay.url,
        '--fork-block-number',
        block.toString(),
        '--no-storage-caching',
      ])
        .then(({ child, url }) => new Fork(child, relay, url))
        .catch((error) => {
          relay.close()
          throw new Error(`anvil fork did not start: ${describeError(error)}`)
        }),
    )
  }

  stop(): void {
    this.process.kill()
    this.relay.close()
  }

  /**
   * Replays `target` from `deployer`. `occupied` lists addresses that must be
   * empty first: the instance's own, its CREATE3 proxy, and what it creates.
   */
  replay(target: Target, deployer: Address, abi: Abi): Promise<ReplayResult> {
    const client = createTestClient({
      mode: 'anvil',
      transport: http(this.url),
    })
    const publicClient = createPublicClient({ transport: http(this.url) })
    const { record } = target
    const occupied = [
      record.address,
      ...(record.kind === 'create3'
        ? [create3Proxy(target.call.to, deployer, record.salt)]
        : []),
      ...target.created.map(({ address }) => address),
    ]

    return Promise.all(
      occupied.flatMap((address) => [
        client.setCode({ address, bytecode: '0x' }),
        client.setNonce({ address, nonce: 0 }),
      ]),
    )
      .then(() => client.impersonateAccount({ address: deployer }))
      .then(() =>
        client.setBalance({ address: deployer, value: parseEther('1000000') }),
      )
      .then(() =>
        publicClient
          .call({ account: deployer, ...target.call })
          .then(() => undefined)
          .catch(() => this.revertOf(target, deployer, abi)),
      )
      .then((revert) =>
        revert === undefined
          ? this.send(publicClient, target, deployer)
          : {
              revert,
              runtimeCodeHash: keccak256('0x'),
              slots: {},
              external: {},
              gasUsed: 0n,
              created: {},
            },
      )
  }

  /**
   * Why the deployment reverts. CreateX hides a constructor's revert, so the
   * init code runs once more as a plain creation to surface it.
   */
  private revertOf(
    target: Target,
    deployer: Address,
    abi: Abi,
  ): Promise<string> {
    const publicClient = createPublicClient({ transport: http(this.url) })

    return publicClient
      .call({ account: deployer, data: target.initCode })
      .then(() => 'the factory call reverts, the constructor alone does not')
      .catch((error) => {
        const data: Hex | undefined = error?.walk?.(
          (cause: { data?: unknown }) => typeof cause?.data === 'string',
        )?.data

        if (!data || data === '0x') return describeError(error)

        try {
          const decoded = decodeErrorResult({ abi, data })
          return `${decoded.errorName}(${(decoded.args ?? []).join(', ')})`
        } catch {
          return `revert ${data}`
        }
      })
  }

  private send(
    publicClient: PublicClient,
    target: Target,
    deployer: Address,
  ): Promise<ReplayResult> {
    const { address } = target.record

    // No gas limit: the fork estimates it within the pinned block's gas limit,
    // so a small-block chain (HyperEVM) replays what fits it
    return (
      request<Hex>(this.url, 'eth_sendTransaction', [
        { from: deployer, to: target.call.to, data: target.call.data },
      ])
        // Trace only once mined: anvil hands a trace of a transaction it does
        // not hold yet to the forked RPC, which knows nothing of it
        .then((hash) =>
          publicClient.waitForTransactionReceipt({ hash }).then((receipt) =>
            request<PrestateDiff | null>(this.url, 'debug_traceTransaction', [
              hash,
              { tracer: 'prestateTracer', tracerConfig: { diffMode: true } },
            ]).then((diff) => {
              if (!diff?.post) {
                throw new Error(`the fork returned no state diff for ${hash}`)
              }

              return [receipt, diff] as const
            }),
          ),
        )
        .then(([receipt, diff]) =>
          Promise.all([
            publicClient.getCode({ address }),
            ...target.created.map((created) =>
              publicClient.getCode({ address: created.address }),
            ),
          ]).then(([code, ...createdCodes]) =>
            summarize(receipt.status, receipt.gasUsed, diff, {
              address,
              code: code ?? '0x',
              created: target.created.map(({ address: at }, index) => [
                at,
                createdCodes[index] ?? '0x',
              ]),
              ignored: [deployer, target.call.to],
            }),
          ),
        )
    )
  }
}

function summarize(
  status: 'success' | 'reverted',
  gasUsed: bigint,
  diff: PrestateDiff,
  at: {
    address: Address
    code: Hex
    created: [Address, Hex][]
    ignored: Address[]
  },
): ReplayResult {
  const touched = Object.entries(diff.post).map(
    ([address, state]) => [getAddress(address), state.storage ?? {}] as const,
  )
  const own = touched.find(([address]) => address === at.address)?.[1] ?? {}
  const skipped = new Set([
    at.address,
    ...at.ignored.map((address) => getAddress(address)),
    ...at.created.map(([address]) => address),
  ])

  return {
    ...(status === 'reverted' && { revert: 'the deployment reverted' }),
    runtimeCodeHash: keccak256(at.code),
    slots: sortedSlots(own),
    external: Object.fromEntries(
      touched
        .filter(
          ([address, storage]) =>
            !skipped.has(address) && Object.keys(storage).length > 0,
        )
        .map(([address, storage]) => [address, sortedSlots(storage)]),
    ),
    gasUsed,
    created: Object.fromEntries(
      at.created.map(([address, code]) => [address, keccak256(code)]),
    ),
  }
}

/** Slots with lowercase 32-byte keys and values, in key order, so they hash stably */
function sortedSlots(storage: Record<Hex, Hex>): Record<Hex, Hex> {
  return Object.fromEntries(
    Object.entries(storage)
      .map(([slot, value]) => [
        toHex(BigInt(slot), { size: 32 }),
        toHex(BigInt(value), { size: 32 }),
      ])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  )
}
