/**
 * Explorer publication, plan §4.8: check first and submit only when the
 * contract is not verified, treat "already verified" as success, retry
 * transient errors with backoff and stop on permanent ones. A duplicate
 * submission is harmless, so a timed-out submission is followed by a check
 * and at most one more submission.
 */
import type { Address, Hex } from 'viem'
import type { ExplorerSettings, ExplorerType } from '../types'
import { blockscout } from './blockscout'
import { etherscan } from './etherscan'
import {
  type Explorer,
  openSession,
  scrub,
  type Session,
  type Step,
} from './http'
import { sourcify } from './sourcify'

export interface VerificationRequest {
  chainId: string
  explorer: ExplorerSettings
  address: Address
  /** `<source path>:<contract name>`, e.g. contracts/Executor.sol:Executor */
  contract: string
  /** The parsed `<Contract>.standard-json-input.json` from the release */
  standardJsonInput: unknown
  /** e.g. 'v0.8.27+commit.40a35a09', from release-manifest.json toolchain.solc */
  compilerVersion: string
  /** ABI-encoded, '0x' when none */
  constructorArgs: Hex
}

export type VerificationOutcome =
  | { status: 'verified'; detail: string }
  /** Budget exhausted on transient errors or indexing lag */
  | { status: 'pending'; detail: string }
  /** Permanent: bytecode mismatch, unsupported compiler, rejected key */
  | { status: 'failed'; detail: string }

export interface ExplorerDeps {
  fetch: typeof fetch
  sleep: (ms: number) => Promise<void>
  apiKey: (type: ExplorerType) => string | undefined
  /** Max attempts per explorer for transient errors */
  attempts?: number
}

export const DEFAULT_ATTEMPTS = 8
const BACKOFF_BASE_MS = 2_000
const BACKOFF_CAP_MS = 60_000

const EXPLORERS: Record<ExplorerType, Explorer> = {
  sourcify,
  etherscan,
  blockscout,
}

type Phase =
  { name: 'check' } | { name: 'submit' } | { name: 'poll'; ticket: string }

/** Where a verification stands: the next call and what it has spent */
interface Run {
  phase: Phase
  /** Transient results so far; the budget is `attempts` */
  transients: number
  /** Submissions that timed out; only one more submission follows one */
  timeouts: number
}

interface Context {
  explorer: Explorer
  session: Session
  sleep: (ms: number) => Promise<void>
  attempts: number
}

const CHECK: Phase = { name: 'check' }

export function verifyContract(
  request: VerificationRequest,
  deps: ExplorerDeps,
): Promise<VerificationOutcome> {
  const context: Context = {
    explorer: EXPLORERS[request.explorer.type],
    session: openSession(request, deps),
    sleep: deps.sleep,
    attempts: Math.max(1, deps.attempts ?? DEFAULT_ATTEMPTS),
  }
  const apiKey = context.session.apiKey

  if (context.explorer.requiresKey && !apiKey) {
    return Promise.resolve({
      status: 'failed',
      detail: `${request.explorer.type}: no API key`,
    })
  }

  return advance(context, { phase: CHECK, transients: 0, timeouts: 0 })
    .catch((error: unknown): VerificationOutcome => ({
      status: 'failed',
      detail: `${request.explorer.type}: ${error instanceof Error ? error.message : String(error)}`,
    }))
    .then((outcome) => ({ ...outcome, detail: scrub(outcome.detail, apiKey) }))
}

function advance(context: Context, run: Run): Promise<VerificationOutcome> {
  return call(context, run.phase).then((step) => decide(context, run, step))
}

function call(context: Context, phase: Phase): Promise<Step> {
  const { explorer, session } = context

  switch (phase.name) {
    case 'check':
      return explorer.check(session)
    case 'submit':
      return explorer.submit(session)
    case 'poll':
      return explorer.poll(session, phase.ticket)
  }
}

function decide(
  context: Context,
  run: Run,
  step: Step,
): Promise<VerificationOutcome> {
  switch (step.kind) {
    case 'verified':
      return Promise.resolve({ status: 'verified', detail: step.detail })
    case 'failed':
      return Promise.resolve({ status: 'failed', detail: step.detail })
    case 'unverified':
      // Only a check leads to a submission; a submission or job that answers
      // "not verified" spends the budget like any other retry
      return run.phase.name === 'check'
        ? advance(context, { ...run, phase: { name: 'submit' } })
        : retry(context, run, { ...step, kind: 'transient', resubmit: true })
    case 'submitted':
      return advance(context, {
        ...run,
        phase: { name: 'poll', ticket: step.ticket },
      })
    case 'transient':
      return retry(context, run, step)
  }
}

function retry(
  context: Context,
  run: Run,
  step: Extract<Step, { kind: 'transient' }>,
): Promise<VerificationOutcome> {
  const transients = run.transients + 1
  const timedOut = run.phase.name === 'submit' && step.timedOut === true
  const timeouts = run.timeouts + (timedOut ? 1 : 0)

  if (timeouts > 1) {
    return Promise.resolve({
      status: 'pending',
      detail: `${step.detail} (submitted twice, both timed out)`,
    })
  }

  if (transients >= context.attempts) {
    return Promise.resolve({ status: 'pending', detail: step.detail })
  }

  const next: Run = {
    phase: nextPhase(run.phase, step),
    transients,
    timeouts,
  }

  return context.sleep(backoff(transients)).then(() => advance(context, next))
}

/** A failed submission or a lost job goes back to the check; anything else repeats */
function nextPhase(
  phase: Phase,
  step: Extract<Step, { kind: 'transient' }>,
): Phase {
  return phase.name === 'submit' || step.resubmit ? CHECK : phase
}

function backoff(transients: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (transients - 1))
}
