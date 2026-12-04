/**
 * `verify` (plan §4.8): publish each deployed instance's source on the
 * explorers its chain lists. Only after tool-side equality: every selected
 * instance must be `Live` in a fresh plan, so a red explorer never hides a
 * wrong deployment, and a deployment is never undone for a red explorer.
 */
import { verifyContract, type VerificationOutcome } from './explorers'
import type { ChainSettings, LoadedRelease, Plan } from './types'

export interface VerifyRecord {
  chainId: string
  /** `<instance>[/<created contract>]@<explorer>` → outcome */
  outcomes: Record<string, VerificationOutcome>
  /** Instances that are not `Live`, so were not verified */
  notLive: string[]
  /** The chain plan's problems; any means the chain is not verified */
  problems: string[]
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** One explorer submission per instance and created contract */
interface Job {
  key: string
  chainId: string
  settings: ChainSettings
  address: `0x${string}`
  contract: string
  /** The released contract whose standard JSON input holds `contract`'s source */
  source: string
  constructorArgs: `0x${string}`
}

function jobsOf(plan: Plan, settings: Record<string, ChainSettings>): Job[] {
  return Object.values(plan.chains).flatMap((chain) =>
    chain.instances
      .filter(({ status }) => status === 'Live')
      .flatMap((instance) => [
        {
          key: instance.instance,
          chainId: chain.chainId,
          settings: settings[chain.chainId],
          address: instance.address,
          contract: instance.contract,
          source: instance.contract,
          constructorArgs: instance.constructorArgs,
        },
        ...instance.created.map((created) => ({
          key: `${instance.instance}/${created.contract.split(':')[1]}`,
          chainId: chain.chainId,
          settings: settings[chain.chainId],
          address: created.address,
          contract: created.contract,
          source: instance.contract,
          constructorArgs: '0x' as const,
        })),
      ]),
  )
}

/**
 * Verifies every `Live` instance of `plan` on its chain's explorers, one at a
 * time. Returns one record per chain.
 */
export function verifyPlan(
  plan: Plan,
  release: LoadedRelease,
  settings: Record<string, ChainSettings>,
  env: typeof process.env = process.env,
): Promise<VerifyRecord[]> {
  const records: VerifyRecord[] = Object.values(plan.chains).map((chain) => ({
    chainId: chain.chainId,
    problems: chain.problems,
    outcomes: {},
    notLive: chain.instances
      .filter(({ status }) => status !== 'Live')
      .map(({ instance }) => instance),
  }))
  const outcomesOf = new Map(
    records.map(({ chainId, outcomes }) => [chainId, outcomes]),
  )
  const compilerVersion = `v${release.manifest.toolchain.solc.replace(/^v/, '')}`

  return jobsOf(plan, settings)
    .flatMap((job) =>
      job.settings.explorers.map((explorer) => ({ job, explorer })),
    )
    .reduce<Promise<void>>(
      (previous, { job, explorer }) =>
        previous.then(() =>
          verifyContract(
            {
              chainId: job.chainId,
              explorer,
              address: job.address,
              contract: job.contract,
              standardJsonInput: release.standardJsonInput(job.source),
              compilerVersion,
              constructorArgs: job.constructorArgs,
            },
            {
              fetch,
              sleep,
              apiKey: (type) =>
                type === 'etherscan'
                  ? env.ETHERSCAN_API_KEY
                  : type === 'blockscout'
                    ? env.BLOCKSCOUT_API_KEY
                    : undefined,
            },
          ).then((outcome) => {
            const outcomes = outcomesOf.get(job.chainId) ?? {}
            outcomes[`${job.key}@${explorer.type}`] = outcome
          }),
        ),
      Promise.resolve(),
    )
    .then(() => records)
}

/**
 * Every selected instance was classified, is live, and is verified on every
 * required explorer. A chain whose plan has a problem (a failed preflight or
 * replay classifies nothing) is never verified, even with nothing to check.
 */
export function isVerified(
  records: VerifyRecord[],
  settings: Record<string, ChainSettings>,
): boolean {
  return records.every(
    ({ chainId, outcomes, notLive, problems }) =>
      problems.length === 0 &&
      notLive.length === 0 &&
      Object.entries(outcomes).every(
        ([key, { status }]) =>
          status === 'verified' ||
          !settings[chainId].explorers.some(
            ({ type, required }) => required && key.endsWith(`@${type}`),
          ),
      ),
  )
}
