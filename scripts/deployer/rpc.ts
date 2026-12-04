/**
 * Chain reads for the deployer. Transient failures (timeouts, 429, 5xx,
 * lagging nodes) are retried with backoff by viem's transport; whatever still
 * fails is rethrown with a redacted message, so a provider's error text never
 * carries the RPC URL out.
 */
import { createPublicClient, http, type Hex, type PublicClient } from 'viem'
import { describeError } from './redact'

export function readClient(url: string): PublicClient {
  return createPublicClient({
    // Confirmations and stall detection need the chain's current block, not a cached one
    cacheTime: 0,
    transport: http(url, { retryCount: 6, retryDelay: 500, timeout: 30_000 }),
  })
}

/** Runs a read and replaces any error with its redacted message */
export function read<T>(what: string, call: () => Promise<T>): Promise<T> {
  return call().catch((error) => {
    throw new Error(`${what}: ${describeError(error)}`)
  })
}

/** A JSON-RPC call viem has no action for */
export function request<T>(
  url: string,
  method: string,
  params: unknown[],
): Promise<T> {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
    .then((response) => response.json())
    .then((body: { result?: T; error?: { message?: string } }) => {
      if (body.error) throw new Error(`${method}: ${body.error.message}`)

      return body.result as T
    })
    .catch((error) => {
      throw new Error(describeError(error))
    })
}

export const isEmptyCode = (code: Hex | undefined): boolean =>
  code === undefined || code === '0x'
