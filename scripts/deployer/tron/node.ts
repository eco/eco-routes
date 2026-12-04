/**
 * The Tron full node's HTTP wallet API, the only Tron interface the deployer
 * uses: TronGrid, Alchemy and a local node all serve it at their base URL,
 * while their JSON-RPC paths differ. Addresses go in and out as 0x-hex EVM
 * addresses; the node sees them with Tron's 0x41 prefix.
 *
 * No error carries the URL: a transport failure becomes `TronTransportError`
 * with a generic message, and a node's own error text is redacted.
 */
import { hexToString, isHex, type Address, type Hex } from 'viem'
import { describeError, redact } from '../redact'

/** The request never got a definite answer: the node may or may not have acted on it */
export class TronTransportError extends Error {}

export interface CallResult {
  ok: boolean
  /** The return data, or the revert data when `ok` is false */
  output: Hex
  energyUsed: bigint
  /** The node's reason when the call failed */
  message?: string
}

export interface TronTransaction {
  txID: string
  raw_data: {
    contract: {
      type: string
      Permission_id?: number
      parameter: { value: Record<string, unknown> }
    }[]
    expiration: number
    data?: string
    fee_limit?: number
  } & Record<string, unknown>
  raw_data_hex: string
  signature?: string[]
  visible?: boolean
}

/** A broadcast's answer: accepted, or the node's error code and message */
export type BroadcastResult =
  { accepted: true } | { accepted: false; code: string; message: string }

export interface TransactionInfo {
  blockNumber: bigint
  /** `SUCCESS` when the deployment ran to completion */
  result: string
  message?: string
  energyUsed: bigint
}

export interface TronNode {
  /** Block 0's ID, the chain's genesis hash */
  genesisHash(): Promise<Hex>
  blockNumber(): Promise<bigint>
  /** Runtime code at the address, `0x` when there is none */
  code(address: Address): Promise<Hex>
  /** `getchainparameters`, by key; a key without a value is absent */
  parameters(): Promise<Record<string, number>>
  balance(address: Address): Promise<bigint>
  call(owner: Address, contract: Address, data: Hex): Promise<CallResult>
  /** The unsigned TriggerSmartContract transaction the node builds */
  trigger(
    owner: Address,
    contract: Address,
    data: Hex,
    feeLimit: number,
  ): Promise<TronTransaction>
  /** Sends exactly these bytes; the caller keeps them to send again */
  broadcast(signed: string): Promise<BroadcastResult>
  /** Undefined while the transaction is in no block */
  transactionInfo(txID: string): Promise<TransactionInfo | undefined>
}

/** 0x-hex EVM form → the node's 41-prefixed hex */
export const tronHex = (address: Address): string =>
  `41${address.slice(2).toLowerCase()}`

/** A node message: hex-encoded UTF-8 by convention, plain text otherwise */
function decodeMessage(message: unknown): string | undefined {
  if (typeof message !== 'string' || !message) return undefined

  const hex = `0x${message}`

  return redact(isHex(hex) ? hexToString(hex) : message)
}

const toHex = (value: unknown): Hex =>
  typeof value === 'string' && value ? (`0x${value}` as Hex) : '0x'

export function connectTron(
  url: string,
  fetchImpl: typeof fetch = fetch,
): TronNode {
  const base = url.replace(/\/+$/, '')

  function post<T>(path: string, body: unknown): Promise<T> {
    return fetchImpl(`${base}/wallet/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
      .catch((error) => {
        throw new TronTransportError(
          `${path}: the Tron node did not answer (${describeError(error)})`,
        )
      })
      .then((response) => {
        if (response.status === 429 || response.status >= 500) {
          throw new TronTransportError(
            `${path}: the Tron node answered HTTP ${response.status}`,
          )
        }

        if (!response.ok) {
          throw new Error(
            `${path}: the Tron node answered HTTP ${response.status}`,
          )
        }

        return response.json() as Promise<T & { Error?: string }>
      })
      .then((answer) => {
        if (answer.Error) throw new Error(`${path}: ${redact(answer.Error)}`)

        return answer
      })
  }

  return {
    genesisHash: () =>
      post<{ blockID?: string }>('getblockbynum', { num: 0 }).then(
        ({ blockID }) => {
          if (!blockID) throw new Error('getblockbynum: no block 0')

          return `0x${blockID}` as Hex
        },
      ),

    blockNumber: () =>
      post<{ block_header?: { raw_data?: { number?: number } } }>(
        'getnowblock',
        {},
      ).then((block) => BigInt(block.block_header?.raw_data?.number ?? 0)),

    code: (address) =>
      post<{ runtimecode?: string }>('getcontractinfo', {
        value: tronHex(address),
        visible: false,
      }).then(({ runtimecode }) => toHex(runtimecode)),

    parameters: () =>
      post<{ chainParameter?: { key: string; value?: number }[] }>(
        'getchainparameters',
        {},
      ).then(({ chainParameter }) =>
        Object.fromEntries(
          (chainParameter ?? [])
            .filter(({ value }) => value !== undefined)
            .map(({ key, value }) => [key, value as number]),
        ),
      ),

    balance: (address) =>
      post<{ balance?: number }>('getaccount', {
        address: tronHex(address),
        visible: false,
      }).then(({ balance }) => BigInt(balance ?? 0)),

    call: (owner, contract, data) =>
      post<{
        result?: { result?: boolean; code?: string; message?: string }
        constant_result?: string[]
        energy_used?: number
        transaction?: { ret?: { ret?: string }[] }
      }>('triggerconstantcontract', {
        owner_address: tronHex(owner),
        contract_address: tronHex(contract),
        data: data.slice(2),
        visible: false,
      }).then((answer) => {
        const failed =
          answer.result?.result !== true ||
          answer.transaction?.ret?.[0]?.ret === 'FAILED'

        return {
          ok: !failed,
          output: toHex(answer.constant_result?.[0]),
          energyUsed: BigInt(answer.energy_used ?? 0),
          message: failed
            ? (decodeMessage(answer.result?.message) ??
              answer.result?.code ??
              'the call failed')
            : undefined,
        }
      }),

    trigger: (owner, contract, data, feeLimit) =>
      post<{
        result?: { result?: boolean; code?: string; message?: string }
        transaction?: TronTransaction
      }>('triggersmartcontract', {
        owner_address: tronHex(owner),
        contract_address: tronHex(contract),
        data: data.slice(2),
        fee_limit: feeLimit,
        call_value: 0,
        visible: false,
      }).then(({ result, transaction }) => {
        if (result?.result !== true || !transaction) {
          throw new Error(
            `triggersmartcontract: ${decodeMessage(result?.message) ?? result?.code ?? 'no transaction'}`,
          )
        }

        return transaction
      }),

    broadcast: (signed) =>
      post<{ result?: boolean; code?: string; message?: string }>(
        'broadcasttransaction',
        signed,
      ).then((answer) =>
        answer.result === true
          ? { accepted: true }
          : {
              accepted: false,
              code: answer.code ?? 'UNKNOWN',
              message: decodeMessage(answer.message) ?? '',
            },
      ),

    transactionInfo: (txID) =>
      post<{
        id?: string
        blockNumber?: number
        result?: string
        resMessage?: string
        receipt?: { result?: string; energy_usage_total?: number }
      }>('gettransactioninfobyid', { value: txID }).then((info) => {
        if (!info.id || info.blockNumber === undefined) return undefined

        return {
          blockNumber: BigInt(info.blockNumber),
          // The receipt's result is the authority; only SUCCESS counts as deployed
          result: info.receipt?.result ?? info.result ?? 'UNKNOWN',
          message: decodeMessage(info.resMessage),
          energyUsed: BigInt(info.receipt?.energy_usage_total ?? 0),
        }
      }),
  }
}
