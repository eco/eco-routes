/**
 * What every explorer module shares: the session a verification runs in, the
 * steps a module reports back to the loop in index.ts, and one HTTP call that
 * never throws.
 */
import { REDACTED_SECRET, redact } from '../redact'
import type { ExplorerDeps, VerificationRequest } from './index'

/** One explorer request may take this long before it counts as timed out */
export const REQUEST_TIMEOUT_MS = 30_000

export interface Session {
  request: VerificationRequest
  fetch: typeof fetch
  apiKey: string | undefined
}

/**
 * What one call to an explorer told us. `transient` is retried by the loop:
 * a check or poll is repeated, a submission or a `resubmit` goes back to the
 * check, and a `timedOut` submission may have been accepted.
 */
export type Step =
  | { kind: 'verified'; detail: string }
  | { kind: 'unverified'; detail: string }
  | { kind: 'submitted'; ticket: string; detail: string }
  | {
      kind: 'transient'
      detail: string
      timedOut?: boolean
      resubmit?: boolean
    }
  | { kind: 'failed'; detail: string }

export interface Explorer {
  /** Without a key every call would be rejected, so do not make any */
  requiresKey: boolean
  check(session: Session): Promise<Step>
  submit(session: Session): Promise<Step>
  poll(session: Session, ticket: string): Promise<Step>
}

export type HttpResult =
  | { kind: 'response'; status: number; body: unknown }
  | { kind: 'error'; timedOut: boolean; detail: string }

export function openSession(
  request: VerificationRequest,
  deps: ExplorerDeps,
): Session {
  return {
    request,
    fetch: deps.fetch,
    apiKey: deps.apiKey(request.explorer.type) || undefined,
  }
}

/** The body is parsed JSON, or the raw text when it is not JSON (an HTML challenge page) */
export function send(
  session: Session,
  url: string,
  init: Parameters<typeof fetch>[1] = {},
): Promise<HttpResult> {
  return session
    .fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    .then((response) =>
      response.text().then((text): HttpResult => ({
        kind: 'response',
        status: response.status,
        body: parseBody(text),
      })),
    )
    .catch((error: unknown): HttpResult => ({
      kind: 'error',
      timedOut: isTimeout(error),
      detail: error instanceof Error ? error.message : String(error),
    }))
}

function parseBody(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

/** By name: the DOMException an aborted fetch rejects with need not be an `Error` of this realm */
function isTimeout(error: unknown): boolean {
  const name = fieldsOf(error).name

  return name === 'TimeoutError' || name === 'AbortError'
}

/** HTTP statuses worth another try: rate limits and server errors */
export function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500
}

/** A transport error, or a response that is not the explorer's JSON */
export function describeTransient(prefix: string, http: HttpResult): Step {
  if (http.kind === 'error') {
    return {
      kind: 'transient',
      timedOut: http.timedOut,
      detail: `${prefix}: ${http.timedOut ? 'timed out' : http.detail}`,
    }
  }

  return { kind: 'transient', detail: `${prefix}: HTTP ${http.status}` }
}

/** The fields of a JSON object body, or none when the body is not an object */
export function fieldsOf(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
}

export function textOf(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** `contracts/Executor.sol:Executor` → `Executor` */
export function contractNameOf(contract: string): string {
  return contract.slice(contract.lastIndexOf(':') + 1)
}

/** Etherscan and Blockscout list solc versions as `v0.8.27+commit.…` */
export function withV(compilerVersion: string): string {
  return compilerVersion.startsWith('v')
    ? compilerVersion
    : `v${compilerVersion}`
}

/** ABI-encoded constructor arguments as the explorers take them: hex without 0x */
export function bareHex(hex: string): string {
  return hex.replace(/^0x/i, '')
}

/** Text safe to return or print: no URL, no environment secret, not this explorer's key */
export function scrub(text: string, apiKey: string | undefined): string {
  const redacted = redact(text)

  return apiKey ? redacted.split(apiKey).join(REDACTED_SECRET) : redacted
}
