/**
 * `apply` (plan §4.7.5): deploy an approved plan, chain by chain, one
 * transaction per instance. Each transaction is signed once and recorded
 * before it is broadcast; a transport error re-sends the same bytes; a send
 * without a receipt in time stops its chain with an unknown outcome. A
 * stopped chain does not stop the others.
 */
import * as fs from 'fs'
import {
  isHex,
  keccak256,
  parseGwei,
  type Address,
  type Hex,
  type PrivateKeyAccount,
  type PublicClient,
  type TransactionReceipt,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { TRON_CHAIN_ID } from '../release/config'
import { rpcUrl } from './chains'
import { gasLimit } from './plan'
import { describeError, redact } from './redact'
import { read, readClient } from './rpc'
import { applyTron } from './tron'
import type {
  ChainPlan,
  ChainRecord,
  ChainSettings,
  GasSettings,
  InstancePlan,
  LoadedRelease,
  Plan,
} from './types'

/**
 * Sends signed bytes. Throws a `TransportError` when no response came back,
 * a `RejectedError` when the node answered with a JSON-RPC error; anything
 * else leaves open whether the bytes reached the network.
 */
export type Broadcast = (url: string, raw: Hex) => Promise<Hex>

export class TransportError extends Error {}

/** The node refused this broadcast attempt */
export class RejectedError extends Error {}

export interface ApplyContext {
  release: LoadedRelease
  settings: Record<string, ChainSettings>
  privateKey: Hex
  /** Where the run record is written after every change */
  recordFile: string
  env?: typeof process.env
  broadcast?: Broadcast
  /** Milliseconds between receipt polls */
  pollMs?: number
}

const SEND_ATTEMPTS = 5

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** eth_sendRawTransaction; a network failure, unlike a node's answer, may be retried */
export const broadcastRaw: Broadcast = (url, raw) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_sendRawTransaction',
      params: [raw],
    }),
  })
    .catch((error) => {
      throw new TransportError(describeError(error))
    })
    .then((response) => {
      if (response.status === 429 || response.status >= 500) {
        throw new TransportError(`HTTP ${response.status}`)
      }

      return response.json().catch(() => {
        throw new Error(`HTTP ${response.status} without a JSON-RPC answer`)
      })
    })
    .then(answerOf)

/**
 * A node's answer to eth_sendRawTransaction. Only a JSON-RPC error proves the
 * bytes were refused; any other body (a gateway's, a proxy's) proves nothing.
 */
function answerOf(body: unknown): Hex {
  if (
    typeof body !== 'object' ||
    body === null ||
    !(
      'jsonrpc' in body &&
      body.jsonrpc === '2.0' &&
      'id' in body &&
      body.id === 1
    )
  ) {
    throw new Error('the answer is not a JSON-RPC response')
  }

  if (
    'error' in body &&
    !('result' in body) &&
    typeof body.error === 'object' &&
    body.error !== null &&
    'code' in body.error &&
    Number.isInteger(body.error.code) &&
    'message' in body.error &&
    typeof body.error.message === 'string'
  ) {
    throw new RejectedError(body.error.message)
  }

  if (
    'result' in body &&
    !('error' in body) &&
    typeof body.result === 'string' &&
    body.result.length === 66 &&
    isHex(body.result)
  ) {
    return body.result
  }

  throw new Error('the JSON-RPC answer has no valid result or error')
}

/** The signer must be the deployer every address of the release was derived for */
export function signerOf(
  privateKey: Hex,
  release: LoadedRelease,
): PrivateKeyAccount {
  const account = privateKeyToAccount(privateKey)

  if (
    account.address.toLowerCase() !== release.manifest.deployer.toLowerCase()
  ) {
    throw new Error(
      `the key signs for ${account.address}, not the release's deployer ${release.manifest.deployer}`,
    )
  }

  return account
}

/** The gate: deploy only what was approved, and only a plan that can be */
export function assertApproved(plan: Plan, approved: string): void {
  if (!plan.approvable) {
    throw new Error('the plan has problems; nothing was sent')
  }

  if (plan.combinedHash !== approved) {
    throw new Error(
      'a chain or an input changed since the plan was approved; dispatch again',
    )
  }
}

/** The chain's code and the replay's slots equal what the plan expects */
function isDeployed(
  client: PublicClient,
  instance: InstancePlan,
  blockTag: 'latest' = 'latest',
): Promise<boolean> {
  const slots = Object.entries(instance.expected.slots)

  return Promise.all([
    read('code', () => client.getCode({ address: instance.address, blockTag })),
    ...slots.map(([slot]) =>
      read('storage', () =>
        client.getStorageAt({
          address: instance.address,
          slot: slot as Hex,
          blockTag,
        }),
      ),
    ),
    ...instance.created.map(({ address }) =>
      read('code', () => client.getCode({ address, blockTag })),
    ),
  ]).then(([code, ...rest]) => {
    const stored = rest.slice(0, slots.length)
    const created = rest.slice(slots.length)

    return (
      keccak256(code ?? '0x') === instance.expected.runtimeCodeHash &&
      slots.every(([, value], index) => stored[index] === value) &&
      instance.created.every(
        ({ runtimeCodeHash }, index) =>
          keccak256(created[index] ?? '0x') === runtimeCodeHash,
      )
    )
  })
}

type Send = ChainRecord['sends'][number]

/** Thrown to stop one chain; `outcome` is what the record says about it */
class ChainStop extends Error {
  constructor(
    readonly outcome: 'stopped' | 'unknown',
    message: string,
  ) {
    super(message)
  }
}

interface EvmApply {
  chain: ChainPlan
  settings: ChainSettings
  client: PublicClient
  url: string
  account: PrivateKeyAccount
  record: ChainRecord
  save: () => void
  broadcast: Broadcast
  pollMs: number
  /** The factory call data of each instance, from the release's targets */
  callData: Record<string, Hex>
}

/**
 * Retries the same signed bytes after transport failure. A later refusal
 * cannot tell us whether an earlier attempt landed, but a receipt can.
 */
function broadcastOnce(
  run: EvmApply,
  raw: Hex,
  hash: Hex,
  attempt = 1,
): Promise<void> {
  return run
    .broadcast(run.url, raw)
    .then(() => undefined)
    .catch((error) => {
      if (error instanceof TransportError && attempt < SEND_ATTEMPTS) {
        return sleep(run.pollMs * attempt).then(() =>
          broadcastOnce(run, raw, hash, attempt + 1),
        )
      }

      const message = describeError(error)
      const rejected = error instanceof RejectedError
      const nonceUsed = rejected && /nonce too low/i.test(message)

      if (rejected && /already known/i.test(message)) return undefined

      if (attempt === 1 && rejected && !nonceUsed) {
        throw new ChainStop('stopped', `rejected before sending: ${message}`)
      }

      const unknown = new ChainStop(
        'unknown',
        `no conclusive answer after ${attempt} sends: ${message}`,
      )

      if (attempt === 1 && !nonceUsed) throw unknown

      return read('receipt', () => run.client.getTransactionReceipt({ hash }))
        .then(() => undefined)
        .catch(() => {
          throw unknown
        })
    })
}

/** What waiting for confirmations needs of a chain */
export interface ConfirmationWait {
  latestBlock: () => Promise<bigint>
  receipt: (
    hash: Hex,
  ) => Promise<
    Pick<
      TransactionReceipt,
      'transactionHash' | 'blockNumber' | 'blockHash' | 'status'
    >
  >
  canonicalBlockHash: (block: bigint) => Promise<Hex | null>
  confirmations: number
  stallMs: number
  pollMs: number
}

/** Only a new high tip with a current canonical receipt extends the wait. */
export async function confirmed(
  wait: ConfirmationWait,
  hash: Hex,
): Promise<'success' | 'reverted'> {
  const confirmations = BigInt(wait.confirmations)
  let deadline = Date.now() + wait.stallMs
  let highest = -1n
  let reason = 'no canonical receipt'

  while (Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | number | undefined
    try {
      const sample = await Promise.race([
        new Promise<undefined>((resolve) => {
          timer = setTimeout(resolve, deadline - Date.now())
        }),
        read('block number', wait.latestBlock).then(async (latest) => {
          if (Date.now() >= deadline) return undefined

          const receipt = await read('receipt', () => wait.receipt(hash))
          if (Date.now() >= deadline) return undefined

          if (receipt.transactionHash.toLowerCase() !== hash.toLowerCase()) {
            throw new Error('receipt is for a different transaction')
          }
          if (latest < receipt.blockNumber) {
            throw new Error(
              `tip ${latest} is behind receipt block ${receipt.blockNumber}`,
            )
          }
          const canonical = await read('canonical block', () =>
            wait.canonicalBlockHash(receipt.blockNumber),
          )
          if (
            !canonical ||
            canonical.toLowerCase() !== receipt.blockHash.toLowerCase()
          ) {
            throw new Error(
              `receipt block ${receipt.blockNumber} is not canonical`,
            )
          }
          if (receipt.status !== 'success' && receipt.status !== 'reverted') {
            throw new Error('invalid receipt status')
          }

          return { latest, receipt }
        }),
      ])
      const now = Date.now()
      if (!sample || now >= deadline) break

      const { latest, receipt } = sample
      if (latest - receipt.blockNumber + 1n >= confirmations) {
        return receipt.status
      }

      reason = `receipt in block ${receipt.blockNumber}, tip ${latest}, need ${wait.confirmations} confirmations`
      if (latest > highest) {
        highest = latest
        deadline = now + wait.stallMs
      }
    } catch (error) {
      reason = describeError(error)
    } finally {
      clearTimeout(timer)
    }

    const remaining = deadline - Date.now()
    if (remaining > 0) await sleep(Math.min(wait.pollMs, remaining))
  }

  throw new ChainStop(
    'unknown',
    `confirmation timed out for ${hash}: ${reason}`,
  )
}

function updateSend(run: EvmApply, send: Send, status: Send['status']): void {
  send.status = status
  run.save()
}

/** Steps 1–8 of plan §4.7.5 for one instance */
function deployInstance(run: EvmApply, instance: InstancePlan): Promise<void> {
  const { client, account, settings, chain } = run
  const gas = settings.gas

  if (!gas)
    return Promise.reject(
      new ChainStop('stopped', 'the chain has no gas settings'),
    )

  return isDeployed(client, instance)
    .then((isLive) => {
      if (isLive) return 'live' as const

      return read('code', () =>
        client.getCode({ address: instance.address }),
      ).then((code) => {
        if (code && code !== '0x') {
          throw new ChainStop(
            'stopped',
            `${instance.instance}: other code appeared at ${instance.address}`,
          )
        }

        return 'new' as const
      })
    })
    .then((state) => {
      if (state === 'live') return undefined

      return Promise.all([
        read('nonce', () =>
          client.getTransactionCount({
            address: account.address,
            blockTag: 'latest',
          }),
        ),
        read('nonce', () =>
          client.getTransactionCount({
            address: account.address,
            blockTag: 'pending',
          }),
        ),
        client
          .call({
            account: account.address,
            to: chain.factory.address,
            data: callDataOf(instance, run),
          })
          .catch((error) => {
            throw new ChainStop(
              'stopped',
              `${instance.instance}: the factory call reverts: ${describeError(error)}`,
            )
          }),
      ]).then(([latest, pending, result]) => {
        if (latest !== pending) {
          throw new ChainStop(
            'stopped',
            'the deployer has a pending transaction',
          )
        }

        if (
          !result.data ||
          !result.data
            .toLowerCase()
            .endsWith(instance.address.slice(2).toLowerCase())
        ) {
          throw new ChainStop(
            'stopped',
            `${instance.instance}: the factory call would not create ${instance.address}`,
          )
        }

        return sign(run, instance, latest, gas)
      })
    })
}

/** The factory call data the plan's replay sent, rebuilt from the release */
function callDataOf(instance: InstancePlan, run: EvmApply): Hex {
  const data = run.callData[instance.instance]
  if (!data)
    throw new ChainStop('stopped', `${instance.instance}: no factory call`)

  return data
}

function sign(
  run: EvmApply,
  instance: InstancePlan,
  nonce: number,
  gas: GasSettings,
): Promise<void> {
  const { account, settings, chain } = run
  const maxFeePerGas = parseGwei(String(gas.maxFeePerGasGwei))
  const priority = parseGwei(String(gas.maxPriorityFeePerGasGwei))
  const replayed = BigInt(instance.gasUsed)
  const padded = gasLimit(replayed, gas.limitMultiplierPercent)

  // The padding never takes a deployment the replay fit into a block past the block's limit
  return read('block', () => run.client.getBlock())
    .then((block) => {
      if (block.gasLimit < replayed) {
        throw new ChainStop(
          'stopped',
          `${instance.instance}: the latest block gas limit is below the replayed gas use`,
        )
      }

      return account.signTransaction({
        type: 'eip1559',
        chainId: Number(chain.chainId),
        nonce,
        to: chain.factory.address,
        data: callDataOf(instance, run),
        gas: padded < block.gasLimit ? padded : block.gasLimit,
        maxFeePerGas,
        maxPriorityFeePerGas: priority < maxFeePerGas ? priority : maxFeePerGas,
      })
    })
    .then((raw) => {
      const hash = keccak256(raw)
      const send: Send = {
        instance: instance.instance,
        nonce: String(nonce),
        transactionHash: hash,
        status: 'signed',
      }

      run.record.sends.push(send)
      run.save()

      return broadcastOnce(run, raw, hash)
        .then(() => updateSend(run, send, 'sent'))
        .catch((error) => {
          if (error instanceof ChainStop) {
            updateSend(
              run,
              send,
              error.outcome === 'unknown' ? 'unknown' : 'failed',
            )
          }

          throw error
        })
        .then(() => {
          // Once sent, inconclusive confirmation or read-back never triggers another send.
          return confirmed(
            {
              latestBlock: () => run.client.getBlockNumber(),
              receipt: (hash) => run.client.getTransactionReceipt({ hash }),
              canonicalBlockHash: (blockNumber) =>
                run.client.getBlock({ blockNumber }).then(({ hash }) => hash),
              confirmations: settings.confirmations,
              stallMs: settings.receiptTimeoutSeconds * 1000,
              pollMs: run.pollMs,
            },
            hash,
          )
            .then<boolean | 'reverted'>((status) =>
              status === 'reverted' ? status : isDeployed(run.client, instance),
            )
            .catch((error) => {
              updateSend(run, send, 'unknown')
              throw error instanceof ChainStop
                ? error
                : new ChainStop(
                    'unknown',
                    `${instance.instance}: sent ${hash}, then ${describeError(error)}`,
                  )
            })
            .then((isLive) => {
              if (isLive === 'reverted') {
                updateSend(run, send, 'failed')
                throw new ChainStop(
                  'stopped',
                  `${instance.instance}: the deployment reverted in ${hash}`,
                )
              }

              if (!isLive) {
                updateSend(run, send, 'failed')
                throw new ChainStop(
                  'stopped',
                  `${instance.instance}: the deployed code or state differs from the plan`,
                )
              }

              updateSend(run, send, 'confirmed')
            })
        })
    })
}

/** Deploys every `Deploy` action of one EVM chain in plan order; stops at the first failure */
function applyEvmChain(run: EvmApply): Promise<ChainRecord> {
  return run.chain.instances
    .filter(({ actions }) => actions.includes('Deploy'))
    .reduce<Promise<void>>(
      (previous, instance) =>
        previous.then(() => deployInstance(run, instance)),
      Promise.resolve(),
    )
    .then(() => {
      run.record.outcome = 'done'
      run.save()

      return run.record
    })
    .catch((error) => {
      run.record.outcome =
        error instanceof ChainStop ? error.outcome : 'stopped'
      run.record.reason = describeError(error)
      run.save()

      return run.record
    })
}

/**
 * Applies an approved plan. `callData` holds each chain's factory call per
 * instance, from the same targets the plan replayed.
 */
export function applyPlan(
  plan: Plan,
  callData: Record<string, Record<string, Hex>>,
  context: ApplyContext,
): Promise<ChainRecord[]> {
  const account = signerOf(context.privateKey, context.release)
  const records: ChainRecord[] = []
  const save = (): void =>
    fs.writeFileSync(
      context.recordFile,
      `${JSON.stringify(
        records,
        (_key, value: unknown) =>
          typeof value === 'string' ? redact(value, context.env) : value,
        2,
      )}\n`,
    )

  return plan.selection.chains
    .reduce<Promise<void>>(
      (previous, chainId) =>
        previous.then(() => {
          const chain = plan.chains[chainId]
          const settings = context.settings[chainId]
          const record: ChainRecord = {
            chainId,
            outcome: 'skipped',
            sends: [],
            verification: {},
          }
          const url = rpcUrl(chainId, settings, context.env)

          records.push(record)
          save()

          const applied =
            chainId === TRON_CHAIN_ID
              ? applyTron(chain, {
                  chainId,
                  settings,
                  release: context.release,
                  instances: chain.instances.map(({ instance }) => instance),
                  deployer: account.address as Address,
                  url,
                  privateKey: context.privateKey,
                  record: (update) => {
                    Object.assign(record, update)
                    save()
                  },
                })
              : applyEvmChain({
                  chain,
                  settings,
                  client: readClient(url),
                  url,
                  account,
                  record,
                  save,
                  broadcast: context.broadcast ?? broadcastRaw,
                  pollMs: context.pollMs ?? 2000,
                  callData: callData[chainId] ?? {},
                })

          return applied.then((result) => {
            Object.assign(record, result)
            save()
          })
        }),
      Promise.resolve(),
    )
    .then(() => records)
}

export const isClean = (records: ChainRecord[]): boolean =>
  records.every(({ outcome }) => outcome === 'done')
